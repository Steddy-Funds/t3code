import {
  CommandId,
  type ComputeBindingStatus,
  isRuntimeModeAbove,
  ComputeCommit,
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
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ComputeActor } from "../compute/ComputePorts.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { failure, isFailure } from "../compute/Core.ts";
import { startWithMachine } from "../compute/MachineAccess.ts";
import { linkRefusal } from "../compute/Refusals.ts";
import { cannotStart, ComputeStartFailure, modeProblem, withShared } from "../compute/Start.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ComputeClaude from "./Adapters/ComputeClaude.ts";
import * as ComputeCodex from "./Adapters/ComputeCodex.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import type { ThreadLaunchInput, ThreadLaunchWorkspaceStrategy } from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const FIRST_ISOLATED = new Map<string, { agentName: string; minimumVersion: string }>([
  ["codex", { agentName: "Codex", minimumVersion: ComputeCodex.FIRST_ISOLATED }],
  ["claudeAgent", { agentName: "Claude Code", minimumVersion: ComputeClaude.FIRST_ISOLATED }],
]);

const isStartFailure = Schema.is(ComputeStartFailure);
const isCommitId = Schema.is(ComputeCommit);

const RUN_TEXT = {
  machine: "Only a new sandbox can start with the files of an earlier run.",
  project: "That run is not in this project.",
  removed: "The files that run started with are no longer kept. Start from a branch instead.",
  unread: "The files that run started with could not be read. Try again.",
};

/** Why a new thread can't start with what an earlier run started with. */
export class SandboxRunError extends Schema.TaggedError<SandboxRunError>()("SandboxRunError", {
  reason: Schema.Literals(["machine", "project", "removed", "unread"]),
  /** The commit those files were changes on, if the project still has it. */
  commit: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.commit)
      return `The files that run started with are no longer kept. They were changes on commit ${this.commit}, which the project still has.`;
    return RUN_TEXT[this.reason];
  }
}
const isSandboxRunError = Schema.is(SandboxRunError);

const ACCESS_TEXT = {
  message: "Access to a machine starts with a thread's first message.",
  mode: "Only a thread in Full access and out of Plan mode can use a machine. Change the mode, or start without the machine.",
  folders:
    "Access can't be given to one of these folders. Use full paths, outside folders with logins such as .ssh.",
};

/** Why a new thread can't get the machine chosen for it. Said before the thread is made. */
export class StartAccessError extends Schema.TaggedError<StartAccessError>()("StartAccessError", {
  reason: Schema.Literals(["message", "mode", "folders"]),
}) {
  override get message(): string {
    return ACCESS_TEXT[this.reason];
  }
}

type Person = Extract<ComputeActor, { readonly kind: "client" }>;

/** A machine for a new thread, and the person who chose it. Only their own request makes one. */
export interface ChosenMachine {
  readonly access: ComputeStartAccess;
  readonly chosenBy: Person;
}

export interface SandboxPreparation {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
  readonly startedBy?: Person | undefined;
  /** Set where no person wrote the message: whether one waits for the thread since. */
  readonly personWaits?: Effect.Effect<boolean> | undefined;
}

interface SandboxPlace {
  readonly place: ComputeStartPlace;
  readonly rule?: "message" | "step" | "link" | "folder";
  /** What an agent reads where the rule is "link". */
  readonly linkRefusal?: string;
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
    const needed = FIRST_ISOLATED.get(adapter.driver);
    if (needed) {
      const versionIn = (all: ReadonlyArray<ServerProvider>) => {
        const provider = all.find(({ instanceId }) => instanceId === providerInstanceId);
        return provider?.installedVersion ?? provider?.version;
      };
      // Just after T3 starts it hasn't looked yet, and a sandbox made for an old one is wasted.
      // An update in a terminal goes unnoticed too, so a version that is too old is read again.
      const isOld = (version: string) => compareSemverVersions(version, needed.minimumVersion) < 0;
      const known = versionIn(yield* providers.getProviders);
      const version =
        known && !isOld(known)
          ? known
          : versionIn(yield* providers.refreshInstance(providerInstanceId));
      if (version && isOld(version))
        return { reason: "agent_version", ...needed } satisfies ComputeStartProblem;
    }
    if (adapter.computeSignIn && !(yield* adapter.computeSignIn))
      return { reason: "agent_login" } satisfies ComputeStartProblem;
    const ceiling = settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access";
    if (isRuntimeModeAbove("auto", ceiling))
      return { reason: "access_mode" } satisfies ComputeStartProblem;
    return modeProblem({ runtimeMode, interactionMode });
  });

  const projectProblem = Effect.fn("SandboxThreadStart.projectProblem")(function* (
    projectId: ProjectId,
    /** The worktree it starts from, which can be on a branch that differs. */
    worktree?: string | null,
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
      .readFileString(path.join(worktree ?? cwd, ".gitmodules"))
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

  const threadProblem = Effect.fn("SandboxThreadStart.threadProblem")(function* (
    input: ComputeThreadStartInput,
  ) {
    return (yield* agentProblem(input)) ?? (yield* projectProblem(input.projectId));
  });

  /** Null where no thread can have a sandbox without someone being asked. */
  const threadStart = Effect.fn("SandboxThreadStart.threadStart")(function* (
    input: ComputeThreadStartInput & {
      readonly linkOrigin?: ThreadLaunchInput["linkOrigin"] | undefined;
    },
  ) {
    const { settings: saved, sources } = yield* settings.getSettings.pipe(
      Effect.map((all) => resolveProjectSettings(all, input.projectId)),
      Effect.mapError(() => failure("unavailable", "storage")),
    );
    const place = yield* compute.startPlace(
      { size: saved.sandboxSize, docker: saved.sandboxDocker },
      input.linkOrigin !== undefined,
    );
    if (!place) return null;
    const problem = (yield* threadProblem(input)) ?? place.problem;
    const { newThreadPlace } = saved;
    const start: ComputeThreadStart = {
      ...place,
      takesUncommitted: true,
      ...(newThreadPlace !== "server" && {
        default: newThreadPlace,
        setBy: sources.newThreadPlace === "project" ? "project" : "projects",
      }),
      ...(problem && { problem }),
    };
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
    const reason = compute.startAccessProblem({ runtimeMode, interactionMode, chosen });
    if (reason) return yield* new StartAccessError({ reason });
    return chosen;
  });

  /** Hands a prepared run to its agent, with the machine chosen for it. */
  const release = (
    { commandId, startedBy }: Pick<SandboxPreparation, "commandId" | "startedBy">,
    threadId: ThreadId,
    runId: RunId,
    /** Where it runs after all. */
    place?: "machine",
  ) =>
    startWithMachine(
      threads,
      compute,
      { threadId, runId, attempt: commandId, startedBy },
      threads
        .dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make(`${commandId}:release`),
          threadId,
          runId,
          ...(place && { place }),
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
    const link =
      initialMessage && linkOrigin && !workflowRun && place !== "machine"
        ? yield* compute
            .linkState(linkOrigin.sessionId)
            .pipe(Effect.orElseSucceed(() => "not_allowed" as const))
        : "allowed";
    const refusedLink = linkOrigin && link !== "allowed" && { linkOrigin, state: link };
    const rule = !initialMessage
      ? "message"
      : workflowRun
        ? "step"
        : refusedLink
          ? "link"
          : inFolder
            ? "folder"
            : null;
    const machine: SandboxPlace = {
      place: "machine",
      ...(rule && { rule }),
      ...(refusedLink && {
        linkRefusal: linkRefusal(
          refusedLink.linkOrigin,
          yield* compute.thisMachine,
          "new",
          refusedLink.state,
        ),
      }),
    };
    // Neither has the right to make a sandbox without someone being asked.
    if (!initialMessage || refusedLink || workflowRun) return machine;
    if (place) return { ...machine, place };
    // A thread that exists stays where it is.
    if (reuseExistingThread || inFolder) return machine;
    const start = yield* threadStart({
      ...input,
      ...(linkOrigin && { linkOrigin }),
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
    const { baseRef, startFromOrigin, uncommitted } = strategy;
    // Git would take it for the name of a branch, and the sandbox's branch would be called that.
    if (isCommitId(baseRef)) return source((yield* commitOf(baseRef)).commitSha, null);
    if (uncommitted) {
      // Changes of another branch than the one that was shown are not what was asked for.
      const branch = yield* git.currentBranch(cwd);
      if (baseRef !== "HEAD" && baseRef !== branch) return yield* cannotStart({ reason: "copy" });
      const { commitSha } = yield* commitOf("HEAD");
      return { ...source(commitSha, branch), uncommitted };
    }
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
      if ("snapshotDigest" in source) return source;
      const commit = "commit" in source ? source.commit : source.removedFrom;
      const kept = yield* git.hasCommit({ cwd: project.workspaceRoot, refName: commit });
      if (kept && "commit" in source) return source;
      return yield* new SandboxRunError({ reason: "removed", ...(kept && { commit }) });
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
    const { projectId, workspaceStrategy: strategy, commandId } = preparation;
    const { binding, ended, switching, onMachine, pickedAdapterId } = yield* compute
      .binding({ kind: "thread", threadId }, { threadId })
      .pipe(Effect.orElseSucceed((): Partial<ComputeBindingStatus> => ({})));
    const only = strategy.type === "existing_worktree" ? undefined : strategy.sandboxAdapterId;
    // It works here and never had a sandbox, so nothing but its folder has its files.
    const first = !binding && !onMachine && switching?.to === "sandbox";
    const withMark = (start: ComputeSandboxStart): ComputeSandboxStart =>
      binding ? { continues: true, ...start } : start;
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
    const handOver = (place?: "machine") =>
      release(preparation, threadId, runId, place).pipe(
        Effect.andThen(releaseWorkspace),
        Effect.uninterruptible,
      );
    /** What its agent chose by itself does not hold the work up. It goes on here and hears why. */
    const goOnHere = Effect.fnUntraced(function* <E>(error: E) {
      const problem = startFailureOf(error).start.problem ?? { reason: "other" };
      const asked =
        switching?.to === "sandbox" &&
        (yield* compute.startFailed(threadId, problem).pipe(Effect.orElseSucceed(() => false)));
      if (!asked) return yield* Effect.fail(error);
      yield* Effect.logWarning("A thread stays on the machine, as its sandbox did not start", {
        threadId,
        error,
      });
      yield* compute.dropSandbox(threadId).pipe(Effect.ignore({ log: true }));
      yield* handOver("machine");
      yield* setupTracker.finish(threadId, "done");
    });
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
      const input = { ...thread, projectId };
      // While its sandbox may still answer, nothing has to be free for another one.
      const mayAnswer = binding !== null && !ended;
      const start =
        (pickedAdapterId ?? only ?? mayAnswer)
          ? // What is wrong with a picked provider is said, with its name, where it would make one.
            { problem: yield* threadProblem(input) }
          : yield* threadStart(input);
      if (!start || start.problem) return yield* cannotStart(start?.problem ?? { reason: "other" });
      const snapshotDigest = yield* compute.parentFiles(threadId);
      const fromFolder = readSource(strategy, project.workspaceRoot).pipe(
        Effect.map((source) =>
          first && strategy.type === "existing_worktree"
            ? { ...source, uncommitted: "own" as const }
            : source,
        ),
        Effect.tapError((cause) => Effect.logWarning("Could not read the commit to copy", cause)),
        Effect.mapError(() => cannotStart({ reason: "copy" })),
      );
      const fromCommit = first && switching.base ? Effect.succeed(switching.base) : fromFolder;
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
        ...(only && { only }),
        source: snapshotDigest
          ? { snapshotDigest }
          : // One that worked in a sandbox goes on with what that one left.
            binding?.state === "bound"
            ? null
            : yield* fromRun ?? fromCommit,
        fresh: fromRun !== null || (strategy.type === "worktree" && strategy.newSandbox === true),
        ...(preparation.personWaits &&
          !preparation.startedBy && { personWaits: preparation.personWaits }),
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
      yield* handOver();
      yield* setupTracker.stageStatus(threadId, "agent", "done");
      yield* setupTracker.finish(threadId, "done");
    }).pipe(
      Effect.catch(goOnHere),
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
    agentProblem,
    projectProblem,
    readSource,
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
