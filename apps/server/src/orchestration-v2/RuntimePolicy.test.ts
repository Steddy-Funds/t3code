import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type GatewayKeyName,
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type T3ProjectFile,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AppKeys from "../appKeys/AppKeys.ts";
import type { ComputeService } from "../compute/ComputeService.ts";
import { layerStub, layerUnbound } from "../compute/ComputeService.testkit.ts";
import { failure } from "../compute/Core.ts";
import { sandboxBinding } from "../compute/workspace/Workspaces.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const sharedProcessInstanceId = ProviderInstanceId.make("shared-process");
const shellApartInstanceId = ProviderInstanceId.make("shell-apart");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
type Adapter = ProviderInstance["orchestrationAdapter"];
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    driverKind: "custom",
    orchestrationAdapter: {
      ...(instanceId !== grokInstanceId && { computeV1: true }),
      ...(instanceId === shellApartInstanceId && { keepsShellEnvironmentFromItsProcess: true }),
      ...(instanceId === sharedProcessInstanceId && {
        ignoresThreadEnvironment: Effect.succeed(true),
      }),
      computeInstructions: Effect.succeed("Spend nothing."),
    } as Partial<Adapter> as Adapter,
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = (onLookup?: () => void) =>
  Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread(input) {
        onLookup?.();
        return Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace);
      },
      submodules: () => Effect.succeed([]),
      list: () => Effect.succeed({ folders: [] }),
      scan: () =>
        Effect.succeed({
          workspaceRoot: "/project-root",
          isGitRepository: false,
          codeWorkspaceFile: null,
          folders: [],
        }),
    }),
  );

function seededProjectStoreLayer(
  trackedFolders: ReadonlyArray<{ readonly name: string; readonly path: string }> = [],
) {
  const database = SqlitePersistence.layerMemory;
  const store = ProjectStore.layer.pipe(Layer.provide(database));
  return Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:runtime-policy:project"),
        type: "project.created",
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-06-21T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/project-root",
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [...trackedFolders],
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
        },
      });
      return projects;
    }),
  ).pipe(Layer.provide(store), Layer.provideMerge(database), Layer.orDie);
}

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly workspaceFolders?: Layer.Layer<WorkspaceFolders.WorkspaceFolders>;
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
    readonly compute?: Layer.Layer<ComputeService, Layer.Error<typeof layerUnbound>>;
    readonly appKeys?: Layer.Layer<AppKeys.AppKeys>;
    readonly projectFiles?: Readonly<Record<string, T3ProjectFile>>;
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(options?.compute ?? layerUnbound),
    Layer.provide(options?.appKeys ?? AppKeys.layerNone),
    Layer.provide(
      Layer.succeed(T3ProjectFileLoader.T3ProjectFileLoader, {
        load: (folder) => Effect.succeed(Option.fromUndefinedOr(options?.projectFiles?.[folder])),
      }),
    ),
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone),
    Layer.provide(options?.workspaceFolders ?? layerWorkspaceFoldersTest()),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(seededProjectStoreLayer(options?.trackedFolders)),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-own")),
      }),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderDb = seededProjectStoreLayer([{ name: "api", path: "/tracked/api" }]);
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(layerTaskFolderDb),
  Layer.provide(NodeServices.layer),
);
const layerRealGitDriver = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
const layerTaskFolderPolicy = layerWithPolicy(undefined, {
  trackedFolders: [{ name: "api", path: "/tracked/api" }],
  workspaceFolders: WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTaskFolderStore, layerRealGitDriver, layerTaskFolderDb)),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
}).pipe(Layer.provideMerge(layerTaskFolderStore));

it.effect("resolves the checkpoint root without walking the workspace until turn start", () => {
  let lookups = 0;
  const workspaceFolders = layerWorkspaceFoldersTest(() => {
    lookups++;
  });
  return Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
    assert.equal(lookups, 0);
    assert.equal(checkpoint.cwd, "/project-root");
    assert.isUndefined(checkpoint.workspace);
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.equal(lookups, 1);
    assert.equal(turn.cwd, checkpoint.cwd);
    assert.deepEqual(turn.workspace, trackedWorkspace);
  }).pipe(Effect.provide(layerWithPolicy(undefined, { workspaceFolders })));
});

it.effect(
  "hands a turn this server's id and its checkout's forge variables, kept secret until an adapter reads them",
  () => {
    const checkouts: Array<string> = [];
    const agentEnvironment = Layer.succeed(
      AgentSourceControlEnvironment.AgentSourceControlEnvironment,
      AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
        forCheckout: (cwd) =>
          Effect.sync(() => {
            checkouts.push(cwd);
            return { GH_TOKEN: Redacted.make("work-token") };
          }),
      }),
    );
    return Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
      assert.isUndefined(checkpoint.environment);
      const turn = yield* policy.resolve({ thread, modelSelection });
      assert.deepEqual(checkouts, ["/project-root"]);
      assert.notInclude(JSON.stringify(turn), "work-token");
      assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(turn), {
        GH_TOKEN: "work-token",
        T3CODE_ENVIRONMENT_ID: "environment-own",
      });
    }).pipe(Effect.provide(layerWithPolicy(undefined, { agentEnvironment })));
  },
);

it.effect.each([
  ["on this machine", layerTest, "/project-root"],
  [
    "in a sandbox",
    layerWithPolicy(undefined, { compute: layerStub({ bound: () => Effect.succeed(true) }) }),
    undefined,
  ],
] as const)(
  "hands a turn %s the key of its run, or of its thread when no run says, and never as text",
  ([_where, layerPolicy, folder]) => {
    const folders: Array<string | undefined> = [];
    const layerKeys = Layer.effect(
      GatewayKeys.GatewayKeys,
      Effect.map(GatewayKeys.GatewayKeys, (keys) => ({
        ...keys,
        nameFor: () => Effect.succeed("user"),
        choiceOf: (_instanceId, name, cwd) => {
          folders.push(cwd);
          return Effect.succeed(
            name === "own"
              ? { name }
              : { name, url: "https://gateway.example", key: Redacted.make(`made-up-${name}-key`) },
          );
        },
      })),
    );
    return Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const keyOf = (gatewayKey?: GatewayKeyName) =>
        policy.resolve({ thread, modelSelection, ...(gatewayKey && { gatewayKey }) }).pipe(
          Effect.tap((turn) =>
            Effect.sync(() => assert.notInclude(JSON.stringify(turn), "made-up")),
          ),
          Effect.map((turn) => turn.gatewayKey && Redacted.value(turn.gatewayKey)),
        );
      assert.equal(yield* keyOf(), "made-up-user-key");
      assert.equal(yield* keyOf("spare"), "made-up-spare-key");
      assert.isUndefined(yield* keyOf("own"));
      assert.deepEqual(folders, [folder, folder, folder]);
    }).pipe(Effect.provide(layerPolicy.pipe(Layer.provide(layerKeys))));
  },
);

const APP_KEY = `sk-t3c-${"5f".repeat(16)}`;
const appKeysAnswering = (answer: Effect.Effect<AppKeys.ThreadAppKey | null>) =>
  Layer.effect(
    AppKeys.AppKeys,
    Effect.map(AppKeys.AppKeys, (keys) => ({ ...keys, forThread: () => answer })),
  ).pipe(Layer.provide(AppKeys.layerNone));
const aKey = Effect.succeed({
  url: "http://127.0.0.1:8317",
  publicUrl: "https://gateway.example",
  key: Redacted.make(APP_KEY),
});
const APP_NAMES = {
  ANTHROPIC_API_KEY: "{key}",
  ANTHROPIC_AUTH_TOKEN: "",
  OPENAI_API_KEY: "{key}",
  OPENAI_BASE_URL: "{url}/v1",
  CLIPROXYAPI_API_KEY: "{key}",
  CLIPROXYAPI_BASE_URL: "{url}/v1",
  LLM_API_KEY: "{key}",
  FX_API_KEY: "{key}",
  PATH: "{url}",
};
const IN_THE_SHELL = {
  ANTHROPIC_API_KEY: APP_KEY,
  ANTHROPIC_AUTH_TOKEN: "",
  OPENAI_API_KEY: APP_KEY,
  OPENAI_BASE_URL: "http://127.0.0.1:8317/v1",
  CLIPROXYAPI_API_KEY: APP_KEY,
  CLIPROXYAPI_BASE_URL: "http://127.0.0.1:8317/v1",
  LLM_API_KEY: APP_KEY,
  FX_API_KEY: APP_KEY,
};
const environmentsFor = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  worktreePath: string | null = null,
) {
  const policy = yield* RuntimePolicy.RuntimePolicyV2;
  const turn = yield* policy.resolve({
    thread: makeThread({ now: yield* DateTime.now, worktreePath }),
    modelSelection: { ...modelSelection, instanceId },
  });
  assert.notInclude(JSON.stringify(turn), APP_KEY);
  const { T3CODE_ENVIRONMENT_ID: _own, ...process } =
    ProviderAdapter.runtimePolicyEnvironment(turn);
  return { process, shell: ProviderAdapter.shellEnvironment(turn) };
});

it.effect(
  "keeps names an agent signs in with out of a process that is not apart from its shell",
  () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* environmentsFor(shellApartInstanceId), {
        process: {},
        shell: IN_THE_SHELL,
      });
      assert.deepEqual(yield* environmentsFor(grokInstanceId), {
        process: {
          CLIPROXYAPI_API_KEY: APP_KEY,
          CLIPROXYAPI_BASE_URL: "http://127.0.0.1:8317/v1",
        },
        shell: {},
      });
      assert.deepEqual(yield* environmentsFor(sharedProcessInstanceId), { process: {}, shell: {} });
    }).pipe(
      Effect.provide(
        layerWithPolicy(undefined, {
          appKeys: appKeysAnswering(aKey),
          projectFiles: { "/project-root": { modelEnv: APP_NAMES } },
        }),
      ),
    ),
);

it.effect("leaves a name alone that the agent's process already has", () =>
  Effect.gen(function* () {
    assert.deepEqual((yield* environmentsFor(grokInstanceId)).process, { FROM_NOWHERE: APP_KEY });
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        appKeys: appKeysAnswering(aKey),
        projectFiles: {
          "/project-root": {
            modelEnv: { FROM_HOST: "{key}", FROM_INSTANCE: "{key}", FROM_NOWHERE: "{key}" },
          },
        },
        settings: {
          providerInstances: {
            [grokInstanceId]: {
              driver: ProviderDriverKind.make("grok"),
              environment: [{ name: "FROM_INSTANCE", value: "its own", sensitive: false }],
            },
          },
        },
      }).pipe(Layer.provide(Layer.succeed(HostProcess.Environment, { FROM_HOST: "the host's" }))),
    ),
  ),
);

it.effect(
  "takes the project's settings before the worktree's t3.json, and that before the root's",
  () => {
    const shellIn = (worktreePath: string, modelEnv?: Record<string, string>) =>
      environmentsFor(shellApartInstanceId, worktreePath).pipe(
        Effect.map(({ shell }) => Object.keys(shell)),
        Effect.provide(
          layerWithPolicy(undefined, {
            appKeys: appKeysAnswering(aKey),
            projectFiles: {
              "/project-root": { modelEnv: { ROOT: "{key}" } },
              "/worktree": { modelEnv: { WORKTREE: "{key}" } },
            },
            ...(modelEnv && {
              settings: { projectSettingsOverrides: { [projectId]: { modelEnv } } },
            }),
          }),
        ),
      );
    return Effect.gen(function* () {
      assert.deepEqual(yield* shellIn("/without-a-file"), ["ROOT"]);
      assert.deepEqual(yield* shellIn("/worktree"), ["WORKTREE"]);
      assert.deepEqual(yield* shellIn("/worktree", { SETTINGS: "{key}" }), ["SETTINGS"]);
      assert.deepEqual(yield* shellIn("/worktree", {}), []);
    });
  },
);

it.effect(
  "starts an agent without modelEnv when the gateway gives no key or hangs, and asks again",
  () => {
    let answer: Effect.Effect<AppKeys.ThreadAppKey | null> = Effect.succeed(null);
    const nothing = { process: {}, shell: {} };
    return Effect.gen(function* () {
      assert.deepEqual(yield* environmentsFor(shellApartInstanceId), nothing);
      answer = Effect.never;
      const waiting = yield* Effect.forkChild(environmentsFor(shellApartInstanceId));
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(waiting), nothing);
      answer = aKey;
      assert.deepEqual((yield* environmentsFor(shellApartInstanceId)).shell, IN_THE_SHELL);
    }).pipe(
      Effect.provide(
        layerWithPolicy(undefined, {
          appKeys: appKeysAnswering(Effect.suspend(() => answer)),
          projectFiles: { "/project-root": { modelEnv: APP_NAMES } },
        }),
      ),
    );
  },
);

it.effect("asks for no key in a project without modelEnv", () => {
  let asked = 0;
  return Effect.gen(function* () {
    assert.deepEqual(yield* environmentsFor(shellApartInstanceId), { process: {}, shell: {} });
    assert.equal(asked, 0);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        appKeys: appKeysAnswering(
          Effect.andThen(
            Effect.sync(() => asked++),
            aKey,
          ),
        ),
      }),
    ),
  );
});

it.effect("leaves a provider instance's own GitHub token in charge of its agents", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.notProperty(ProviderAdapter.runtimePolicyEnvironment(turn), "GH_TOKEN");
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
            forCheckout: Effect.fn("test.forCheckout")(function* () {
              return yield* Effect.succeed({ GH_TOKEN: Redacted.make("work-token") });
            }),
          }),
        ),
        settings: {
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: "codex",
              environment: [{ name: "GH_TOKEN", value: "instance-token", sensitive: true }],
            },
          },
        },
      }),
    ),
  ),
);

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

it.layer(Layer.empty)("RuntimePolicy in a sandbox", (it) => {
  it.effect("asks for the sandbox only when a turn starts, and says plainly why it cannot", () =>
    Effect.gen(function* () {
      let error = failure("unavailable", "generation");
      let snapshotDigest: string | null = "d".repeat(64);
      let asked = 0;
      const layerCompute = layerStub({
        bound: () => Effect.succeed(true),
        session: (_, { userInstructions }) => {
          asked += 1;
          assert.equal(userInstructions, "Spend nothing.");
          return Effect.fail(error);
        },
        binding: (_, { threadId }) =>
          Effect.succeed({
            ...sandboxBinding(threadId),
            binding: { ...sandboxBinding(threadId).binding, snapshotDigest },
          }),
      });
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: "/work" });
      const { resolve } = yield* RuntimePolicy.RuntimePolicyV2.pipe(
        Effect.provide(layerWithPolicy(undefined, { compute: layerCompute })),
      );

      const accepted = yield* resolve({ thread, modelSelection });
      assert.deepEqual([accepted.cwd, accepted.compute], [null, undefined]);
      assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(accepted), {
        T3CODE_ENVIRONMENT_ID: "environment-own",
      });
      // Refused before the sandbox is asked for a session.
      const other = { ...modelSelection, instanceId: grokInstanceId };
      const refused = resolve({ thread, modelSelection: other, openSandbox: true });
      assert.include((yield* refused.pipe(Effect.flip)).message, "Choose Codex or Claude");
      assert.equal(asked, 0);

      const start = resolve({ thread, modelSelection, openSandbox: true }).pipe(
        Effect.flip,
        Effect.map(({ message }) => message),
      );
      assert.include(yield* start, "has stopped");
      assert.include(yield* start, "move the thread to another sandbox");
      snapshotDigest = null;
      assert.notInclude(yield* start, "another sandbox");
      error = failure("unavailable", "channel");
      assert.include(yield* start, "can’t reach");
      assert.notMatch(yield* start, /unavailable|channel|binding/);
      error = failure("invalid_request", "quota");
      assert.include(yield* start, "too long for a sandbox");
    }),
  );
});
