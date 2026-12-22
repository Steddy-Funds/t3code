import {
  CommandId,
  type ComputeFailure,
  type ComputeMachineRequest,
  type ComputeRunInput,
  type ComputeSandboxStart,
  type ComputeStartAccess,
  type ComputeStartMachinesInput,
  type ComputeStartPlace,
  type ComputeStartProblem,
  type ComputeThreadStart,
  type ComputeThreadStartInput,
  type ProjectId,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ComputeActor } from "../compute/ComputePorts.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { isFailure } from "../compute/Core.ts";
import { startWithMachine } from "../compute/MachineAccess.ts";
import { cannotStart, ComputeStartFailure, withShared } from "../compute/Start.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { FIRST_ISOLATED } from "./Adapters/ComputeCodex.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import type { ThreadLaunchInput, ThreadLaunchWorkspaceStrategy } from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const isStartFailure = Schema.is(ComputeStartFailure);

const RUN_TEXT = {
  machine: "Only a new sandbox can start with the files of an earlier run.",
  project: "That run is not in this project.",
  removed: "The files that run started with are no longer kept. Start from a branch instead.",
  unread: "The files that run started with could not be read. Try again.",
};

/** Why a new thread can't start with what an earlier run started with. */
export class SandboxRunError extends Schema.TaggedError<SandboxRunError>()("SandboxRunError", {
  reason: Schema.Literals(["machine", "project", "removed", "unread"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return RUN_TEXT[this.reason];
  }
}
const isSandboxRunError = Schema.is(SandboxRunError);

const ACCESS_TEXT = {
  message: "Access to a machine starts with a thread's first message.",
  mode: "Only a thread in Full access and out of Plan mode can use a machine. Change the mode, or start without the machine.",
  machine: "That machine is no longer linked with full access. Choose another one, or none.",
  folders: "Access can't be given to one of these folders. Use full paths, outside folders with logins such as .ssh.",
  unread: "The machine you chose could not be checked. Try again, or start without it.",
};

/** Why a new thread can't get the machine chosen for it. Said before the thread is made. */
export class StartAccessError extends Schema.TaggedError<StartAccessError>()("StartAccessError", {
  reason: Schema.Literals(["message", "mode", "machine", "folders", "unread"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return ACCESS_TEXT[this.reason];
  }
}
const accessError = (cause: ComputeFailure) =>
  new StartAccessError({
    reason:
      cause.reason === "policy"
        ? "mode"
        : cause.reason === "link"
          ? "machine"
          : cause.reason === "roots"
            ? "folders"
            : "unread",
    cause,
  });

/** A machine for a new thread, and the person who chose it. Only their own request makes one. */
export interface ChosenMachine {
  readonly request: ComputeMachineRequest;
  readonly chosenBy: Extract<ComputeActor, { readonly kind: "client" }>;
}

export interface SandboxPreparation {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
  readonly machineAccess?: ChosenMachine | undefined;
}

interface SandboxPlace {
  readonly place: ComputeStartPlace;
  readonly rule?: "message" | "link" | "folder";
  /** Why it can't have the sandbox it would get by default. */
  readonly problem?: ComputeStartProblem;
}

/** Starts threads in a sandbox of their own: where one may, from which commit, and its progress. */
export const make = Effect.gen(function* () {
  const compute = yield* ComputeService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const git = yield* GitWorkflow.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const settings = yield* ServerSettings.ServerSettingsService;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const agentProblem = Effect.fn("SandboxThreadStart.agentProblem")(function* ({
    providerInstanceId,
    runtimeMode,
    interactionMode,
  }: ComputeThreadStartInput) {
    const adapter = Option.getOrUndefined(
      yield* adapters.get(providerInstanceId).pipe(Effect.option),
    );
    if (!adapter?.computeV1) return { reason: "agent" } satisfies ComputeStartProblem;
    if (adapter.driver === "codex") {
      const versionIn = (all: ReadonlyArray<ServerProvider>) => {
        const provider = all.find(({ instanceId }) => instanceId === providerInstanceId);
        return provider?.installedVersion ?? provider?.version;
      };
      // Just after T3 starts it hasn't looked yet, and a sandbox made for an old one is wasted.
      const version =
        versionIn(yield* providers.getProviders) ??
        versionIn(yield* providers.refreshInstance(providerInstanceId));
      if (version && compareSemverVersions(version, FIRST_ISOLATED) < 0)
        return {
          reason: "agent_version",
          minimumVersion: FIRST_ISOLATED,
        } satisfies ComputeStartProblem;
    }
    if (adapter.computeSignIn && !(yield* adapter.computeSignIn))
      return { reason: "agent_login" } satisfies ComputeStartProblem;
    const ceiling = settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access";
    if (runtimeMode !== "full-access" || ceiling !== "full-access")
      return { reason: "access_mode" } satisfies ComputeStartProblem;
    if (interactionMode !== "default")
      return { reason: "interaction_mode" } satisfies ComputeStartProblem;
    return null;
  });

  const projectProblem = Effect.fn("SandboxThreadStart.projectProblem")(function* (
    projectId: ProjectId,
  ) {
    const noRepository: ComputeStartProblem = { reason: "no_repository" };
    if (yield* managedFolders.isScratchProject(projectId)) return noRepository;
    const project = Option.getOrUndefined(
      yield* projects.getById(projectId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (!project) return noRepository;
    const cwd = project.workspaceRoot;
    const root = yield* git.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
    const realPath = (folder: string) =>
      fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
    // The sandbox gets the whole repository, and its agent would start above the project's folder.
    if (root === null) return noRepository;
    if ((yield* realPath(root)) !== (yield* realPath(cwd)))
      return { reason: "subfolder" } satisfies ComputeStartProblem;
    const committed = yield* git
      .hasCommit({ cwd, refName: "HEAD" })
      .pipe(Effect.orElseSucceed(() => false));
    if (!committed) return { reason: "no_commit" } satisfies ComputeStartProblem;
    const modules = yield* fileSystem
      .readFileString(path.join(cwd, ".gitmodules"))
      .pipe(Effect.orElseSucceed(() => ""));
    if (modules.includes("[submodule"))
      return { reason: "submodules" } satisfies ComputeStartProblem;
    const plan = yield* taskFolders.plan({ projectId }).pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not read a project's folders", cause)),
      Effect.orElseSucceed(() => null),
    );
    return plan?.trackedRepositories.length
      ? ({ reason: "repositories" } satisfies ComputeStartProblem)
      : null;
  });

  /** Null where no thread can have a sandbox without someone being asked. */
  const threadStart = Effect.fn("SandboxThreadStart.threadStart")(function* (
    input: ComputeThreadStartInput,
  ) {
    const place = yield* compute.startPlace();
    if (!place) return null;
    const problem =
      (yield* agentProblem(input)) ?? (yield* projectProblem(input.projectId)) ?? place.problem;
    const start: ComputeThreadStart = { default: place.default, ...(problem && { problem }) };
    return start;
  });

  const startMachines = Effect.fn("SandboxThreadStart.startMachines")(function* ({
    projectId,
    ...modes
  }: ComputeStartMachinesInput) {
    const project = Option.getOrUndefined(
      yield* projects.getById(projectId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    return yield* compute.startMachines({ ...modes, projectFolder: project?.workspaceRoot });
  });

  /** Null where the thread needs no access: it runs on the machine that was chosen. */
  const chooseMachine = Effect.fn("SandboxThreadStart.chooseMachine")(function* ({
    chosen,
    place,
    initialMessage,
    runtimeMode,
    interactionMode,
  }: Pick<ThreadLaunchInput, "runtimeMode" | "interactionMode" | "place"> & {
    readonly chosen: ComputeStartAccess;
    readonly initialMessage?: object | undefined;
  }) {
    if (!initialMessage) return yield* new StartAccessError({ reason: "message" });
    if (place !== "sandbox" && compute.isThisMachine(chosen.environmentId)) return null;
    return yield* compute
      .startRequest({ runtimeMode, interactionMode, chosen })
      .pipe(Effect.mapError(accessError));
  });

  /** Hands a prepared run to its agent, with the machine chosen for it. */
  const release = (
    {
      commandId,
      machineAccess,
    }: Pick<SandboxPreparation, "commandId" | "machineAccess">,
    threadId: ThreadId,
    runId: RunId,
  ) =>
    startWithMachine(
      threads,
      compute,
      { threadId, runId, attempt: commandId, chosenBy: machineAccess?.chosenBy },
      threads
        .dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`${commandId}:release`),
          threadId,
          runId,
        })
        .pipe(Effect.asVoid),
    );

  /** Where a new thread runs. `rule` keeps it on the machine whatever the default says. */
  const placeOf = Effect.fn("SandboxThreadStart.placeOf")(function* ({
    place,
    initialMessage,
    reuseExistingThread,
    workspaceStrategy: strategy,
    modelSelection,
    linkOrigin,
    workflowRun,
    ...input
  }: Pick<
    ThreadLaunchInput,
    | "projectId"
    | "modelSelection"
    | "runtimeMode"
    | "interactionMode"
    | "workspaceStrategy"
    | "linkOrigin"
    | "workflowRun"
  > & {
    readonly place?: ComputeStartPlace | undefined;
    readonly initialMessage?: object | undefined;
    readonly reuseExistingThread?: boolean | undefined;
  }) {
    const inFolder =
      strategy.type === "existing_worktree" ||
      (strategy.type === "worktree" && Boolean(strategy.repositories?.length));
    // Without a message there is no turn yet that could wait for a sandbox.
    const rule = !initialMessage ? "message" : linkOrigin ? "link" : inFolder ? "folder" : null;
    const machine: SandboxPlace = { place: "machine", ...(rule && { rule }) };
    // Neither has the right to make a sandbox without someone being asked.
    if (!initialMessage || linkOrigin || workflowRun) return machine;
    if (place) return { ...machine, place };
    // A thread that exists stays where it is.
    if (reuseExistingThread || inFolder) return machine;
    const start = yield* threadStart({
      ...input,
      providerInstanceId: modelSelection.instanceId,
    }).pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not read the sandbox default", cause)),
      Effect.orElseSucceed((): ComputeThreadStart => ({
        default: "sandbox",
        problem: { reason: "other" },
      })),
    );
    if (start?.default !== "sandbox") return machine;
    return start.problem
      ? { ...machine, problem: start.problem }
      : { ...machine, place: start.default };
  });

  /** Read once, so that a branch that moves meanwhile can't change what the thread gets. */
  const readSource = Effect.fn("SandboxThreadStart.readSource")(function* (
    strategy: ThreadLaunchWorkspaceStrategy,
    projectRoot: string,
  ) {
    const cwd = strategy.type === "existing_worktree" ? strategy.worktreePath : projectRoot;
    const commitOf = (revision: string) => git.resolveCommit({ cwd, revision });
    const source = (commit: string, branch: string | null | undefined) => ({
      commit,
      ...(branch && { branch }),
    });
    if (strategy.type !== "worktree") {
      const branch =
        (strategy.type === "root" ? strategy.branch : undefined) ??
        (yield* git.currentBranch(cwd).pipe(Effect.orElseSucceed(() => null)));
      const { commitSha } = yield* commitOf(branch ? `refs/heads/${branch}` : "HEAD");
      return source(commitSha, branch);
    }
    const { baseRef, startFromOrigin } = strategy;
    const remote = yield* git
      .resolveWorktreeBaseRemote({ cwd, refName: baseRef })
      .pipe(Effect.orElseSucceed(() => null));
    if (startFromOrigin && remote) {
      const fetched = yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseRef, remote });
      if (fetched) return source(fetched.commitSha, remote.branchName);
    }
    const local = yield* commitOf(`refs/heads/${baseRef}`).pipe(Effect.option);
    if (Option.isSome(local)) return source(local.value.commitSha, baseRef);
    return yield* commitOf(baseRef === "-" ? "@{-1}" : baseRef).pipe(
      Effect.map(({ commitSha }) => source(commitSha, remote?.branchName)),
      Effect.catch((error) =>
        remote
          ? commitOf(`refs/remotes/${remote.remoteName}/${remote.branchName}`).pipe(
              Effect.map(({ commitSha }) => source(commitSha, remote.branchName)),
            )
          : Effect.fail(error),
      ),
    );
  });

  const runSource = Effect.fn("SandboxThreadStart.runSource")(
    function* (run: ComputeRunInput, projectId: ProjectId) {
      const thread = yield* threads.getThreadShell(run.threadId);
      const project = Option.getOrUndefined(yield* projects.getById(projectId));
      if (!project || thread?.projectId !== projectId)
        return yield* new SandboxRunError({ reason: "project" });
      const source = yield* compute.runSource(run);
      const kept =
        !("commit" in source) ||
        (yield* git.hasCommit({ cwd: project.workspaceRoot, refName: source.commit }));
      return kept ? source : yield* new SandboxRunError({ reason: "removed" });
    },
    Effect.mapError((cause) =>
      isSandboxRunError(cause)
        ? cause
        : new SandboxRunError({
            reason: isFailure(cause) && cause.code === "not_found" ? "removed" : "unread",
            cause,
          }),
    ),
    Effect.tapError(({ reason, cause }) =>
      Effect.logWarning("A thread can't start from a run", { reason, cause }),
    ),
  );

  /** Says it before the thread is made. */
  const checkRun = Effect.fn("SandboxThreadStart.checkRun")(function* ({
    projectId,
    workspaceStrategy: strategy,
    place,
  }: Pick<ThreadLaunchInput, "projectId" | "workspaceStrategy" | "place">) {
    if (strategy.type !== "root" || !strategy.fromRun) return;
    if (place !== "sandbox") return yield* new SandboxRunError({ reason: "machine" });
    yield* runSource(strategy.fromRun, projectId);
  }, Effect.asVoid);

  const prepare = Effect.fn("SandboxThreadStart.prepare")(function* (
    preparation: SandboxPreparation,
    threadId: ThreadId,
    runId: RunId,
    releaseWorkspace: Effect.Effect<void>,
  ) {
    const { commandId, projectId, workspaceStrategy: strategy } = preparation;
    const { binding, ended } = yield* compute
      .binding({ kind: "thread", threadId }, { threadId })
      .pipe(Effect.orElseSucceed(() => ({ binding: null, ended: undefined })));
    const withMark = (start: ComputeSandboxStart): ComputeSandboxStart =>
      ended ? { continues: true, ...start } : start;
    const show = (start: ComputeSandboxStart) =>
      setupTracker.update(threadId, (snapshot) => ({ ...snapshot, sandbox: withMark(start) }));
    yield* setupTracker.begin({
      threadId,
      branch: null,
      baseRef: strategy.type === "worktree" ? strategy.baseRef : (strategy.branch ?? null),
      stages: ["fetch", "checkout", "agent"],
      fiber: yield* Effect.fiber,
    });
    yield* show({});
    yield* Effect.gen(function* () {
      yield* setupTracker.stageStatus(threadId, "fetch", "running");
      yield* threads.dispatch({
        type: "prepared-run.progress",
        commandId: CommandId.make(`${commandId}:progress:sandbox`),
        threadId,
        runId,
        phase: "sandbox",
      });
      const thread = yield* threads.getThreadShell(threadId);
      const project = Option.getOrUndefined(yield* projects.getById(projectId));
      if (!thread || !project) return yield* cannotStart({ reason: "other" });
      // A person can choose a sandbox where it isn't the default, and things change before a retry.
      const start = yield* threadStart({ ...thread, projectId });
      if (!start || start.problem) return yield* cannotStart(start?.problem ?? { reason: "other" });
      const snapshotDigest = yield* compute.parentFiles(threadId);
      const fromCommit = readSource(strategy, project.workspaceRoot).pipe(
        Effect.tapError((cause) => Effect.logWarning("Could not read the commit to copy", cause)),
        Effect.mapError(() => cannotStart({ reason: "copy" })),
      );
      const fromRun =
        strategy.type === "root" && strategy.fromRun
          ? runSource(strategy.fromRun, projectId).pipe(
              Effect.mapError(
                ({ message }) =>
                  new ComputeStartFailure({
                    start: { problem: { reason: "copy" } },
                    detail: message,
                  }),
              ),
            )
          : null;
      const starting = compute.startSandbox({
        threadId,
        source: snapshotDigest
          ? { snapshotDigest }
          : // One that worked in a sandbox goes on with what that one left.
            binding?.state === "bound"
            ? null
            : yield* fromRun ?? fromCommit,
        onProgress: Effect.fnUntraced(function* (stage, sandbox) {
          yield* show(sandbox);
          if (stage === "create") return;
          yield* setupTracker.stageStatus(threadId, "fetch", "done");
          yield* setupTracker.stageStatus(threadId, "checkout", "running");
        }),
      });
      const ready = yield* snapshotDigest
        ? starting.pipe(
            Effect.mapError((error) => (isStartFailure(error) ? withShared(error) : error)),
          )
        : starting;
      yield* show(ready);
      yield* setupTracker.stageStatus(threadId, "fetch", "done");
      yield* setupTracker.stageStatus(threadId, "checkout", "done");
      yield* setupTracker.markUncancellable(threadId);
      yield* setupTracker.stageStatus(threadId, "agent", "running");
      yield* release(preparation, threadId, runId).pipe(
        Effect.andThen(releaseWorkspace),
        Effect.uninterruptible,
      );
      yield* setupTracker.stageStatus(threadId, "agent", "done");
      yield* setupTracker.finish(threadId, "done");
    }).pipe(
      Effect.mapError((error) =>
        isStartFailure(error)
          ? new ComputeStartFailure({ ...error, start: withMark(error.start) })
          : error,
      ),
      Effect.onError((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return setupTracker.finish(threadId, "cancelled");
        const { start, message } = startFailureOf(Cause.squash(cause));
        return show(start).pipe(Effect.andThen(setupTracker.finish(threadId, "failed", message)));
      }),
    );
  });

  return {
    threadStart,
    startMachines,
    chooseMachine,
    placeOf,
    checkRun,
    prepare,
    release,
    drop: compute.dropSandbox,
    bound: compute.bound,
  };
});

/** What a failed start says. Anything unforeseen is a sandbox that wasn't made. */
export const startFailureOf = (error: unknown): ComputeStartFailure =>
  isStartFailure(error) ? error : cannotStart({ reason: "other" });
