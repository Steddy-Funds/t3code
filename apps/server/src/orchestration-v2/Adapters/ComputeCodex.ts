import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpClient, McpProtocol } from "effect/ai";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import type * as FileSystem from "effect/FileSystem";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { ComputeSessionContext } from "@t3tools/contracts";

import { failure } from "../../compute/Core.ts";
import { computeInstructions } from "../../compute/Launch.ts";
import { isComputeTool } from "../../compute/Tools.ts";

const dynamicSupport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      properties: Schema.Struct({
        isolatedDynamicTools: Schema.Struct({ type: Schema.Literal("boolean") }),
      }),
    }),
  ),
);

// Older app-servers silently ignore unknown request fields. Verify both schemas before startup
// and require a positive acknowledgement before giving this session any conversation content.
export const preflight = Effect.fn("ComputeCodex.preflight")(
  function* (
    fs: FileSystem.FileSystem,
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    binary: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    const out = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-schema-" });
    const invocation = { cwd, env, extendEnv: false, forceKillAfter: "2 seconds" as const };
    const version = yield* spawner.string(ChildProcess.make(binary, ["--version"], invocation));
    if (!/\d+\.\d+\.\d+/.test(version))
      return yield* failure("unsupported_surface", "unsupported_harness");
    const exit = yield* spawner.exitCode(
      ChildProcess.make(
        binary,
        ["app-server", "generate-json-schema", "--experimental", "--out", out],
        invocation,
      ),
    );
    if (exit !== 0) return yield* failure("unsupported_surface", "native_tools");
    for (const file of ["ThreadStartParams", "ThreadStartResponse"]) {
      yield* dynamicSupport(yield* fs.readFileString(`${out}/v2/${file}.json`));
    }
  },
  Effect.timeout("30 seconds"),
  Effect.mapError(() => failure("unsupported_surface", "native_tools")),
);

const trustedTool = (name: string) =>
  isComputeTool(name) || ["delegate_task", "task_status", "task_cancel"].includes(name);
const refused: CodexSchema.DynamicToolCallResponse = {
  success: false,
  contentItems: [
    { type: "inputText", text: "Sandbox tool denied or unavailable. Stop if the binding changed." },
  ],
};

export const connect = Effect.fn("ComputeCodex.connect")(
  function* (config: McpProviderSessionConfig | undefined) {
    if (!config) return yield* failure("unavailable", "channel");
    const client = yield* McpClient.make({ name: "t3-sandbox", version: "1" }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.http({
          url: new URL(config.endpoint),
          protocol: McpProtocol.v2025_11_25,
          headers: { authorization: config.authorizationHeader },
        }),
      ),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
    const tools = (yield* client.listTools()).filter((t) => trustedTool(t.name));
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
          onFailure: () => refused,
          onSuccess: (result) => ({
            success: result.isError !== true,
            contentItems: result.content.flatMap((item) =>
              item.type === "text" ? [{ type: "inputText" as const, text: item.text }] : [],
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
  Effect.mapError(() => failure("unsupported_surface", "channel")),
);

type Bridge = Effect.Success<ReturnType<typeof connect>>;

export const startParams = (model: string, tools: Bridge["tools"]) => ({
  model,
  isolatedDynamicTools: true,
  ephemeral: true,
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
) =>
  client.raw
    .request("thread/start", startParams(model, bridge.tools))
    .pipe(Effect.flatMap(acceptStart));

export const turnContext = (context: ComputeSessionContext) => ({
  t3_compute: { kind: "application" as const, value: computeInstructions(context) },
});
