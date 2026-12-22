import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ComputeSessionContext,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import { layerEmptyStore, layerStub } from "../../compute/ComputeService.testkit.ts";
import { ComputeStore } from "../../compute/ComputeStore.ts";
import { harnessEnvironment } from "../../compute/HarnessProfile.ts";
import { verifyLaunch } from "../../compute/Launch.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { buildCodexTurnStartParams } from "./CodexAdapterV2.ts";
import * as ComputeCodex from "./ComputeCodex.ts";

const threadId = ThreadId.make("isolated-thread");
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
      assert.deepEqual(params.environments, []);
      assert.isFalse("cwd" in params);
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
    const reads: unknown[] = [];
    const sent: unknown[] = [];
    const server = McpHttpServer.layerMcpTransport(
      Layer.merge(McpHttpServer.layerToolSearch, McpHttpServer.layerComputeTools),
    ).pipe(
      Layer.provide(Layer.succeed(ComputeStore, store)),
      Layer.provide(
        layerStub({
          bind: () => Effect.succeed({ threadId, revision: binding.revision, binding }),
          dispatch: (actor, { operation }) =>
            Effect.sync(() => {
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

it("tells which Codex a sandbox thread needs and how to get it", () => {
  const own = ComputeCodex.unsupported("0.177.4", false);
  for (const part of ["is 0.177.4", "needs Codex 0.179.0 or later", "codex update"])
    assert.include(own, part);
  assert.notInclude(ComputeCodex.unsupported("0.166.0", true), "codex update");
  assert.notInclude(ComputeCodex.unsupported("0.200.0", false), "or later");
});
