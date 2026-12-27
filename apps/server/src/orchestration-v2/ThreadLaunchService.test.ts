import { assert, expect, it, vi } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  AuthSessionId,
  CommandId,
  type ComputeAdapterId,
  type ComputeBindingStatus,
  type ComputeDigest,
  type ComputeStartProblem,
  EnvironmentId,
  EventId,
  GitCommandError,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { isPersons } from "../compute/Authority.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { layerStub, layerUnbound, sandboxBinding } from "../compute/ComputeService.testkit.ts";
import * as ComputeStore from "../compute/ComputeStore.ts";
import { failure } from "../compute/Core.ts";
import { linkRefusal } from "../compute/Refusals.ts";
import { cannotStart } from "../compute/Start.ts";
import {
  nextMessageIds,
  SILENT,
  queueNext,
  switchAs,
  switchRequestId,
  withdrawNext,
} from "../compute/SwitchMessage.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { registrations } from "../mcp/ComputeTools.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { layerOnMachine } from "./ThreadLaunchService.testkit.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;

const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  ...codexAdapter,
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly folders?: TaskFoldersTestState;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly compute?: Layer.Layer<ComputeService>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly refreshedProviders?: ReadonlyArray<ServerProvider>;
  readonly startsTurns?: boolean;
  /** A server that starts again on what an earlier one wrote there. */
  readonly databaseLayer?: ReturnType<typeof Sqlite.layerFromPath>;
  readonly recoverOnStartup?: boolean;
  readonly resolveSandboxPolicy?: RuntimePolicy.RuntimePolicyV2Shape["resolve"];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [codexAdapter]),
    runEffectWorker: options.startsTurns ?? false,
    threadLaunch: layerOnMachine(),
    ...(options.compute && options.resolveSandboxPolicy
      ? { sandbox: { compute: options.compute, resolve: options.resolveSandboxPolicy } }
      : {}),
    ...(options.databaseLayer && {
      databaseLayer: options.databaseLayer.pipe(Layer.provide(NodeServices.layer)),
    }),
    recoverOnStartup: options.recoverOnStartup ?? false,
    providerRegistry: ProviderRegistryMock.layer(options.providers, options.refreshedProviders),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit(
        options.folders ?? {
          workspaceRoot: options.workspaceRoot,
          trackedFolders: [],
          thread: null,
        },
      ).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
    ...(options.git === undefined
      ? []
      : [
          Layer.effect(
            GitWorkflow.GitWorkflowService,
            Effect.map(GitWorkflow.GitWorkflowService, (service) =>
              GitWorkflow.GitWorkflowService.of({
                ...service,
                createWorktree: () => Effect.die("a sandbox thread makes no worktree here"),
                ...options.git,
              }),
            ),
          ),
          Layer.effect(
            CheckpointStore.CheckpointStore,
            Effect.map(CheckpointStore.CheckpointStore, (service) =>
              CheckpointStore.CheckpointStore.of({
                ...service,
                isGitRepository: () => Effect.succeed(true),
              }),
            ),
          ),
        ]),
  ).pipe(Layer.provideMerge(base));
  const layerLaunches = Layer.fresh(ThreadLaunch.layer).pipe(
    Layer.provide(options.compute ?? layerUnbound),
  );
  const layerServices = Layer.merge(overrides, EffectOutbox.layer.pipe(Layer.provide(overrides)));
  return {
    setupCalls,
    /** The service under test alone, for a test that ends it before what it writes to. */
    layerLaunches,
    layerServices,
    layer: layerLaunches.pipe(Layer.provideMerge(layerServices)),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

const byOtherAgent = (input: ReturnType<typeof launchInput>) => ({
  ...input,
  initialMessage: {
    ...input.initialMessage!,
    senderThreadId: ThreadId.make("thread:launch:other"),
  },
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
});

const makeSandboxFixture = (options: Partial<LaunchFixtureOptions>) =>
  makeLaunchFixture({ workspaceRoot: process.cwd(), ...options });

const layerStarts = (
  startSandbox: ComputeService["Service"]["startSandbox"],
  parentFiles: ComputeService["Service"]["parentFiles"] = () => Effect.succeed(null),
  runSource: ComputeService["Service"]["runSource"] = () => Effect.die("unexpected run"),
  startPlace: ComputeService["Service"]["startPlace"] = () =>
    Effect.succeed({ default: "sandbox" }),
  more: Partial<ComputeService["Service"]> = {},
) => {
  const dropSandbox = vi.fn(() => Effect.void);
  const layer = layerStub({
    startPlace,
    binding: (_, { threadId }) => Effect.succeed({ threadId, revision: 0, binding: null }),
    bound: () => Effect.succeed(false),
    parentFiles,
    runSource,
    startSandbox,
    dropSandbox,
    ...more,
  });
  return { dropSandbox, layer };
};
const sandboxGit = {
  repositoryRoot: () => Effect.succeed(process.cwd()),
  resolveCommit: () => Effect.succeed({ commitSha: "a".repeat(40) }),
  hasCommit: () => Effect.succeed(true),
  currentBranch: () => Effect.succeed(null),
} satisfies LaunchFixtureOptions["git"];
const awaitRunStatus = Effect.fn(function* (threadId: ThreadId, status: string) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  yield* threads.streamStoredEventsFrom({ threadId }).pipe(
    Stream.filter(({ event }) => event.type === "run.updated" && event.payload.status === status),
    Stream.runHead,
  );
  return yield* threads.getThreadProjection(threadId);
});

it.effect("starts a thread in its sandbox, and again for the next message after a failure", () => {
  const sources: Array<unknown> = [];
  const sandboxAdapterId = "adapter:docker" as ComputeAdapterId;
  const picked: Array<unknown> = [];
  const compute = layerStarts(
    ({ source, only, fresh }) => {
      sources.push({ ...source, fresh });
      picked.push(only);
      return sources.length === 1
        ? Effect.fail(cannotStart({ reason: "no_answer" }, { adapterName: "Docker Sandboxes" }))
        : Effect.succeed({ adapterName: "Docker Sandboxes" });
    },
    undefined,
    undefined,
    // The picked provider itself says why it makes none, so that the reason has its name.
    () => Effect.succeed(null),
  );
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute: compute.layer,
    git: sandboxGit,
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: "command:launch:sandbox",
        thread: "thread:launch:sandbox",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main", sandboxAdapterId, newSandbox: true },
      }),
      place: "sandbox",
    });
    const projection = yield* awaitRunStatus(threadId, "failed");
    const [failed] = projection.runs;
    const item = projection.turnItems.find(({ type }) => type === "error");
    assert.equal(failed?.place, "sandbox");
    // What a scheduled task's run says.
    assert.include(
      latestRootProviderFailure(failed ?? null, projection.turnItems)?.message,
      "didn't answer",
    );
    assert.deepEqual(item?.type === "error" && item.failure.sandbox, {
      adapterName: "Docker Sandboxes",
      problem: { reason: "no_answer" },
    });

    const second = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:launch:sandbox:next"),
      threadId,
      messageId: MessageId.make("message:launch:sandbox:next"),
      text: "Next message",
      attachments: [],
      mode: "auto",
      createdBy: "user",
      creationSource: "web",
    });
    assert.equal(second.delivery, "queued");
    const started = yield* awaitRunStatus(threadId, "starting");
    assert.equal(started.runs[0]?.id, failed?.id);
    assert.isUndefined(started.runs[0]?.workspacePreparation);
    assert.deepEqual(sources, [
      { commit: "a".repeat(40), branch: "main", fresh: true },
      { commit: "a".repeat(40), branch: "main", fresh: true },
    ]);
    assert.deepEqual(picked, [sandboxAdapterId, sandboxAdapterId]);
    assert.isNull(started.thread.worktreePath);

    // A commit is no branch, so the sandbox gets none that is called like it.
    const onCommit = yield* launches.launch({
      ...launchInput({
        command: "command:launch:commit",
        thread: "thread:launch:commit",
        message: "First message",
        workspace: {
          type: "worktree",
          baseRef: "a".repeat(40),
          startFromOrigin: true,
          sandboxAdapterId,
        },
      }),
      place: "sandbox",
    });
    yield* awaitRunStatus(onCommit.threadId, "starting");
    assert.deepEqual(sources.at(-1), { commit: "a".repeat(40), fresh: false });
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  ["got none of the kept starts", { reason: "no_starts", startsKept: true }, {}],
  ["lost its second sandbox in a row", { reason: "no_answer" }, { silentAgain: true }],
] as const)("starts anew for a person who writes behind a run that %s", ([, problem, refused]) => {
  const asking = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
  const written = Deferred.makeUnsafe<void>();
  let store: ProjectionStore.ProjectionStoreV2["Service"] | null = null;
  const asked: boolean[] = [];
  const compute = layerStarts(({ threadId, personWaits = Effect.succeed(false) }) =>
    Effect.gen(function* () {
      const persons = yield* "silentAgain" in refused
        ? personWaits
        : isPersons(store!, threadId, true).pipe(Effect.orDie);
      asked.push(persons);
      if (persons) return { adapterName: "Boat" };
      // The second one is refused only after the person has written.
      const [now, ...later] = asking;
      if (now) yield* Deferred.succeed(now, undefined);
      asking.splice(0, asking.length, ...later);
      if (asking.length === 0) yield* Deferred.await(written);
      return yield* cannotStart(problem, refused);
    }),
  );
  const second = asking[1]!;
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute: compute.layer,
    git: sandboxGit,
  });
  return Effect.gen(function* () {
    store = yield* ProjectionStore.ProjectionStoreV2;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launch = (name: string) =>
      launches.launch(
        byOtherAgent(
          launchInput({
            command: `command:kept:${name}`,
            thread: `thread:kept:${name}`,
            message: "Build it",
          }),
        ),
      );
    const write = (threadId: ThreadId) =>
      threads.sendToThread({
        createdBy: "user",
        creationSource: "web",
        projectId,
        commandId: CommandId.make(`command:kept:write:${threadId}`),
        threadId,
        messageId: MessageId.make(`message:kept:write:${threadId}`),
        text: "Go on",
        attachments: [],
        mode: "auto",
      });
    const after = yield* launch("after");
    yield* awaitRunStatus(after.threadId, "failed");
    yield* write(after.threadId);
    yield* awaitRunStatus(after.threadId, "starting");

    const during = yield* launch("during");
    yield* Deferred.await(second);
    yield* write(during.threadId);
    yield* Deferred.succeed(written, undefined);
    yield* awaitRunStatus(during.threadId, "starting");
    assert.deepEqual(asked, [false, true, false, true]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("lets what a person writes go before a message that waits for its next sandbox", () => {
  let ended = false;
  const waits = Deferred.makeUnsafe<void>();
  const written = Deferred.makeUnsafe<void>();
  const compute = layerStub({
    startPlace: () => Effect.succeed({ default: "sandbox" as const }),
    binding: (_, { threadId }) =>
      Effect.sync(() => ({
        threadId,
        revision: 1,
        binding: sandboxBinding(threadId),
        ...(ended && { ended: { reason: "gone" as const, again: true }, continues: true as const }),
      })),
    bound: () => Effect.succeed(true),
    settled: () => Effect.void,
    applySwitch: () => Effect.succeed(null),
    returning: () => Effect.succeed(false),
    returned: () => Effect.succeed({ machine: "Laptop" }),
    parentFiles: () => Effect.succeed(null),
    startSandbox: Effect.fnUntraced(function* ({ personWaits }) {
      if (personWaits) {
        yield* Deferred.succeed(waits, undefined);
        yield* Deferred.await(written);
        yield* personWaits;
      }
      ended = false;
      return { adapterName: "Docker Sandboxes" };
    }),
  });
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true, openSession: () => Effect.never }],
    compute,
    git: sandboxGit,
    startsTurns: true,
    resolveSandboxPolicy: ({ thread, modelSelection: { instanceId }, openSandbox }) =>
      Effect.suspend(() =>
        ended && openSandbox
          ? Effect.fail(
              new RuntimePolicy.RuntimePolicyResolveError({
                projectId: thread.projectId,
                providerInstanceId: instanceId,
                computeFailure: "The sandbox has ended.",
                computeCode: "not_found",
              }),
            )
          : Effect.succeed({
              cwd: null,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
            }),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: "command:launch:behind",
        thread: "thread:launch:behind",
        message: "First message",
      }),
      place: "sandbox",
    });
    const { runs: launched } = yield* awaitRunStatus(threadId, "starting");
    ended = true;
    const send = (text: string, by: "agent" | "user") =>
      threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:behind:${by}`),
        threadId,
        messageId: MessageId.make(`message:launch:behind:${by}`),
        text,
        attachments: [],
        mode: "auto",
        createdBy: by,
        creationSource: by === "user" ? "web" : "mcp",
      });
    yield* send("From the agent", "agent");
    yield* threads.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("command:launch:behind:stop"),
      threadId,
      runId: launched[0]!.id,
    });
    yield* Deferred.await(waits);
    yield* send("From the person", "user");
    yield* Deferred.succeed(written, undefined);
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.status === "starting" &&
          event.payload.continuesSandbox === true &&
          event.payload.userMessageId === "message:launch:behind:user",
      ),
      Stream.runHead,
    );
    const { runs, messages } = yield* threads.getThreadProjection(threadId);
    const left = runs.find((run) => run.userMessageId === "message:launch:behind:agent");
    assert.deepInclude(left, { status: "queued", queueHeld: false });
    assert.notProperty(left, "workspacePreparation");
    assert.lengthOf(
      messages.filter(({ role }) => role === "user"),
      3,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("asks for a chosen machine once the sandbox is ready, also when they try again", () => {
  const person = (id: string) =>
    ({ kind: "client", sessionId: AuthSessionId.make(id), scopes: [] }) as const;
  const chosenBy = person("person");
  const access = {
    environmentId: EnvironmentId.make("workshop"),
    level: "read",
    folders: ["/work"],
    durationMs: 60_000,
  } as const;
  let ready = false;
  const asked: Array<{ readonly ready: boolean; readonly actor: unknown }> = [];
  const compute = layerStarts(
    () =>
      Effect.suspend(() =>
        ready
          ? Effect.succeed({ adapterName: "Docker Sandboxes" })
          : Effect.fail(cannotStart({ reason: "no_answer" })),
      ),
    undefined,
    undefined,
    undefined,
    {
      startRequest: ({ environmentId, folders, durationMs }) =>
        Effect.succeed({
          environmentId,
          machineName: "Workshop",
          reason: "Chosen when this thread was started.",
          access: "read",
          folders,
          durationMs,
          atStart: true,
        }),
      grant: (actor) =>
        Effect.suspend(() => {
          asked.push({ ready, actor });
          return Effect.fail(failure("denied", "link"));
        }),
    },
  );
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute: compute.layer,
    git: sandboxGit,
  });
  const cards = (projection: OrchestrationV2ThreadProjection) =>
    projection.turnItems.flatMap((item) =>
      item.type === "machine_request" ? [item.machineStatus] : [],
    );
  const tryAgain = Effect.fn(function* (id: string, startedBy: typeof chosenBy) {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    ready = false;
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: `command:launch:machine:${id}`,
        thread: `thread:launch:machine:${id}`,
        message: "First message",
        workspace: { type: "worktree", baseRef: "main" },
      }),
      place: "sandbox",
      machineAccess: { access, chosenBy },
    });
    const failed = yield* awaitRunStatus(threadId, "failed");
    assert.deepEqual([asked, cards(failed)], [[], []]);
    ready = true;
    yield* launches.retryPreparation({
      commandId: CommandId.make(`command:retry:machine:${id}`),
      threadId,
      runId: failed.runs[0]!.id,
      startedBy,
    });
    // It starts without a machine that can't be given any more, and the card stays to answer.
    assert.deepEqual(cards(yield* awaitRunStatus(threadId, "starting")), ["pending"]);
  });
  return Effect.gen(function* () {
    yield* tryAgain("other", person("other"));
    assert.deepEqual(asked, []);
    yield* tryAgain("same", chosenBy);
    assert.deepEqual(asked, [{ ready: true, actor: chosenBy }]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("starts a thread with what a run started with, or says before it that it can't", () => {
  const digest = "d".repeat(64) as ComputeDigest;
  const sources: Array<unknown> = [];
  let kept = true;
  const compute = layerStarts(
    ({ source, fresh }) => {
      sources.push({ source, fresh });
      return Effect.succeed({ adapterName: "Docker Sandboxes" });
    },
    undefined,
    () => Effect.succeed(kept ? { snapshotDigest: digest } : { removedFrom: "b".repeat(40) }),
  );
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute: compute.layer,
    git: sandboxGit,
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const first = yield* launches.launch({
      ...launchInput({ command: "command:run:first", message: "Build it" }),
      place: "sandbox",
    });
    yield* awaitRunStatus(first.threadId, "starting");
    const workspaceStrategy = {
      type: "root" as const,
      fromRun: { threadId: first.threadId, runId: first.projection.runs[0]!.id },
    };
    const again = { projectId, workspaceStrategy, place: "sandbox" as const };
    yield* launches.checkRun(again);
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: "command:run:again",
        message: "Build it",
        workspace: workspaceStrategy,
      }),
      place: "sandbox",
    });
    const { turnItems: shown } = yield* awaitRunStatus(threadId, "starting");
    assert.deepEqual(sources, [
      { source: { commit: "a".repeat(40) }, fresh: false },
      { source: { snapshotDigest: digest }, fresh: true },
    ]);
    assert.deepInclude(shown[0], { type: "user_message", fromRun: workspaceStrategy.fromRun });

    const elsewhere = ProjectId.make("project:elsewhere");
    kept = false;
    const refused = yield* Effect.forEach(
      [{ ...again, place: "machine" as const }, { ...again, projectId: elsewhere }, again],
      (input) => Effect.flip(launches.checkRun(input)),
    );
    assert.deepEqual(
      refused.map(({ reason }) => reason),
      ["machine", "project", "removed"],
    );
    assert.include(refused[2]?.message, "b".repeat(40));
    // Kept when it was checked, and gone when the sandbox was made.
    const late = yield* launches.launch({
      ...launchInput({
        command: "command:run:late",
        message: "Build it",
        workspace: workspaceStrategy,
      }),
      place: "sandbox",
    });
    const { runs, turnItems } = yield* awaitRunStatus(late.threadId, "failed");
    assert.include(
      latestRootProviderFailure(runs[0] ?? null, turnItems)?.message,
      "no longer kept",
    );
    assert.lengthOf(sources, 2);

    // The machine has today's files, so nothing says any more that they are the run's.
    yield* launches.retryPreparation({
      commandId: CommandId.make("command:run:late:machine"),
      threadId: late.threadId,
      runId: runs[0]!.id,
      place: "machine",
    });
    const onMachine = yield* awaitRunStatus(late.threadId, "starting");
    assert.deepEqual(onMachine.runs[0]?.workspacePreparation, { type: "root" });
    const asked = onMachine.turnItems.find(({ type }) => type === "user_message");
    assert.deepInclude(asked, { text: "Build it" });
    assert.notProperty(asked, "fromRun");
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  { sent: "after", delivery: "started" },
  { sent: "before", delivery: "queued" },
  { sent: "by a Resume after", delivery: null },
])("makes a sandbox for a message sent $sent the start is cancelled", ({ sent, delivery }) => {
  const making = Deferred.makeUnsafe<void>();
  const again = Deferred.makeUnsafe<void>();
  const compute = layerStarts(
    () =>
      Deferred.succeed(making, undefined).pipe(
        Effect.flatMap((first) =>
          first ? Effect.never : Deferred.succeed(again, undefined).pipe(Effect.as({})),
        ),
      ),
    undefined,
    () => Effect.succeed({ snapshotDigest: "d".repeat(64) as ComputeDigest }),
  );
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute: compute.layer,
    git: sandboxGit,
    startsTurns: true,
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const source = yield* launches.launch({
      ...launchInput({ command: "command:launch:source", thread: "thread:launch:source" }),
      place: "machine",
    });
    const fromRun = { threadId: source.threadId, runId: RunId.make("run:source") };
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: "command:launch:cancelled",
        thread: "thread:launch:cancelled",
        message: "First message",
        workspace: { type: "root", fromRun },
      }),
      place: "sandbox",
    });
    yield* Deferred.await(making);
    const cancel = Effect.gen(function* () {
      assert.isTrue(yield* tracker.cancel(threadId));
      yield* awaitRunStatus(threadId, "interrupted");
    });
    if (sent !== "before") yield* cancel;
    const message = {
      commandId: CommandId.make("command:launch:cancelled:next"),
      threadId,
      messageId: MessageId.make("message:launch:cancelled:next"),
      text: "Next message",
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    if (delivery === null) {
      const { runs } = yield* threads.getThreadProjection(threadId);
      yield* threads.dispatch({
        ...message,
        type: "message.dispatch",
        manualContinuationOfRunId: runs[0]!.id,
        dispatchMode: { type: "start_immediately" },
      });
    } else {
      const next = yield* threads.sendToThread({ ...message, projectId, mode: "auto" });
      assert.equal(next.delivery, delivery);
    }
    if (sent === "before") yield* cancel;
    yield* Deferred.await(again);
    const { runs, turnItems } = yield* threads.getThreadProjection(threadId);
    assert.equal(runs[0]?.status, "interrupted");
    assert.equal(runs[1]?.place, "sandbox");
    // It stays with the message that the run's files are for. A Resume sends the first one again.
    const named = turnItems.filter((item) => item.type === "user_message" && item.fromRun);
    assert.lengthOf(named, 1);
    assert.deepInclude(named[0], {
      text: delivery === null ? "First message" : "Next message",
      fromRun,
      runId: runs[delivery === null ? 0 : 1]!.id,
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  { outcome: "goes on in a new one" },
  { outcome: "waits when a limit refuses a new one" },
  { outcome: "ends with a Stop during the pause" },
  { outcome: "ends with a Stop while one is made" },
] as const)("a load pause that outlasts the sandbox $outcome", ({ outcome }) => {
  const refused = outcome.includes("limit");
  const stopsPause = outcome.includes("during the pause");
  const stopsStart = outcome.includes("is made");
  let ended = false;
  let made = 0;
  const making = Deferred.makeUnsafe<void>();
  const compute = layerStub({
    startPlace: () => Effect.succeed({ default: "sandbox" as const }),
    binding: (_, { threadId }) =>
      Effect.sync(() => ({
        threadId,
        revision: 1,
        binding: sandboxBinding(threadId),
        ...(ended && { ended: { reason: "time" as const }, continues: true as const }),
      })),
    bound: () => Effect.sync(() => made > 0),
    settled: () => Effect.void,
    applySwitch: () => Effect.succeed(null),
    returning: () => Effect.succeed(false),
    returned: () => Effect.succeed({ machine: "Laptop" }),
    parentFiles: () => Effect.succeed(null),
    startSandbox: () =>
      Effect.suspend(() => {
        made += 1;
        if (made === 2 && refused) return Effect.fail(cannotStart({ reason: "limits_ended" }));
        if (made === 2 && stopsStart)
          return Deferred.succeed(making, undefined).pipe(Effect.andThen(Effect.never));
        ended = false;
        return Effect.succeed({ adapterName: "Docker Sandboxes" });
      }),
  });
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true, openSession: () => Effect.never }],
    compute,
    git: sandboxGit,
    startsTurns: true,
    resolveSandboxPolicy: ({ thread, modelSelection: { instanceId }, openSandbox }) =>
      Effect.suspend(() =>
        ended && openSandbox
          ? Effect.fail(
              new RuntimePolicy.RuntimePolicyResolveError({
                projectId: thread.projectId,
                providerInstanceId: instanceId,
                computeFailure: "The sandbox has ended.",
                computeCode: "not_found",
              }),
            )
          : Effect.succeed({
              cwd: null,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
            }),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: "command:launch:paused",
        thread: "thread:launch:paused",
        message: "First message",
      }),
      place: "sandbox",
    });
    const started = yield* awaitRunStatus(threadId, "starting");
    yield* threads.dispatch({
      type: "thread.pause.add",
      commandId: CommandId.make("command:launch:paused:add"),
      threadId,
      cause: {
        type: "load",
        id: "episode",
        at: "1970-01-01T00:00:00.000Z",
        reason: { rule: "load", value: 4, threshold: 3, shareOfLoad: 0.5 },
        containersPaused: [],
      },
    });
    ended = true;
    if (stopsPause)
      yield* threads.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:launch:paused:stop"),
        threadId,
        runId: started.runs[0]!.id,
      });
    yield* threads.dispatch({
      type: "thread.pause.drop",
      commandId: CommandId.make("command:launch:paused:drop"),
      threadId,
      causeId: "episode",
    });

    const said = Effect.map(threads.getThreadProjection(threadId), ({ messages }) =>
      messages.filter(({ role }) => role === "user").map(({ text }) => text),
    );
    const awaitLatest = (status: string, ordinal: number) =>
      threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.ordinal === ordinal &&
            event.payload.status === status &&
            (status !== "starting" || event.payload.continuesSandbox === true),
        ),
        Stream.runHead,
      );
    const continued = ["First message", "Continue where you left off."];
    if (stopsPause) {
      assert.deepEqual(yield* said, ["First message"]);
    } else if (stopsStart) {
      yield* Deferred.await(making);
      assert.isTrue(yield* tracker.cancel(threadId));
      yield* awaitLatest("interrupted", 2);
    } else {
      yield* awaitLatest(refused ? "failed" : "starting", 2);
    }
    const { runs, thread, turnItems } = yield* threads.getThreadProjection(threadId);
    assert.isNull(thread.pause ?? null);
    assert.lengthOf(runs, stopsPause ? 1 : 2);
    assert.equal(made, stopsPause ? 1 : 2);
    if (!stopsPause) assert.deepEqual(yield* said, continued);
    if (refused) {
      const item = turnItems.findLast(({ type }) => type === "error");
      assert.equal(item?.type === "error" && item.failure.sandbox?.problem?.reason, "limits_ended");
    }
    if (!refused && !stopsPause && !stopsStart) return;

    // Only a person's next message makes another one.
    yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:launch:paused:next"),
      threadId,
      messageId: MessageId.make("message:launch:paused:next"),
      text: "Next message",
      attachments: [],
      mode: "auto",
      createdBy: "user",
      creationSource: "web",
    });
    yield* awaitLatest("starting", stopsPause || refused ? 2 : 3);
    assert.equal(made, stopsPause ? 2 : 3);
    assert.deepEqual(yield* said, [
      ...(stopsPause ? ["First message"] : continued),
      "Next message",
    ]);
  }).pipe(Effect.provide(harness.layer));
});

/** A turn's start reads the project itself, not the service that these fixtures stand in for. */
const storeProject = Effect.fn(function* (workspaceRoot: string) {
  const at = "2026-06-20T00:00:00.000Z";
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make("event:launch:project"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
}, Effect.provide(ProjectStore.layer));

/** A thread that left its sandbox for this machine, where new threads start in a worktree. */
const makeSwitchedFixture = (
  start: { readonly commit: string; readonly branch?: string },
  options: Partial<LaunchFixtureOptions> = {},
) => {
  const state = { goesBack: false, made: 0 };
  const compute = layerStub({
    startPlace: () => Effect.succeed({ default: "sandbox" as const }),
    binding: (_, { threadId }) => Effect.succeed({ threadId, revision: 1, binding: null }),
    bound: () => Effect.sync(() => state.made > 0),
    settled: () => Effect.void,
    applySwitch: () => Effect.succeed(null),
    returning: () => Effect.sync(() => state.goesBack && state.made === 0),
    returned: () =>
      Effect.succeed({ machine: "Laptop", switched: { name: "Laptop", sinceMs: 0 }, start }),
    parentFiles: () => Effect.succeed(null),
    startSandbox: () =>
      Effect.sync(() => {
        state.made += 1;
        return { adapterName: "Docker Sandboxes" };
      }),
  });
  const { layer } = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute,
    startsTurns: true,
    serverSettings: { defaultThreadEnvMode: "worktree" },
    resolveSandboxPolicy: ({ thread: { worktreePath, runtimeMode, interactionMode } }) =>
      Effect.succeed({ cwd: worktreePath, runtimeMode, interactionMode }),
    ...options,
  });
  const threadId = ThreadId.make("thread:launch:switched");
  /** Sends a message, and gives what waits until its run has a status: `starting` after its wait. */
  const say = Effect.fnUntraced(function* (author: "agent" | "user", text: string) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { commandId, messageId } =
      author === "agent"
        ? nextMessageIds(threadId, text)
        : { commandId: CommandId.make(`command:${text}`), messageId: MessageId.make(text) };
    yield* threads.sendToThread({
      projectId,
      commandId,
      threadId,
      messageId,
      text,
      attachments: [],
      mode: "auto",
      ...(author === "agent"
        ? { createdBy: "agent", creationSource: "mcp" }
        : { createdBy: "user", creationSource: "web" }),
    });
    const { runs } = yield* threads.getThreadProjection(threadId);
    const { id } = runs.find(({ userMessageId }) => userMessageId === messageId)!;
    return Effect.fnUntraced(function* (status: string) {
      const event = yield* threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.map(({ event }) => (event.type === "run.updated" ? event.payload : null)),
        Stream.filter((run) => run?.id === id),
        Stream.dropWhile((run) => run?.status !== "preparing"),
        Stream.filter((run) => run?.status === status),
        Stream.runHead,
      );
      return Option.getOrThrow(event)!;
    });
  });
  const launch = Effect.gen(function* () {
    yield* storeProject(options.workspaceRoot ?? process.cwd());
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.launch({
      ...launchInput({ command: "command:launch:switched", thread: threadId }),
      place: "machine",
    });
  });
  return { state, layer, threadId, say, launch };
};

it.live.each([
  { to: "machine", restarts: false },
  { to: "machine", restarts: true },
  { to: "sandbox", restarts: false },
  { to: "sandbox", restarts: true },
] as const)(
  "an agent that switches to a $to goes on there by itself (restart between: $restarts)",
  ({ to, restarts }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:launch:switched");
      const from = to === "machine" ? "sandbox" : "machine";
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-switches-" });
      const databaseLayer = Sqlite.layerFromPath(`${directory}/state.sqlite`);
      const built = yield* Layer.build(ComputeStore.layer.pipe(Layer.provide(databaseLayer)));
      const store = Context.get(built, ComputeStore.ComputeStore);
      const sandbox = sandboxBinding(threadId);
      const { workspaceId, target, roots } = sandbox;
      const workspace = { workspaceId, target, roots, revision: 1, snapshotDigest: null };
      yield* store.workspaces.insert(workspace);
      yield* store.bindings.insert({
        threadId,
        revision: 1,
        ...(from === "sandbox"
          ? { binding: sandbox }
          : { binding: null, onMachine: { name: "Laptop", sinceMs: 1 } }),
      });
      const row = store.bindings.get(threadId).pipe(
        Effect.orDie,
        Effect.map((found) => found!),
      );
      const read = Effect.map(row, ({ value }) => value);
      const write = Effect.fn(function* (
        change: Pick<ComputeBindingStatus, "switching"> & Partial<ComputeBindingStatus>,
      ) {
        const { value, version } = yield* row;
        const { switching: _, ...rest } = value;
        const next = { ...rest, ...change };
        yield* store.bindings.replace(next, version).pipe(Effect.orDie);
        return next;
      });
      const switchReached = yield* Deferred.make<void>();
      /** The first of two servers ends here: its turn is over, and the next has not begun. */
      const moveTo = Effect.fn(function* (place: "machine" | "sandbox") {
        if (restarts && (yield* Deferred.succeed(switchReached, undefined)))
          return yield* Effect.never;
        yield* write({ binding: place === "sandbox" ? sandbox : null });
      });
      const compute = layerStub({
        startPlace: () => Effect.succeed({ default: "sandbox" }),
        binding: () => read,
        bound: () => Effect.map(read, ({ binding }) => binding !== null),
        settled: () => Effect.void,
        returned: () => Effect.succeed({ machine: "Laptop" }),
        returning: () => Effect.map(read, ({ switching }) => switching?.to === "sandbox"),
        applySwitch: Effect.fnUntraced(function* () {
          if ((yield* read).switching?.to !== "machine") return null;
          yield* moveTo("machine");
          return { machine: "Laptop", asked: true };
        }),
        parentFiles: () => Effect.succeed(null),
        startSandbox: () => moveTo("sandbox").pipe(Effect.as({ adapterName: "Docker Sandboxes" })),
        onBindingChange: () => Effect.void,
        turnStopped: () => Effect.void,
        working: () => Effect.succeed(false),
        maySwitch: () => Effect.succeed(true),
        childrenAtWork: () => Effect.succeed([]),
        startProblem: () => Effect.succeed(null),
        stranded: () => Effect.succeed(null),
        machines: () =>
          Effect.succeed([
            { environmentId: EnvironmentId.make("main"), name: "Laptop", access: null },
          ]),
        switchTo: (_, { clientRequestId, to }) =>
          write(to ? { switching: { clientRequestId, to, requestedAtMs: 1, byAgent: true } } : {}),
      });
      const server = (recoverOnStartup: boolean) =>
        makeSandboxFixture({
          adapters: [
            {
              ...McpToolkitSupport.makeScriptedProviderAdapter({
                ...codexAdapter,
                model: modelSelection.model,
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
              computeV1: true,
            },
          ],
          compute,
          git: sandboxGit,
          startsTurns: true,
          databaseLayer,
          recoverOnStartup,
          resolveSandboxPolicy: ({ thread: { runtimeMode, interactionMode } }) =>
            Effect.map(read, ({ binding }) => ({
              runtimeMode,
              interactionMode,
              cwd: binding ? null : process.cwd(),
              ...(binding && {
                compute: { binding, grants: [], instructions: "", skillIndex: "" },
              }),
            })),
        }).layer.pipe(Layer.fresh);
      const started = Effect.fnUntraced(function* (count: number) {
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              turns.length === count &&
              event.type === "provider-turn.updated" &&
              event.payload.status === "running",
          ),
          Stream.runHead,
        );
        const { turn, events } = turns.at(-1)!;
        const place = turn.runtimePolicy.compute ? "sandbox" : "machine";
        return { turn, events, place };
      });

      const goesOn = Effect.gen(function* () {
        const { turn, place } = yield* started(2);
        assert.equal(place, to);
        assert.include(turn.message.text, "Finish it there");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { turnItems, runs } = yield* threads.getThreadProjection(threadId);
        assert.lengthOf(runs, 2);
        const [shown] = turnItems.filter(
          ({ runId, type }) => runId === turn.runId && type === "notification",
        );
        assert.equal(
          shown?.type === "notification" && shown.summary,
          to === "machine" ? "Switch to Laptop" : "Back to a sandbox",
        );
      });

      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        yield* storeProject(process.cwd());
        yield* launches.launch({
          ...launchInput({ command: "command:launch:switched", thread: threadId }),
          place: "machine",
        });
        yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make("command:launch:switched:first"),
          threadId,
          messageId: MessageId.make("message:launch:switched:first"),
          text: "Do the work",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* started(1);
        assert.equal(first.place, from);

        const tools = yield* registrations({
          propose: () => Effect.die("another machine"),
          checkMove: () => Effect.die("no first sandbox"),
          projectProblem: () => Effect.succeed(null),
        }).pipe(Effect.provide(compute));
        const answer = yield* tools
          .find(({ tool }) => tool.name === `switch_to_${to}`)!
          .handle({
            ...(to === "machine" && { clientRequestId: "switch", reason: "It needs a login" }),
            continuationPrompt: "Finish it there",
          })
          .pipe(
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("main"),
              requestNamespace: "launch",
              thread: {
                threadId,
                providerSessionId: "launch",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 1,
              compute: to === "machine" ? "bound_root" : "switched",
            }),
          );
        assert.include(JSON.stringify(answer.content), '\\"continues\\":true');

        const [providerTurn] = (yield* threads.getThreadProjection(threadId)).providerTurns;
        const { driver } = codexAdapter;
        yield* Queue.offerAll(first.events, [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              ...providerTurn!,
              status: "completed",
              completedAt: yield* DateTime.now,
            },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn!.providerThreadId,
            providerTurnId: providerTurn!.id,
            runOrdinal: first.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ]);
        if (!restarts) return yield* goesOn;
        yield* Deferred.await(switchReached);
        yield* (yield* ProviderRuntimeRecovery.make).reconcile("shutdown");
      }).pipe(Effect.provide(server(false)));
      if (restarts) yield* goesOn.pipe(Effect.provide(server(true)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["the branch it was picked from", "a detached HEAD"] as const)(
  "a switched thread's worktree starts where its sandbox did, on %s",
  (from) =>
    withGitRepo("launch-switched-", ({ repo, git }) =>
      Effect.gen(function* () {
        const run = (...args: string[]) =>
          git
            .execute({ operation: "launch-test", cwd: repo, args, allowNonZeroExit: true })
            .pipe(Effect.map(({ stdout }) => stdout.trim()));
        yield* run("checkout", "-qb", "release");
        yield* run("commit", "-q", "--allow-empty", "-m", "release work");
        const commit = yield* run("rev-parse", "HEAD");
        yield* run("checkout", "-q", "main");
        const branch = from === "a detached HEAD" ? undefined : "release";
        const { layer, threadId, say, launch } = makeSwitchedFixture(
          { commit, ...(branch && { branch }) },
          { workspaceRoot: repo },
        );
        yield* Effect.gen(function* () {
          yield* launch;
          yield* (yield* say("agent", "Go on"))("starting");
          const threads = yield* ThreadManagement.ThreadManagementService;
          const { thread, runs } = yield* threads.getThreadProjection(threadId);
          assert.lengthOf(runs, 1);
          assert.isNotNull(thread.worktreePath);
          assert.equal(yield* run("-C", thread.worktreePath!, "rev-parse", "HEAD"), commit);
          const recorded = yield* run("config", `branch.${thread.branch}.t3-merge-base`);
          assert.equal(recorded, branch ?? "");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each([
  { ends: "failed", next: "tries again" },
  { ends: "failed", next: "goes back to a sandbox" },
  { ends: "interrupted", next: "tries again" },
  { ends: "interrupted", next: "goes back to a sandbox" },
] as const)("a switched thread whose worktree $ends isn't held: it $next", ({ ends, next }) => {
  let asked = 0;
  const waits = Deferred.makeUnsafe<void>();
  const refused = new GitCommandError({
    operation: "createWorktree",
    command: "git worktree add",
    cwd: process.cwd(),
    detail: "No space left on device",
  });
  const { state, layer, threadId, say, launch } = makeSwitchedFixture(
    { commit: "a".repeat(40), branch: "release" },
    {
      git: {
        ...sandboxGit,
        createWorktree: () =>
          Effect.suspend(() => {
            asked += 1;
            if (ends === "failed" || asked > 1) return Effect.fail(refused);
            return Deferred.succeed(waits, undefined).pipe(Effect.andThen(Effect.never));
          }),
      },
    },
  );
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launch;
    const first = yield* say("agent", "Go on");
    if (ends === "interrupted") {
      yield* Deferred.await(waits);
      yield* threads.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:launch:switched:stop"),
        threadId,
        runId: (yield* threads.getThreadProjection(threadId)).runs[0]!.id,
      });
    }
    yield* first(ends);

    state.goesBack = next === "goes back to a sandbox";
    const second = yield* say("user", "And now?");
    const run = yield* second(state.goesBack ? "starting" : "failed");
    assert.equal(run.place, state.goesBack ? "sandbox" : undefined);
    assert.deepEqual([asked, state.made], state.goesBack ? [1, 1] : [2, 0]);
  }).pipe(Effect.provide(layer));
});

it.effect("lets go what waited behind a switched thread's worktree that failed", () => {
  let asked = 0;
  const waits = Deferred.makeUnsafe<void>();
  const written = Deferred.makeUnsafe<void>();
  const { layer, say, launch } = makeSwitchedFixture(
    { commit: "a".repeat(40) },
    {
      git: {
        ...sandboxGit,
        createWorktree: () =>
          Effect.gen(function* () {
            asked += 1;
            yield* Deferred.succeed(waits, undefined);
            yield* Deferred.await(written);
            return yield* new GitCommandError({
              operation: "createWorktree",
              command: "git worktree add",
              cwd: process.cwd(),
              detail: "No space left on device",
            });
          }),
      },
    },
  );
  return Effect.gen(function* () {
    yield* launch;
    yield* say("agent", "Go on");
    yield* Deferred.await(waits);
    const second = yield* say("user", "And this?");
    yield* Deferred.succeed(written, undefined);
    yield* second("failed");
    assert.equal(asked, 2);
  }).pipe(Effect.provide(layer));
});

it.effect("a shutdown keeps what an agent goes on with while it waits for its sandbox", () => {
  const making = Deferred.makeUnsafe<void>();
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }],
    compute: layerStarts(() =>
      Deferred.succeed(making, undefined).pipe(Effect.andThen(Effect.never)),
    ).layer,
    git: sandboxGit,
  });
  return Effect.gen(function* () {
    const input = launchInput({
      command: "command:launch:shutdown",
      thread: "thread:launch:shutdown",
      message: "Go on in the sandbox",
    });
    const threadId = input.threadId!;
    const { messageId } = nextMessageIds(threadId, "asked");
    const scope = yield* Scope.make();
    const started = yield* Layer.build(harness.layerLaunches).pipe(Scope.provide(scope));
    yield* ThreadLaunch.ThreadLaunchService.use((launches) =>
      launches.launch({
        ...byOtherAgent({ ...input, initialMessage: { ...input.initialMessage!, messageId } }),
        place: "sandbox",
      }),
    ).pipe(Effect.provide(started));
    yield* Deferred.await(making);

    const recovery = yield* ProviderRuntimeRecovery.make;
    yield* recovery.reconcile("shutdown");
    yield* Scope.close(scope, Exit.void);
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { runs } = yield* threads.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map(({ status }) => status),
      ["starting"],
    );
  }).pipe(Effect.provide(harness.layerServices));
});

it.effect.each([
  { who: "its agent", status: "starting" },
  { who: "a person", status: "failed" },
] as const)("a sandbox $who asked for that does not start leaves the turn $status", (asks) => {
  const byAgent = asks.who === "its agent";
  const sources: Array<unknown> = [];
  const switching = {
    clientRequestId: "asked",
    requestedAtMs: 0,
    to: "sandbox" as const,
    ...(byAgent && { byAgent: true as const }),
  };
  let problem: ComputeStartProblem | undefined;
  const dropped = vi.fn(() => Effect.void);
  const { layer, say, launch } = makeSwitchedFixture(
    { commit: "a".repeat(40) },
    {
      git: sandboxGit,
      compute: layerStub({
        startPlace: () => Effect.succeed({ default: "machine" }),
        binding: (_, { threadId }) =>
          Effect.succeed({ threadId, revision: 1, binding: null, switching }),
        bound: () => Effect.succeed(false),
        settled: () => Effect.void,
        applySwitch: () => Effect.succeed(null),
        returning: () => Effect.sync(() => problem === undefined),
        returned: () =>
          Effect.sync(() => ({
            machine: "Laptop",
            ...(problem && { problem: { reason: "other" as const, start: problem, atMs: 0 } }),
          })),
        parentFiles: () => Effect.succeed(null),
        startSandbox: ({ source }) => {
          sources.push(source);
          return Effect.fail(cannotStart({ reason: "no_room" }));
        },
        startFailed: (_, start) =>
          Effect.sync(() => {
            if (byAgent) problem = start;
            return byAgent;
          }),
        dropSandbox: dropped,
      }),
    },
  );
  return Effect.gen(function* () {
    yield* launch;
    const run = yield* (yield* say("agent", "Go on"))(asks.status);
    assert.equal(run.place, byAgent ? undefined : "sandbox");
    assert.deepEqual(problem, byAgent ? { reason: "no_room" } : undefined);
    assert.equal(dropped.mock.calls.length, byAgent ? 1 : 0);
    assert.lengthOf(sources, 1);
  }).pipe(Effect.provide(layer));
});

it.live("says what a sandbox would start with, and refuses what would leave work behind", () =>
  withGitRepo("launch-move-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const run = (cwd: string, ...args: string[]) =>
        git
          .execute({ operation: "launch-test", cwd, args })
          .pipe(Effect.map(({ stdout }) => stdout.trim()));
      const commit = (cwd: string, message: string) =>
        run(cwd, "commit", "-q", "--allow-empty", "-m", message);
      const head = (cwd: string) => run(cwd, "rev-parse", "HEAD");
      const start = yield* head(repo);
      yield* commit(repo, "upstream");
      const upstream = yield* head(repo);
      yield* run(repo, "remote", "add", "origin", repo);
      yield* run(repo, "fetch", "-q", "origin");
      yield* run(repo, "branch", "-q", "--set-upstream-to=origin/main");
      yield* run(repo, "reset", "-q", "--hard", start);
      yield* commit(repo, "mine");
      const mine = yield* head(repo);
      const worktree = path.join(tmp, "own");
      yield* run(repo, "worktree", "add", "-q", "-b", "t3/own", worktree);
      let alone = true;
      let atWork: { readonly title: string } | null = null;
      const { layer } = makeSandboxFixture({
        workspaceRoot: repo,
        adapters: [{ ...codexAdapter, computeV1: true }],
        compute: layerStub({
          ownWorktree: () => Effect.sync(() => (alone ? worktree : undefined)),
          atWorkIn: () => Effect.sync(() => atWork as never),
          startPlace: () => Effect.succeed({ default: "machine" }),
          startProblem: () => Effect.succeed(null),
          bound: () => Effect.succeed(false),
        }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const thread = (name: string, workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy) =>
          launches.launch({
            ...launchInput({
              command: `command:launch:${name}`,
              thread: `thread:launch:${name}`,
              ...(workspace && { workspace }),
            }),
            place: "machine",
          });
        const folder = yield* thread("folder");
        yield* fileSystem.writeFileString(path.join(repo, "notes.md"), "the user's\n");
        const follows = { follows: "origin/main", behind: 1, ahead: 1 };
        assert.deepEqual(yield* launches.checkMove(folder.threadId), {
          starts: { commit: mine, branch: "main", ...follows },
          ownWorktree: false,
          comes: 0,
          stays: ["notes.md"],
          commitsLeft: 0,
        });
        assert.deepInclude(yield* launches.checkMove(folder.threadId, upstream), {
          base: { commit: upstream },
          commitsLeft: 1,
        });
        assert.deepInclude(yield* launches.checkMove(folder.threadId, "origin/gone"), {
          problem: "There is no branch or commit `origin/gone` here, and none could be fetched.",
        });

        const own = yield* thread("own", { type: "existing_worktree", worktreePath: worktree });
        yield* commit(worktree, "the thread's own");
        yield* fileSystem.writeFileString(path.join(worktree, "new.md"), "new\n");
        yield* fileSystem.writeFileString(path.join(worktree, ".env.local"), "TOKEN=stays\n");
        assert.deepInclude(yield* launches.checkMove(own.threadId), {
          ownWorktree: true,
          comes: 1,
          stays: [".env.local"],
        });
        assert.notProperty(yield* launches.checkMove(own.threadId), "shared");
        // A pushed branch follows itself, and says nothing of how old the work is.
        yield* run(repo, "update-ref", "refs/remotes/origin/t3/own", "t3/own");
        yield* run(repo, "branch", "-q", "--set-upstream-to=origin/t3/own", "t3/own");
        yield* run(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        const pushed = yield* launches.checkMove(own.threadId);
        assert.deepInclude("starts" in pushed ? pushed.starts : {}, {
          follows: "origin/t3/own",
          behind: 0,
          base: { name: "origin/main", behind: 1 },
        });
        alone = false;
        assert.deepInclude(yield* launches.checkMove(own.threadId), { shared: true, comes: 1 });
        atWork = { title: "Next door" };
        const taken = yield* launches.checkMove(own.threadId);
        assert.match("problem" in taken ? taken.problem : "", /"Next door", is at work/);
        const lost = yield* launches.checkMove(own.threadId, "origin/main");
        assert.match(
          "problem" in lost ? lost.problem : "",
          /2 uncommitted files and 1 commit that `origin\/main` lacks/,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("takes back what an agent would go on with, along with its switch", () => {
  const waits = Deferred.makeUnsafe<void>();
  const { layer, threadId, say, launch } = makeSwitchedFixture(
    { commit: "a".repeat(40) },
    {
      git: {
        ...sandboxGit,
        createWorktree: () => Deferred.succeed(waits, undefined).pipe(Effect.andThen(Effect.never)),
      },
    },
  );
  const asked = {
    clientRequestId: "asked",
    requestedAtMs: 5,
    to: "sandbox",
    byAgent: true,
  } as const;
  const status = { threadId, revision: 1, binding: null };
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launch;
    yield* say("user", "Go on");
    yield* Deferred.await(waits);
    yield* say("agent", switchRequestId(asked));
    const statuses = Effect.map(threads.getThreadProjection(threadId), ({ runs }) =>
      runs.map((run) => run.status),
    );
    assert.deepEqual(yield* statuses, ["preparing", "queued"]);
    yield* switchAs(
      threads,
      {
        binding: () => Effect.succeed({ ...status, switching: asked }),
        switchTo: () => Effect.succeed(status),
      },
      { kind: "client", sessionId: AuthSessionId.make("person"), scopes: [] },
      { threadId, bindingRevision: 1, clientRequestId: "no", to: null },
    );
    assert.deepEqual(yield* statuses, ["preparing", "cancelled"]);

    yield* say("agent", "its sandbox ended");
    yield* withdrawNext(threads, threadId);
    assert.deepEqual(yield* statuses, ["preparing", "cancelled", "cancelled"]);

    // What T3 left for a silent sandbox doesn't go to the machine with a person's own switch.
    yield* say("agent", `${SILENT}call`);
    const toMachine = { ...asked, to: "machine" } as const;
    yield* switchAs(
      threads,
      {
        binding: () => Effect.die("only read to take one back"),
        switchTo: () => Effect.succeed({ ...status, switching: toMachine }),
      },
      { kind: "client", sessionId: AuthSessionId.make("person"), scopes: [] },
      { threadId, bindingRevision: 1, clientRequestId: "yes", to: "machine" },
    );
    assert.deepEqual((yield* statuses).slice(3), ["cancelled"]);

    // One that was cancelled is queued again under the same request, and the next one replaces it.
    assert.isTrue(yield* queueNext(threads, threadId, "its sandbox ended", "Once more"));
    assert.deepEqual((yield* statuses).slice(4), ["queued"]);
    assert.isTrue(yield* queueNext(threads, threadId, "another", "Go on there"));
    assert.deepEqual((yield* statuses).slice(4), ["cancelled", "queued"]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { author: "a person", agent: false },
  { author: "another agent", agent: true },
])(
  "goes on here after a failed new sandbox once a person took the thread back, with a message of $author",
  ({ agent }) => {
    const made: Array<unknown> = [];
    const { layer: compute, dropSandbox } = layerStarts(
      ({ source }) => {
        made.push(source);
        return Effect.fail(cannotStart({ reason: "no_room" }));
      },
      () => Effect.succeed("d".repeat(64)),
    );
    const harness = makeSandboxFixture({
      adapters: [{ ...codexAdapter, computeV1: true }],
      compute,
      git: sandboxGit,
      startsTurns: agent,
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const events = yield* EventSink.EventSinkV2;
      const input = launchInput({
        command: "command:launch:left",
        thread: "thread:launch:left",
        message: "First message",
      });
      const { threadId } = yield* launches.launch({
        ...(agent ? byOtherAgent(input) : input),
        place: "sandbox",
      });
      const { runs: launched, turnItems } = yield* awaitRunStatus(threadId, "failed");
      const [failed] = launched;
      if (!failed) return assert.fail("expected the failed run");
      // It works from another thread's files, so that thread's agent reads why.
      assert.match(
        latestRootProviderFailure(failed, turnItems)?.message ?? "",
        /no room for another sandbox.*Isolation "shared"/,
      );
      yield* events.write({
        events: [
          {
            id: EventId.make("event:launch:left"),
            type: "run.updated",
            threadId,
            runId: failed.id,
            occurredAt: yield* DateTime.now,
            payload: { ...failed, continuesSandbox: true },
          },
        ],
      });
      yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:launch:left:next"),
        threadId,
        messageId: MessageId.make("message:launch:left:next"),
        text: "Next message",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      const awaitStart = (runId: RunId) =>
        threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === runId &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
        );
      yield* awaitStart(failed.id);
      const [retried, next] = (yield* threads.getThreadProjection(threadId)).runs;
      assert.equal(retried?.forSandbox === true, agent);
      if (agent) {
        yield* awaitStart(next!.id);
        const after = yield* threads.getThreadProjection(threadId);
        const failures = after.turnItems.filter(
          (item) => item.type === "error" && item.runId === failed.id && item.status === "failed",
        );
        assert.deepEqual(
          failures.map(({ title }) => title),
          ["Message not run"],
        );
        assert.equal(after.runs[0]?.status, "failed");
      }
      const { runs } = yield* threads.getThreadProjection(threadId);
      if (!agent) assert.equal(runs[0]?.status, "starting");
      assert.isUndefined(runs[0]?.place);
      assert.lengthOf(made, 1);
      expect(dropSandbox).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "gives up a failed sandbox for this machine, with only the message a person chose",
  () => {
    const making = Deferred.makeUnsafe<void>();
    const written = Deferred.makeUnsafe<void>();
    const compute = layerStarts(() =>
      Deferred.succeed(making, undefined).pipe(
        Effect.andThen(Deferred.await(written)),
        Effect.andThen(Effect.fail(cannotStart({ reason: "no_room" }))),
      ),
    );
    const harness = makeSandboxFixture({
      adapters: [{ ...codexAdapter, computeV1: true }],
      compute: compute.layer,
      git: sandboxGit,
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId, projection } = yield* launches.launch(
        byOtherAgent(
          launchInput({
            command: "command:launch:held",
            thread: "thread:launch:held",
            message: "First message",
          }),
        ),
      );
      assert.isTrue(projection.runs[0]?.forSandbox);
      yield* Deferred.await(making);
      for (const sender of [
        { createdBy: "user", creationSource: "web" },
        {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:launch:other"),
        },
      ] as const)
        yield* threads.sendToThread({
          ...sender,
          projectId,
          commandId: CommandId.make(`command:launch:held:${sender.createdBy}`),
          threadId,
          messageId: MessageId.make(`message:launch:held:${sender.createdBy}`),
          text: "Next message",
          attachments: [],
          mode: "auto",
        });
      yield* Deferred.succeed(written, undefined);
      yield* awaitRunStatus(threadId, "failed");
      yield* threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.filter(
          ({ event }) => event.type === "run.updated" && event.payload.queueHeld === true,
        ),
        Stream.take(2),
        Stream.runDrain,
      );
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:held:machine"),
        threadId,
        runId: projection.runs[0]!.id,
        place: "machine",
      });
      const { runs } = yield* awaitRunStatus(threadId, "starting");
      assert.deepEqual(
        runs.map(({ status, queueHeld, forSandbox }) => [status, queueHeld === true, forSandbox]),
        [
          ["starting", false, undefined],
          ["queued", false, undefined],
          ["queued", false, true],
        ],
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  {
    driver: "codex",
    installed: "0.177.4",
    needs: { agentName: "Codex", minimumVersion: "0.179.0" },
  },
  {
    driver: "claudeAgent",
    installed: "2.1.289",
    needs: { agentName: "Claude Code", minimumVersion: "2.1.290" },
  },
])(
  "makes no sandbox for a $driver whose version it has to look up first and is too old",
  ({ driver, installed, needs }) => {
    const making = vi.fn(() => Effect.succeed({}));
    const provider = (installedVersion: string | null) =>
      ({ instanceId: modelSelection.instanceId, installedVersion, version: null }) as never;
    const harness = makeSandboxFixture({
      adapters: [{ ...codexAdapter, driver: ProviderDriverKind.make(driver), computeV1: true }],
      compute: layerStarts(making).layer,
      git: sandboxGit,
      providers: [provider(null)],
      refreshedProviders: [provider(installed)],
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch({
        ...launchInput({
          command: "command:launch:old-agent",
          thread: "thread:launch:old-agent",
          message: "First message",
        }),
        place: "sandbox",
      });
      const { turnItems } = yield* awaitRunStatus(threadId, "failed");
      const item = turnItems.find(({ type }) => type === "error");
      assert.deepEqual(item?.type === "error" && item.failure.sandbox?.problem, {
        reason: "agent_version",
        ...needs,
      });
      expect(making).not.toHaveBeenCalled();
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["nothing", "a message"])(
  "gives up a sandbox that is being made, for this machine, with %s waiting",
  (waiting) => {
    const making = Deferred.makeUnsafe<void>();
    const compute = layerStarts(() =>
      Deferred.succeed(making, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const harness = makeSandboxFixture({
      adapters: [{ ...codexAdapter, computeV1: true }],
      compute: compute.layer,
      git: sandboxGit,
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId, projection } = yield* launches.launch({
        ...launchInput({
          command: "command:launch:give-up",
          thread: "thread:launch:give-up",
          message: "First message",
        }),
      });
      yield* Deferred.await(making);
      if (waiting === "a message") {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make("command:launch:give-up:next"),
          threadId,
          messageId: MessageId.make("message:launch:give-up:next"),
          text: "Next message",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        // The queue learns of the end before the retry gets its turn.
        yield* tracker.trackWorkspaceRetry(threadId);
        yield* tracker.cancel(threadId);
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.queueHeld === true,
          ),
          Stream.runHead,
        );
      }
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:give-up:machine"),
        threadId,
        runId: projection.runs[0]!.id,
        place: "machine",
      });
      const { runs } = yield* awaitRunStatus(threadId, "starting");
      assert.isUndefined(runs[0]?.place);
      if (waiting === "a message")
        assert.deepInclude(runs[1], { status: "queued", queueHeld: false });
      expect(compute.dropSandbox).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live("chooses a sandbox only for a thread that can work there", () => {
  let readable = true;
  const folders: TaskFoldersTestState = {
    workspaceRoot: process.cwd(),
    trackedFolders: [],
    thread: null,
  };
  const harness = makeSandboxFixture({
    adapters: [{ ...codexAdapter, computeV1: true }, claudeAdapter],
    compute: layerStub({
      startPlace: () =>
        readable ? Effect.succeed({ default: "sandbox" }) : Effect.fail(failure("unavailable")),
      linkState: (link) =>
        Effect.succeed(link === "allowed" || link === "ended" ? link : "not_allowed"),
    }),
    git: sandboxGit,
    folders,
  });
  return Effect.gen(function* () {
    const { placeOf, threadStart } = yield* ThreadLaunch.ThreadLaunchService;
    const thread = {
      projectId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {},
    } as const;
    const inFolder = { type: "existing_worktree", worktreePath: "/wt" } as const;
    for (const runtimeMode of ["full-access", "auto"] as const)
      assert.deepEqual(yield* placeOf({ ...thread, runtimeMode }), { place: "sandbox" });
    assert.deepEqual(yield* placeOf({ ...thread, reuseExistingThread: true, place: "sandbox" }), {
      place: "sandbox",
    });
    // A client that names a sandbox gets the start that fails, with its reason.
    assert.deepEqual(yield* placeOf({ ...thread, workspaceStrategy: inFolder, place: "sandbox" }), {
      place: "sandbox",
      rule: "folder",
    });
    const linkOrigin = { sessionId: "link", label: "Peer", access: "full-access" } as const;
    const allowed = { ...thread, linkOrigin: { ...linkOrigin, sessionId: "allowed" } };
    assert.deepEqual(yield* placeOf(allowed), { place: "sandbox" });
    assert.deepEqual(yield* placeOf({ ...allowed, place: "sandbox" }), { place: "sandbox" });
    for (const [change, rule] of [
      [{ place: "machine" }],
      [{ workspaceStrategy: inFolder }, "folder"],
      [{ initialMessage: undefined }, "message"],
      [{ reuseExistingThread: true }],
      [{ place: "sandbox", linkOrigin }, "link"],
      [{ place: "sandbox", workflowRun: { workflowRunId: "run", stepId: "step" } }, "step"],
    ] as ReadonlyArray<[object, ("folder" | "link" | "message" | "step")?]>)
      assert.deepEqual(yield* placeOf({ ...thread, ...change }), {
        place: "machine",
        ...(rule && { rule }),
        ...(rule === "link" && {
          linkRefusal: linkRefusal(linkOrigin, "Workshop", "new", "not_allowed"),
        }),
      });
    const over = yield* placeOf({ ...thread, linkOrigin: { ...linkOrigin, sessionId: "ended" } });
    assert.include(over.linkRefusal, "over a link that has ended");
    assert.notInclude(over.linkRefusal, "administrator");
    for (const [change, reason] of [
      [{ modelSelection: claudeModelSelection }, "agent"],
      [{ runtimeMode: "auto-accept-edits" }, "access_mode"],
      [{ interactionMode: "plan" }, "interaction_mode"],
    ] as const) {
      const changed = { ...thread, ...change };
      assert.deepEqual(yield* placeOf(changed), { place: "machine", problem: { reason } });
      const { instanceId: providerInstanceId } = changed.modelSelection;
      assert.equal(
        (yield* threadStart({ ...changed, providerInstanceId }))?.problem?.reason,
        reason,
      );
    }
    yield* withGitRepo("launch-several-", ({ repo }) =>
      Effect.gen(function* () {
        folders.trackedFolders = [{ name: "api", path: repo }];
        const problem = { reason: "repositories" } as const;
        assert.deepEqual(yield* placeOf(thread), { place: "machine", problem });
        folders.trackedFolders = [];
      }),
    );
    readable = false;
    assert.deepEqual(yield* placeOf(thread), { place: "machine", problem: { reason: "other" } });
  }).pipe(Effect.provide(harness.layer));
});

it.live("starts a thread where its project says, unless it names a place", () => {
  const compute = layerStarts(() => Effect.succeed({}));
  const byProject = (newThreadPlace: "server" | "sandbox" | "machine") => ({
    projectSettingsOverrides: { [projectId]: { newThreadPlace } },
  });
  const started = (
    serverSettings: LaunchFixtureOptions["serverSettings"],
    byServer: "sandbox" | "machine",
    place?: "sandbox" | "machine",
  ) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch({
        ...launchInput({ command: "command:launch:place", message: "Start" }),
        ...(place && { place }),
      });
      const offer = yield* launches.threadStart({
        projectId,
        providerInstanceId: modelSelection.instanceId,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { runs } = yield* threads.getThreadProjection(threadId);
      return [runs[0]?.place ?? "machine", offer?.setBy];
    }).pipe(
      Effect.provide(
        makeSandboxFixture({
          adapters: [{ ...codexAdapter, computeV1: true }],
          compute: Layer.effect(
            ComputeService,
            Effect.map(ComputeService, (service) => ({
              ...service,
              startPlace: () => Effect.succeed({ default: byServer }),
            })),
          ).pipe(Layer.provide(compute.layer)),
          git: sandboxGit,
          serverSettings,
        }).layer,
      ),
    );
  return Effect.gen(function* () {
    assert.deepEqual(yield* started({}, "sandbox"), ["sandbox", undefined]);
    assert.deepEqual(yield* started({}, "machine"), ["machine", undefined]);
    const everywhere = { newThreadPlace: "machine" } as const;
    assert.deepEqual(yield* started(everywhere, "sandbox"), ["machine", "projects"]);
    const project = { ...everywhere, ...byProject("sandbox") };
    assert.deepEqual(yield* started(project, "machine"), ["sandbox", "project"]);
    assert.deepEqual(yield* started(project, "machine", "machine"), ["machine", "project"]);
    assert.deepEqual(yield* started(byProject("machine"), "sandbox"), ["machine", "project"]);
    assert.deepEqual(yield* started(byProject("machine"), "sandbox", "sandbox"), [
      "sandbox",
      "project",
    ]);
    const asServer = { ...everywhere, ...byProject("server") };
    assert.deepEqual(yield* started(asServer, "sandbox"), ["sandbox", undefined]);
  });
});
