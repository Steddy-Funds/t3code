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
import { harnessEnvironment } from "../../compute/HarnessProfile.ts";
import { verifyLaunch } from "../../compute/Launch.ts";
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
  authorized: [],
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
