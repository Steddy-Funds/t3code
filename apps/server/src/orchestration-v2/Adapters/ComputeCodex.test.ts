// oxlint-disable-next-line effecttsgo/node-builtin-import -- skipIf needs the installed Codex's version before any test runs.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- HttpServer does not hand CONNECT requests to its handler.
import * as NodeHttp from "node:http";
import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComputeJobId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ComputeSessionContext,
} from "@t3tools/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { layerEmptyStore, layerStub } from "../../compute/ComputeService.testkit.ts";
import { ComputeStore } from "../../compute/ComputeStore.ts";
import { failure } from "../../compute/Core.ts";
import { codexRoute } from "../../compute/CodexRoute.ts";
import { harnessEnvironment, harnessProfile } from "../../compute/HarnessProfile.ts";
import { verifyLaunch } from "../../compute/Launch.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { loadUndici } from "../../outboundHttp.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { buildCodexInitializeParams } from "../../provider/CodexProvider.ts";
import { buildCodexTurnStartParams } from "./CodexAdapter.ts";
import * as ComputeCodex from "./ComputeCodex.ts";

const threadId = ThreadId.make("isolated-thread");
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
      method: Schema.String,
      params: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
    }),
  ),
);
const context: ComputeSessionContext = {
  binding: {
    threadId,
    revision: 5,
    state: "bound",
    provider: "sbx",
    environmentId: EnvironmentId.make("adapter-host"),
    target: { targetId: ComputeTargetId.make("worker-only"), generation: 2 },
    workspaceId: ComputeWorkspaceId.make("workspace"),
    roots: ["/guest"],
    policyRevision: 10,
    snapshotDigest: null,
    skillDigest: null,
  },
  grants: [],
  instructions: "guest instructions",
  skillIndex: "guest skill index",
};

it.effect("refuses a stale, missing or cross-thread compute session before a host read", () =>
  Effect.gen(function* () {
    const active = () => Effect.succeed(context.binding);
    yield* verifyLaunch(active, threadId, context);
    yield* verifyLaunch(() => Effect.succeed(null), threadId, undefined);
    for (const invalid of [
      verifyLaunch(active, threadId, undefined),
      verifyLaunch(() => Effect.succeed(null), threadId, context),
      verifyLaunch(active, ThreadId.make("other"), context),
      verifyLaunch(active, threadId, { ...context, binding: { ...context.binding, revision: 4 } }),
    ])
      assert.equal((yield* invalid.pipe(Effect.flip)).code, "stale_binding");
  }),
);

it.effect(
  "requires isolated tools to be acknowledged on a fresh ephemeral thread before dispatching a prompt",
  () =>
    Effect.gen(function* () {
      const params = ComputeCodex.startParams("fixture", []);
      assert.isTrue(params.ephemeral);
      assert.isTrue(params.isolatedDynamicTools);
      assert.isTrue(params.experimentalRawEvents);
      assert.deepEqual(params.environments, []);
      assert.isFalse("cwd" in params);
      assert.isFalse("config" in params);
      assert.deepEqual(ComputeCodex.startParams("fixture", [], { key: "made-up" }).config, {
        key: "made-up",
      });
      assert.isFalse("selectedCapabilityRoots" in params);
      const ack = {
        isolatedDynamicTools: true,
        model: "fixture",
        modelProvider: "openai",
        cwd: "/empty",
        instructionSources: [],
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: { type: "readOnly" },
        thread: {
          id: "isolated",
          sessionId: "isolated",
          projectId: null,
          forkedFromId: null,
          preview: "",
          ephemeral: true,
          modelProvider: "openai",
          createdAt: 10,
          updatedAt: 10,
          status: { type: "idle" },
          path: null,
          cwd: "/empty",
          cliVersion: "0.179.0",
          source: "vscode",
          threadSource: null,
          agentNickname: null,
          agentRole: null,
          gitInfo: null,
          name: null,
          turns: [],
        },
      };
      assert.equal((yield* ComputeCodex.acceptStart(ack)).thread.id, "isolated");
      for (const reply of [
        { ...ack, isolatedDynamicTools: false },
        { ...ack, isolatedDynamicTools: undefined },
        { ...ack, instructionSources: ["/host/AGENTS.md"] },
        { ...ack, thread: { ...ack.thread, ephemeral: false } },
      ]) {
        assert.equal(
          (yield* ComputeCodex.acceptStart(reply).pipe(Effect.flip)).code,
          "unsupported_surface",
        );
      }
    }),
);

it.effect("uses guest instructions and no host cwd even in a full access turn", () =>
  Effect.gen(function* () {
    const params = yield* buildCodexTurnStartParams({
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fixture" },
      nativeThreadId: "isolated",
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
        compute: context,
      },
      codexInput: [{ type: "text", text: "read the marker" }],
    });
    assert.equal(params.cwd, null);
    assert.equal(params.sandboxPolicy?.type, "readOnly");
    const text = JSON.stringify(params.additionalContext);
    for (const pattern of [
      "worker-only",
      "adapter-host",
      "/guest",
      "guest instructions",
      "guest skill index",
    ])
      assert.include(text, pattern);
    // Codex sends an entry again once it changed, so news must leave the instructions as they are.
    const { t3_compute, ...news } = ComputeCodex.turnContext({
      ...context,
      endedJobs: [{ jobId: ComputeJobId.make("job"), kind: "service", endedAtMs: 0 }],
    });
    assert.deepEqual({ t3_compute }, params.additionalContext);
    assert.include(JSON.stringify(news), "service job");
    const env = harnessEnvironment(
      {
        HOME: "/host",
        CODEX_HOME: "/host/old",
        T3CODE_CODEX_LAUNCH_ARGS: "--profile unsafe",
        T3CODE_PORT: "1234",
        NODE_OPTIONS: "--require=outside",
        PATH: "/bin",
      },
      "/empty",
      "codex",
    );
    assert.equal(env.CODEX_HOME, "/empty/.codex");
    assert.equal(env.HOME, "/empty");
    assert.isUndefined(env.T3CODE_PORT);
    assert.isUndefined(env.NODE_OPTIONS);
    assert.isUndefined(env.T3CODE_CODEX_LAUNCH_ARGS);
  }),
);

it.effect("gets the sandbox tools from T3's own MCP server and reads a file through them", () =>
  Effect.gen(function* () {
    const { binding } = context;
    const store = yield* ComputeStore;
    yield* store.bindings.insert({ threadId, revision: binding.revision, binding });
    const sessions = yield* McpSessionRegistry.__testing.make().pipe(
      Effect.provideService(ServerEnvironment, {
        getEnvironmentId: Effect.succeed(binding.environmentId),
        getDescriptor: Effect.die("unused"),
      }),
    );
    const pictured = Layer.effectDiscard(
      Effect.flatMap(McpServer.McpServer, (server) =>
        // oxlint-disable-next-line t3code/no-raw-mcp-registration -- It stands in for a tool that answers with a picture.
        server.addTool({
          tool: new McpSchema.Tool({ name: "preview_snapshot", inputSchema: { type: "object" } }),
          annotations: Context.empty(),
          handle: () =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                content: [{ type: "image", data: Uint8Array.of(1, 2, 3), mimeType: "image/png" }],
              }),
            ),
        }),
      ),
    );
    const reads: unknown[] = [];
    const sent: unknown[] = [];
    const server = McpHttpServer.layerMcpTransport(
      Layer.mergeAll(
        McpHttpServer.layerToolSearch,
        McpHttpServer.layerComputeTools({
          propose: () => Effect.die("no move here"),
          checkMove: () => Effect.die("no move here"),
          projectProblem: () => Effect.succeed(null),
        }),
        pictured,
      ),
    ).pipe(
      Layer.provide(Layer.succeed(ComputeStore, store)),
      Layer.provide(
        layerStub({
          authority: () =>
            Effect.succeed({
              threadId,
              namespace: "a".repeat(64),
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              policyRevision: binding.policyRevision,
              grants: [],
              own: true,
              ownModes: true,
            }),
          bind: () => Effect.succeed({ threadId, revision: binding.revision, binding }),
          binding: () =>
            Effect.succeed({
              threadId,
              revision: binding.revision,
              binding,
              connection: "stopped",
              ended: { reason: "time" },
              savedAtMs: 0,
              changedSinceSave: true,
              continues: true,
            }),
          dispatch: (actor, { operation }) =>
            Effect.gen(function* () {
              if (operation.kind === "exec") return yield* failure("outcome_unknown");
              if (operation.kind === "git") return yield* failure("denied", "grant");
              reads.push({ actor, operation });
              return {
                kind: "content" as const,
                encoding: "utf8" as const,
                content: "guest marker",
                digest: "a".repeat(64),
                truncated: false,
              };
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        McpToolAccessTestkit.liveThreads({
          getThreadRecords: () => Effect.succeed({ runs: [], turnItems: [] } as never),
          dispatch: (command) =>
            Effect.suspend(() => {
              sent.push(command);
              return Effect.die("the queue is down");
            }),
        }),
      ),
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, sessions)),
    );
    yield* HttpRouter.serve(server, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.build,
    );
    const { config } = yield* sessions.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      computeRevision: binding.revision,
    });
    const bridge = yield* ComputeCodex.connect(config);
    const names = bridge.tools.map(({ name }) => name);
    assert.include(names, "compute_exec");
    assert.notInclude(names, "tool_search");
    const call = { threadId: "native", turnId: "turn", callId: "call", tool: "compute_read" };
    const args = { bindingRevision: binding.revision, clientRequestId: "read", path: "marker" };
    const reply = yield* bridge.call({ ...call, arguments: args });
    assert.isTrue(reply.success);
    assert.include(JSON.stringify(reply.contentItems), "guest marker");
    assert.deepEqual(reads, [
      { actor: { kind: "thread", threadId }, operation: { kind: "read", path: "marker" } },
    ]);
    const snapshot = { ...call, callId: "look", tool: "preview_snapshot", arguments: {} };
    assert.deepEqual((yield* bridge.call(snapshot)).contentItems, [
      { type: "inputImage", imageUrl: "data:image/png;base64,AQID" },
    ]);
    const cut = yield* bridge.call({
      ...call,
      callId: "cut",
      tool: "compute_exec",
      arguments: {
        bindingRevision: binding.revision,
        clientRequestId: "cut",
        command: "make",
        cwd: "/src",
      },
    });
    assert.isFalse(cut.success);
    assert.match(
      JSON.stringify(cut.contentItems),
      /may have run, in part.*reached its time limit.*saved as of 1970-01-01T00:00:00.000Z.*next message to you goes on in another sandbox/,
    );
    const barred = yield* bridge.call({
      ...call,
      callId: "barred",
      tool: "compute_git",
      arguments: {
        bindingRevision: binding.revision,
        clientRequestId: "barred",
        args: ["status"],
        cwd: "/src",
      },
    });
    assert.match(
      JSON.stringify(barred.contentItems),
      /Auto-accept edits mode.*The user can switch it to Full access/,
    );
    const moved = yield* bridge.call({
      ...call,
      callId: "move",
      tool: "bind_compute",
      arguments: {
        expectedRevision: 0,
        clientRequestId: "move",
        target: binding.target,
        source: { kind: "revision", commit: "HEAD" },
        continuationPrompt: "Run the tests here.",
      },
    });
    // The move stands when its follow-up cannot be queued, and the agent is told.
    assert.isTrue(moved.success);
    assert.include(JSON.stringify(moved.contentItems), String.raw`\"continues\":false`);
    assert.lengthOf(sent, 1);
    assert.deepInclude(sent[0], {
      threadId,
      text: "Run the tests here.",
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
    });
    yield* sessions.revokeThread(threadId);
    const refusal = yield* ComputeCodex.connect(config).pipe(Effect.flip);
    assert.include(refusal.message, "did not answer Codex");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        NodeServices.layer,
        NodeCrypto.layer,
        layerEmptyStore,
      ),
    ),
  ),
);

it.live("waits for a silent call, and says that one whose connection broke may have run", () =>
  Effect.gen(function* () {
    const undici = loadUndici();
    // `fetch` gives up after 5 minutes without a byte. Here it would within the 2 seconds below.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = undici.getGlobalDispatcher();
        undici.setGlobalDispatcher(new undici.Agent({ headersTimeout: 50, bodyTimeout: 50 }));
        return before;
      }),
      (before) => Effect.sync(() => undici.setGlobalDispatcher(before)),
    );
    const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
    const answers: Record<string, unknown> = {
      initialize: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "t3", version: "1" },
      },
      "tools/list": { tools: ["compute_read", "compute_exec", "compute_git"].map(tool) },
      "tools/call": { content: [{ type: "text", text: "the marker" }] },
    };
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { id, method, params } = yield* decodeRequest(yield* request.text);
        if (id === undefined) return HttpServerResponse.empty({ status: 202 });
        if (params?.name === "compute_read") {
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The limit is undici's own timer, which no test clock moves.
          yield* Effect.sleep("2 seconds");
        }
        if (params?.name === "compute_git") return HttpServerResponse.empty({ status: 401 });
        if (params?.name === "compute_exec")
          NodeHttpServerRequest.toIncomingMessage(request).socket.destroy();
        return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, result: answers[method] });
      }).pipe(Effect.orDie),
    );
    const { address } = yield* HttpServer.HttpServer;
    assert(address._tag === "InetAddressV4");
    const bridge = yield* ComputeCodex.connect({
      environmentId: context.binding.environmentId,
      threadId,
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("codex"),
      endpoint: `http://127.0.0.1:${address.port}/mcp`,
      authorizationHeader: "Bearer token",
      browserToolsAvailable: false,
    });
    const call = (tool: string) =>
      bridge
        .call({ threadId: "native", turnId: "turn", callId: tool, tool, arguments: {} })
        .pipe(Effect.map((reply) => JSON.stringify(reply.contentItems)));
    assert.include(yield* call("compute_read"), "the marker");
    assert.include(yield* call("compute_exec"), "it may have run");
    assert.include(yield* call("compute_git"), "T3 did not run this call");
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

const installed = String(
  NodeChildProcess.spawnSync("codex", ["--version"], { encoding: "utf8" }).stdout,
);
const isolates = compareSemverVersions(/\d+\.\d+\.\d+/.exec(installed)?.[0] ?? "0.0.0", "0.179.0");

it.live.skipIf(isolates < 0)("sends a bound Codex thread's model call to its own provider", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const called = yield* Deferred.make<HttpServerRequest.HttpServerRequest>();
    const tunnels: string[] = [];
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.url.includes("responses")) yield* Deferred.succeed(called, request);
        return HttpServerResponse.text("{}", { status: 400 });
      }),
    );
    const server = yield* HttpServer.HttpServer;
    assert(server.address._tag === "InetAddressV4");
    const gateway = `http://127.0.0.1:${server.address.port}`;
    const proxy = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const server = NodeHttp.createServer().on("connect", ({ url }, socket) => {
          tunnels.push(url ?? "");
          socket.destroy();
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) => Effect.sync(() => server.close()),
    );
    const proxyAddress = proxy.address();
    assert(proxyAddress !== null && typeof proxyAddress === "object");
    const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-host-" });
    yield* fs.writeFileString(
      `${homePath}/config.toml`,
      `model_provider = "gateway"
[model_providers.gateway]
name = "Gateway"
base_url = "${gateway}/v1"
wire_api = "responses"
experimental_bearer_token = "route-token"
[mcp_servers.host]
command = "touch"
args = ["${homePath}/started"]
`,
    );
    const source = {
      PATH: (yield* HostProcess.Environment).PATH,
      HTTPS_PROXY: `http://127.0.0.1:${proxyAddress.port}`,
      NO_PROXY: "127.0.0.1",
    };
    const route = yield* codexRoute(fs, source, { homePath, launchArgs: "" });
    const { cwd, env } = yield* harnessProfile(fs, "codex", source, homePath, Effect.void, route);
    const handle = yield* spawner.spawn(
      ChildProcess.make("codex", ["app-server"], { cwd, env, extendEnv: false }),
    );
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(yield* Layer.build(CodexClient.layerChildProcess(handle))),
    );
    yield* client.request("initialize", buildCodexInitializeParams());
    yield* client.notify("initialized", undefined);
    const bridge = { tools: [], call: () => Effect.die("unused"), refused: undefined as never };
    const logged = yield* Deferred.make<string>();
    yield* Effect.forkScoped(
      ComputeCodex.keepLog(client, {
        begin: () => Effect.void,
        append: (entries) => {
          const text = JSON.stringify(entries);
          return text.includes("hello")
            ? Effect.asVoid(Deferred.succeed(logged, text))
            : Effect.void;
        },
      }),
    );
    const { thread, modelProvider } = yield* ComputeCodex.start(client, bridge, "gpt-5.5", {
      "model_providers.gateway.experimental_bearer_token": "threads-key",
    });
    assert.equal(modelProvider, "gateway");
    yield* client.request("turn/start", {
      threadId: thread.id,
      input: [{ type: "text", text: "hello" }],
    });
    const request = yield* Deferred.await(called).pipe(Effect.timeout("20 seconds"));
    assert.equal(request.url, "/v1/responses");
    assert.include(yield* Deferred.await(logged).pipe(Effect.timeout("5 seconds")), thread.id);
    assert.equal(request.headers.authorization, "Bearer threads-key");
    assert.isEmpty(tunnels.filter((to) => to.startsWith("api.openai.com")));
    assert.isFalse(yield* fs.exists(`${homePath}/started`));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it("tells which Codex a sandbox thread needs and how to get it", () => {
  const own = ComputeCodex.unsupported("0.177.4", false);
  for (const part of ["is 0.177.4", "needs Codex 0.179.0 or later", "codex update"])
    assert.include(own, part);
  assert.notInclude(ComputeCodex.unsupported("0.166.0", true), "codex update");
  assert.notInclude(ComputeCodex.unsupported("0.200.0", false), "or later");
});
