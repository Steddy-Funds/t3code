import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpClient, McpProtocol, McpSchema } from "effect/ai";
import type { McpClientError } from "effect/ai/McpClientError";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import type * as FileSystem from "effect/FileSystem";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { ComputeSessionContext } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";

import { failure } from "../../compute/Core.ts";
import { HarnessRefused, harnessVersion } from "../../compute/HarnessProfile.ts";
import { computeInstructions, newsText } from "../../compute/Launch.ts";
import { CALL_LOST } from "../../compute/Refusals.ts";
import { isBoundTool } from "../../compute/Tools.ts";
import type { RunLog } from "../../compute/workspace/RunLogs.ts";

const dynamicSupport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      properties: Schema.Struct({
        isolatedDynamicTools: Schema.Struct({ type: Schema.Literal("boolean") }),
      }),
    }),
  ),
);

// The first Codex with `isolatedDynamicTools`. Whether a session starts is the schema's to decide.
export const FIRST_ISOLATED = "0.179.0";

export function unsupported(version: string, managed: boolean) {
  if (compareSemverVersions(version, FIRST_ISOLATED) >= 0)
    return `This thread’s Codex is ${version}, and T3 Code could not confirm that it can keep its tools inside a sandbox. Choose Claude, or try another Codex version.`;
  const update = managed
    ? "T3 Code’s own Codex download is not that new yet. In Settings, choose “Use existing CLI” for this provider with a newer Codex installed on this server."
    : "Update Codex on this server in Settings or with `codex update`, then send the message again.";
  return `This thread’s Codex is ${version}. A sandbox thread needs Codex ${FIRST_ISOLATED} or later. ${update}`;
}

// Older app-servers silently ignore unknown request fields. Verify both schemas before startup
// and require a positive acknowledgement before giving this session any conversation content.
export const preflight = Effect.fn("ComputeCodex.preflight")(function* (
  { fileSystem: fs, cwd }: { readonly fileSystem: FileSystem.FileSystem; readonly cwd: string },
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  binary: string,
  managed: boolean,
  env: NodeJS.ProcessEnv,
) {
  const invocation = { cwd, env, extendEnv: false, forceKillAfter: "2 seconds" as const };
  const version = yield* harnessVersion(spawner, "codex", binary, { cwd, env });
  yield* Effect.gen(function* () {
    const out = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-schema-" });
    const args = ["app-server", "generate-json-schema", "--experimental", "--out", out];
    if ((yield* spawner.exitCode(ChildProcess.make(binary, args, invocation))) !== 0)
      return yield* failure("unsupported_surface", "native_tools");
    for (const file of ["ThreadStartParams", "ThreadStartResponse"]) {
      yield* dynamicSupport(yield* fs.readFileString(`${out}/v2/${file}.json`));
    }
  }).pipe(
    Effect.timeout("30 seconds"),
    Effect.tapError((cause) => Effect.logWarning("This Codex can't isolate its tools", { cause })),
    Effect.mapError(() => new HarnessRefused({ detail: unsupported(version, managed) })),
  );
});

const failed = (text: string): CodexSchema.DynamicToolCallResponse => ({
  success: false,
  contentItems: [{ type: "inputText", text }],
});
const refused = failed(
  "T3 did not run this call. Try it once more. If that fails too, stop and tell the user.",
);

/** T3 turned the request away before a tool started. After any other failure it may have run. */
const turnedAway = ({ reason }: McpClientError) =>
  (reason._tag === "HttpError" && reason.status < 500) ||
  (reason._tag === "ProtocolError" && reason.code === McpSchema.INVALID_PARAMS_ERROR_CODE) ||
  (reason._tag === "ClosedError" && reason.sessionExpired === true);

export const connect = Effect.fn("ComputeCodex.connect")(
  function* (config: McpProviderSessionConfig | undefined) {
    if (!config) return yield* failure("unavailable", "channel");
    const client = yield* McpClient.make({ name: "t3-sandbox", version: "1" }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.http({
          url: new URL(config.endpoint),
          // One of the versions `mcpProtocols` serves; the client refuses any other answer.
          protocol: McpProtocol.v2025_06_18,
          headers: { authorization: config.authorizationHeader },
        }),
      ),
      // Unlike `fetch`, it waits for as long as a tool runs, and it follows no redirect.
      Effect.provide(NodeHttpClient.layerNodeHttpOptions({ keepAlive: false })),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
    const tools = (yield* client.listTools()).filter((t) => isBoundTool(t.name, true));
    if (!tools.some((t) => t.name === "compute_read"))
      return yield* failure("unsupported_surface", "protocol");
    const calls = new Set<string>();
    const call = Effect.fn("ComputeCodex.call")(function* (
      payload: CodexSchema.ServerRequest__DynamicToolCallParams,
    ): Effect.fn.Return<CodexSchema.DynamicToolCallResponse> {
      const tool = tools.find((t) => t.name === payload.tool);
      const id = [payload.threadId, payload.turnId, payload.callId].join("\0");
      const args = payload.arguments;
      if (
        !tool ||
        payload.namespace != null ||
        !payload.callId ||
        calls.has(id) ||
        !args ||
        Array.isArray(args) ||
        typeof args !== "object"
      )
        return refused;
      calls.add(id);
      return yield* client.callTool({ tool, arguments: args }, { timeout: "15 minutes" }).pipe(
        Effect.match({
          onFailure: (error) => (turnedAway(error) ? refused : failed(CALL_LOST)),
          onSuccess: (result) => ({
            success: result.isError !== true,
            contentItems: result.content.flatMap(
              (item): CodexSchema.DynamicToolCallResponse["contentItems"][number][] => {
                if (item.type === "text") return [{ type: "inputText", text: item.text }];
                if (item.type !== "image") return [];
                const data = Buffer.from(item.data).toString("base64");
                return [{ type: "inputImage", imageUrl: `data:${item.mimeType};base64,${data}` }];
              },
            ),
          }),
        }),
      );
    });
    return {
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: "function" as const,
        name,
        description: description ?? name,
        inputSchema,
      })),
      call,
      refused,
    };
  },
  // Only the message: the error itself can hold the request with its token.
  Effect.catch(({ message }) =>
    Effect.logWarning("Codex could not get the sandbox tools from T3 Code", {
      reason: message,
    }).pipe(
      Effect.andThen(
        new HarnessRefused({
          detail: "T3 Code’s sandbox tools did not answer Codex. Send the message again.",
        }),
      ),
    ),
  ),
);

type Bridge = Effect.Success<ReturnType<typeof connect>>;

export const startParams = (
  model: string,
  tools: Bridge["tools"],
  config: Readonly<Record<string, string>> = {},
) => ({
  model,
  ...(Object.keys(config).length > 0 && { config }),
  isolatedDynamicTools: true,
  ephemeral: true,
  // An ephemeral thread writes no transcript, so the run's log is made of these.
  experimentalRawEvents: true,
  environments: [],
  dynamicTools: tools,
  baseInstructions:
    "You are a coding agent using the authenticated workspace tools provided by T3.",
  developerInstructions:
    "Only use the supplied standalone tools. Read the current workspace and permissions in the turn context.",
  approvalPolicy: "never",
  sandbox: "read-only",
});

const ack = Schema.decodeUnknownEffect(
  Schema.Struct({
    isolatedDynamicTools: Schema.Literal(true),
    instructionSources: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const decodeStart = Schema.decodeUnknownEffect(CodexSchema.V2ThreadStartResponse);
export const acceptStart = Effect.fn("ComputeCodex.acceptStart")(
  function* (raw: unknown) {
    const reply = yield* ack(raw);
    if (reply.instructionSources?.length)
      return yield* failure("unsupported_surface", "startup_reads");
    const response = yield* decodeStart(raw);
    if (
      !response.thread.ephemeral ||
      response.thread.path != null ||
      response.thread.turns.length
    ) {
      return yield* failure("unsupported_surface", "native_tools");
    }
    return response;
  },
  Effect.mapError(() => failure("unsupported_surface", "native_tools")),
);

export const start = (
  client: CodexClient.CodexAppServerClient["Service"],
  bridge: Bridge,
  model: string,
  config?: Readonly<Record<string, string>>,
) =>
  client.raw
    .request("thread/start", startParams(model, bridge.tools, config))
    .pipe(Effect.flatMap(acceptStart));

export const keepLog = (client: CodexClient.CodexAppServerClient["Service"], log: RunLog) =>
  client.raw.notifications.pipe(
    Stream.filter(({ method }) => method === "rawResponseItem/completed"),
    Stream.runForEach(({ params }) => log.append([params])),
  );

/** Codex sends an entry again only when it changed, so what is said once has its own. */
export const turnContext = (context: ComputeSessionContext) => {
  const news = newsText(context);
  return {
    t3_compute: { kind: "application" as const, value: computeInstructions(context) },
    ...(news && { t3_compute_news: { kind: "application" as const, value: news } }),
  };
};
