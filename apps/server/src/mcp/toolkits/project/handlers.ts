import { markOfStart, wordOnSpareKey } from "../../../gatewayBudget/spareStart.ts";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  linkOriginIsFenced,
  MessageId,
  type ComputeRunInput,
  type ComputeStartPlace,
  type ModelSelection,
  type OrchestrationMessageContext,
  type QuoteContextRecord,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  ProjectId,
  type TaskFolderError,
  type Project as ProjectRecord,
  type RunId,
  type ServerProvider,
  orchestratorMcpHeldTaskNext,
} from "@t3tools/contracts";
import type { Tool } from "effect/ai";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import { runOutcome } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import { resolveTarget } from "../../../pullRequest/pullRequestTarget.ts";
import * as DelegateLaunches from "../../../orchestration-v2/DelegateLaunches.ts";
import { GatewayKeys } from "../../../gatewayBudget/GatewayKeys.ts";
import { providersOnKey } from "../../../provider/outagesOnKey.ts";
import { refuseStartOnOutage } from "../../StartRefusal.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { projectFileThreadEnvMode } from "../../../project/threadEnvMode.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { childrenModelSelection } from "../../../provider/childrenInstance.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import { ComputeService } from "../../../compute/ComputeService.ts";
import type { SandboxRunError } from "../../../orchestration-v2/SandboxThreadStart.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { type AgentThreadPlace, agentThreadStart } from "../../ThreadPlace.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { LINK_CLIENT_NAME_PREFIX } from "../../../peer/PeerLinks.ts";
import * as QuoteResolver from "../../../identity/QuoteResolver.ts";
import * as SpawnGroup from "../../spawnGroup.ts";
import * as UsageLeft from "../../../usage/UsageLeft.ts";
import {
  launchCommandId,
  loadCaller,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { ThreadToolkit } from "../thread/tools.ts";
import { launchStartedFrom, ProjectToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => null));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if (requested !== null && (yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
      autoPull: resolved.settings.defaultAutoPull,
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * For `notifyOnCompletion`: queues one message to the caller once the launch's first run and the
 * work it delegated end. Best effort and detached from the tool call: a restart, a lost link or
 * any error drops it. Stable ids make a launch retry's second notice a replay.
 */
const notifyWhenLaunchEnds = Effect.fn("mcp.notifyWhenLaunchEnds")(
  function* (
    launched: {
      readonly callerId: ThreadId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly link: string | undefined;
    },
    environmentId?: EnvironmentId,
  ) {
    const { scope, threads } = yield* loadCaller();
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    const wait = { threadId: launched.threadId, runId: launched.runId };
    const status =
      environmentId === undefined
        ? yield* threads
            .waitForThread({
              ...wait,
              projectId: launched.projectId,
              timeoutMs: NOTICE_WAIT_MS,
              untilDelegatedWorkSettled: true,
            })
            .pipe(
              Effect.map((result) => {
                const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
                return run == null ? undefined : runOutcome(run);
              }),
            )
        : Option.isNone(forwarding)
          ? undefined
          : yield* forwarding.value
              .waitForThread(scope, environmentId, {
                ...wait,
                timeoutMs: 45_000,
                untilDelegatedWorkSettled: true,
              })
              .pipe(
                Effect.repeat({
                  while: (result) => result.timedOut,
                  schedule: Schedule.spaced("1 second"),
                }),
                Effect.timeoutOption(NOTICE_WAIT_MS),
                Effect.map(
                  Option.match({
                    onNone: () => undefined,
                    onSome: (result) => result.resultRun?.status ?? result.status,
                  }),
                ),
              );
    // An archived or deleted caller is not woken; loadCaller refuses a deleted one.
    const { caller } = yield* loadCaller();
    if (status === undefined || caller === undefined || caller.archivedAt !== null) return;
    const key = `${environmentId ?? "here"}:${launched.threadId}:${launched.runId}`;
    const where = environmentId === undefined ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: launched.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${launched.link ?? launched.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${launched.threadId}${where}.`,
      notification: {
        source: { kind: "system" },
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  },
  (effect) => effect.pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
);

const runCheckHint = ({ reason, commit }: SandboxRunError) => {
  if (reason === "project") return " Pass the projectId of that run's thread.";
  return commit
    ? ` To start from it, pass that run's message and modelSelection, which read_compute_run gives, place "sandbox" and, instead of fromRun, workspaceStrategy {type: "worktree", baseRef: "${commit}"}, and tell the user that the run's uncommitted changes are missing.`
    : "";
};

/** What an earlier run was asked, for a thread that may read it. */
const runRequest = Effect.fn("mcp.runRequest")(function* (
  threadId: ThreadId | undefined,
  run: ComputeRunInput,
) {
  if (threadId === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "thread_credential_required",
      message: "Only a thread of this environment can start from a run.",
    });
  const compute = yield* ComputeService;
  return yield* compute.runRequest({ kind: "thread", threadId }, run).pipe(
    Effect.mapError(({ code }) =>
      code === "denied"
        ? new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This thread may not read that run. list_compute_runs shows those it may. No thread was created.",
          })
        : code === "not_found"
          ? new OrchestratorMcpFailure({
              code: "run_not_found",
              message: "That is not a run in a sandbox, or it is gone. No thread was created.",
            })
          : unavailable(),
    ),
  );
});

type LaunchParameters = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;

/** `fromRun` means the same beside any `type`. What would name other files beside it is refused. */
const runStrategy = Effect.fn("mcp.runStrategy")(function* (
  asked: LaunchParameters["workspaceStrategy"],
) {
  if (!asked?.fromRun) return undefined;
  const { type: _type, fromRun, ...others } = asked;
  const named = Object.entries(others).flatMap(([field, value]) =>
    value === undefined || value === false ? [] : [field],
  );
  if (named.length > 0)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `fromRun starts from the files of that run, so it can't be combined with ${named.join(", ")}. Pass one or the other. No thread was created.`,
    });
  return { type: "root" as const, fromRun };
});

/** What a new thread's files are, or nothing when only its preparation will tell. */
const newThreadFiles = Effect.fn("mcp.newThreadFiles")(function* (
  projectId: ProjectId,
  strategy: Parameters<typeof launchStartedFrom>[0],
  place: ComputeStartPlace | undefined,
) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  if (strategy.type !== "existing_worktree" && (yield* folders.isScratchProject(projectId)))
    return "a new Scratch folder of its own";
  // Each repository in a plain folder starts from a branch of its own.
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  if (strategy.type === "worktree" && (yield* launches.isNonGitProject(projectId)))
    return undefined;
  return launchStartedFrom(strategy, place);
});

/** A replay may ask for other files than the first launch did. Its messages know the run. */
const replayedFiles = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  asked: ComputeRunInput | undefined,
) => {
  for (const item of items)
    if (item.type === "user_message" && item.fromRun)
      return launchStartedFrom({ type: "root", fromRun: item.fromRun }, "sandbox");
  return asked
    ? `not the files of run ${asked.runId}: this clientRequestId was used before, and its thread doesn't have them`
    : undefined;
};

const launchesThread = McpToolAccess.startsThreads(
  (input: LaunchParameters) => input,
  (asked, { runtimeMode, interactionMode, linkOrigin }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const context = yield* readCaller();
      const { caller } = context;
      // A retry with the same key replays the first launch: the ids derive
      // from the caller and the key, and the launch service replays a
      // command it already accepted.
      const commandId =
        asked.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* launchCommandId(scope.requestNamespace, asked.clientRequestId);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      // A retry of an accepted launch replays it: it keeps the model it started
      // with and skips the checks only a new launch needs, which the project
      // may no longer pass, such as a base branch deleted since.
      const launched =
        asked.clientRequestId === undefined
          ? null
          : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      const launchedModel =
        launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
      const replaying = launchedModel !== undefined;
      const askedRun = yield* runStrategy(asked.workspaceStrategy);
      const fromRun = askedRun?.fromRun;
      const earlier =
        fromRun === undefined
          ? undefined
          : yield* runRequest(caller?.id, fromRun).pipe(
              Effect.catch((error) => (replaying ? Effect.undefined : Effect.fail(error))),
            );
      const repeats = earlier !== undefined && !asked.message?.trim();
      // What its references point at stays with the first thread, as its attachments do.
      const task = repeats
        ? replaceComposerContextReferences(earlier.text, () => "").trim()
        : asked.message;
      if (fromRun !== undefined && !replaying && !task?.trim())
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "That run's message was only files or references, which do not come along. Pass `message`. No thread was created.",
        });
      const input = {
        ...asked,
        ...(askedRun && { workspaceStrategy: askedRun }),
        ...(earlier && {
          message: task,
          modelSelection: asked.modelSelection ?? earlier.modelSelection,
        }),
      };
      if (input.reviewPullRequest !== undefined && !scope.capabilities.has("pull-requests")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "A review thread requires pull request access.",
        });
      }
      const reviewPullRequest =
        input.reviewPullRequest === undefined
          ? undefined
          : yield* resolveTarget({ url: input.reviewPullRequest }, undefined).pipe(
              Effect.tapError((cause) =>
                Effect.logDebug("Invalid review pull request URL", { cause }),
              ),
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Pass a recognized pull request URL in reviewPullRequest.",
                  }),
              ),
            );
      const attachments = input.attachments ?? [];
      if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Title generation requires a message or attachments. No thread was created.",
        });
      const schemaProblem =
        input.outputSchema === undefined
          ? null
          : outputRequestProblem(input.outputSchema, {
              text: input.message ?? "",
              attachments: input.attachments,
            });
      if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
        });
      if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A new thread accepts only pending attachment uploads.",
        });
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        });
      const projectId =
        input.scratch === true
          ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
              Effect.flatMap((folders) => folders.ensureScratchProject),
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            )).projectId
          : yield* resolveProjectId(context, input.projectId);
      if (launched !== null && replaying && launched.projectId !== projectId)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A launch retry must use the original project.",
        });
      const project =
        replaying && input.workspaceStrategy?.type !== "existing_worktree"
          ? undefined
          : yield* Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.getById(projectId)),
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "The project was not found.",
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
      let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
      if (input.workspaceStrategy?.type === "existing_worktree") {
        const { worktreePath } = input.workspaceStrategy;
        if (worktreePath === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "existing_worktree needs worktreePath. No thread was created.",
          });
        workspaceStrategy = {
          ...input.workspaceStrategy,
          worktreePath:
            project === undefined
              ? worktreePath
              : yield* projectWorktreePath(project.workspaceRoot, worktreePath),
        };
      } else if (input.workspaceStrategy?.type === "worktree") {
        if (input.workspaceStrategy.baseRef !== undefined) {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef: input.workspaceStrategy.baseRef,
          };
        } else if (replaying) {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef: GitRefName.make("HEAD"),
          };
        } else if (project !== undefined) {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const remoteDefault = yield* git.resolvePrimaryRemoteName(project.workspaceRoot).pipe(
            Effect.flatMap((remoteName) =>
              git
                .resolveDefaultBranchName(project.workspaceRoot, remoteName)
                .pipe(
                  Effect.map((branch) =>
                    branch === null ? null : GitRefName.make(`${remoteName}/${branch}`),
                  ),
                ),
            ),
            Effect.orElseSucceed(() => null),
          );
          let baseRef: typeof GitRefName.Type;
          if (remoteDefault !== null) {
            baseRef = remoteDefault;
          } else {
            const fallback = yield* defaultWorktreeStrategy(project.workspaceRoot);
            baseRef = fallback?.type === "worktree" ? fallback.baseRef : GitRefName.make("HEAD");
          }
          workspaceStrategy = {
            ...input.workspaceStrategy,
            baseRef,
          };
        }
      } else {
        workspaceStrategy = input.workspaceStrategy;
      }
      const settings = replaying
        ? undefined
        : yield* ServerSettings.ServerSettingsService.pipe(
            Effect.flatMap((service) => service.getSettings),
            Effect.mapError(unavailable),
          );
      const onChildrenInstance = Effect.fn("mcp.launchOnChildrenInstance")(function* (
        selection: ModelSelection,
      ) {
        if (settings === undefined) return selection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        return yield* childrenModelSelection({
          settings,
          providers: yield* registry.getProviders,
          projectId,
          selection,
        }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "provider_unavailable", message: error.message }),
          ),
        );
      });
      // The thread runs in this folder, whose own provider config can add models.
      const cwd =
        workspaceStrategy?.type === "existing_worktree"
          ? workspaceStrategy.worktreePath
          : project?.workspaceRoot;
      let validatedModelSelection = input.modelSelection;
      if (!replaying && input.modelSelection !== undefined) {
        const askedInstanceId = input.modelSelection.instanceId;
        const requestedSelection = yield* onChildrenInstance(input.modelSelection);
        const { instanceId, model } = requestedSelection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
          providers: ReadonlyArray<ServerProvider>,
        ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
          const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
            (candidate) => candidate.instanceId === instanceId,
          );
          // Checked with the same provider snapshot that validates the options below.
          yield* refuseAgentModePick({
            callerRuntimeMode: context.limits.runtimeMode,
            picked: requestedSelection.options,
            descriptors: providerOptionDescriptors(provider),
            held:
              caller?.modelSelection.instanceId === askedInstanceId ||
              caller?.modelSelection.instanceId === instanceId
                ? caller.modelSelection.options
                : undefined,
          });
          if (provider === undefined) return requestedSelection;
          const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
            provider,
            model,
            requestedSelection.options,
          );
          if (optionCatalogModel === undefined) {
            yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
          }
          const options = yield* OrchestrationMcp.validateModelOptions(
            provider,
            model,
            requestedSelection.options,
            optionCatalogModel,
          );
          return options === undefined || options === requestedSelection.options
            ? requestedSelection
            : { ...requestedSelection, options };
        });
        const checked = validateSelection(yield* registry.getProviders);
        validatedModelSelection = yield* cwd === undefined
          ? checked
          : checked.pipe(
              Effect.catchIf(
                (error) => error.code === "model_unavailable",
                () =>
                  Project.ProjectService.pipe(
                    Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                    Effect.flatMap((scanCwd) =>
                      registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                    ),
                    Effect.flatMap(validateSelection),
                  ),
              ),
            );
      }
      const projectSettings =
        settings === undefined || project === undefined
          ? undefined
          : resolveProjectSettings(settings, projectId, project).settings;
      // An outside caller that names no workspace follows the new-threads-in-a-worktree
      // default, as the composer does.
      const requestedStrategy =
        workspaceStrategy === undefined &&
        caller === undefined &&
        project !== undefined &&
        projectSettings !== undefined &&
        (projectSettings.defaultThreadEnvMode ??
          (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
          ? yield* defaultWorktreeStrategy(project.workspaceRoot)
          : workspaceStrategy;
      // An omitted startFromOrigin follows the new-worktree setting, as the composer and
      // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
      const strategy =
        projectSettings !== undefined &&
        requestedStrategy?.type === "worktree" &&
        requestedStrategy.startFromOrigin === undefined
          ? {
              ...requestedStrategy,
              startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
            }
          : requestedStrategy;
      // A caller outside a thread has nothing to inherit, so it starts with the
      // project's effective defaults, as the composer does. Its mode stays
      // within the ceiling it was approved with.
      const projectDefaults = caller === undefined ? projectSettings : undefined;
      const inheritedSelection =
        caller?.modelSelection ??
        (projectDefaults
          ? resolveNewThreadModelSelection({
              defaultSelection: projectDefaults.defaultModelSelection,
              fallbackSelection: projectDefaults.fallbackModelSelection,
              providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              settings: projectDefaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection
          : null) ??
        undefined;
      const modelSelection =
        launchedModel ??
        validatedModelSelection ??
        (inheritedSelection && (yield* onChildrenInstance(inheritedSelection)));
      if (modelSelection === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
        });
      let startedRuntimeMode =
        projectDefaults !== undefined && input.runtimeMode === undefined
          ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
              Effect.orElseSucceed(() => runtimeMode),
            )
          : runtimeMode;
      const provider = replaying
        ? undefined
        : (yield* (yield* ProviderRegistry.ProviderRegistry).getProviders).find(
            (candidate) => candidate.instanceId === modelSelection.instanceId,
          );
      if (!replaying)
        startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
          modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
      const peerAttested =
        scope.client?.linked === true && scope.thread === undefined
          ? scope.client.peerAttestedQuotes
          : undefined;
      const hasRequestedQuotes = input.quotes !== undefined && input.quotes.length > 0;
      const hasPeerAttested = peerAttested !== undefined && peerAttested.length > 0;
      let resolvedMessageText = input.message ?? "";
      let resolvedMessageContext: OrchestrationMessageContext | undefined;
      if (resolvedMessageText.trim().length > 0 || hasRequestedQuotes || hasPeerAttested) {
        const quoteResolverOpt = yield* Effect.serviceOption(QuoteResolver.QuoteResolver);
        if (Option.isNone(quoteResolverOpt)) {
          if (hasRequestedQuotes) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Signed quotes are not available on this server.",
            });
          }
        } else {
          const quoteCaller = QuoteResolver.quoteCallerFromScope(scope);
          const records: QuoteContextRecord[] = [];
          if (hasRequestedQuotes) {
            records.push(
              ...(yield* quoteResolverOpt.value.fromRequests(quoteCaller, input.quotes!)),
            );
          }
          if (resolvedMessageText.length > 0) {
            const scanned = yield* quoteResolverOpt.value
              .fromText(resolvedMessageText, quoteCaller)
              .pipe(
                Effect.orElseSucceed(() => ({
                  text: resolvedMessageText,
                  records: [] as ReadonlyArray<QuoteContextRecord>,
                })),
              );
            records.push(...scanned.records);
          }
          if (hasPeerAttested && scope.client !== undefined) {
            const peerEnvId =
              scope.client.peerEnvironmentId ??
              scope.client.senderThread?.environmentId ??
              EnvironmentId.make(
                scope.client.label.replace(LINK_CLIENT_NAME_PREFIX, "").trim() ||
                  scope.client.sessionId,
              );
            const attested = yield* quoteResolverOpt.value
              .fromPeerAttested(peerEnvId, peerAttested!)
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<QuoteContextRecord>));
            records.push(...attested);
          }
          if (records.length > 0) {
            const attached = QuoteResolver.appendQuoteReferences(resolvedMessageText, records);
            resolvedMessageText = attached.text;
            resolvedMessageContext = attached.context;
          }
        }
      }
      // A blank message is no message: clients that fill every optional field send "".
      const initialMessage =
        !resolvedMessageText.trim() &&
        attachments.length === 0 &&
        resolvedMessageContext === undefined
          ? undefined
          : {
              messageId,
              ...(caller === undefined ? {} : { senderThreadId: caller.id }),
              // A linked environment's agent has no thread here; the link names it.
              ...(caller === undefined && scope.client?.senderThread !== undefined
                ? { linkedSender: scope.client.senderThread }
                : {}),
              text: resolvedMessageText,
              ...(resolvedMessageContext === undefined ? {} : { context: resolvedMessageContext }),
              attachments,
              ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
            };
      const delegatedFrom =
        input.delegatedFrom && Struct.omit(input.delegatedFrom, ["waitForLimit"]);
      const isRemoteDelegate = linkOrigin !== undefined && delegatedFrom !== undefined;
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const gatewayKeys = yield* GatewayKeys;
      const wantedKey = yield* gatewayKeys.nameForStart(
        caller
          ? { threadId: caller.id }
          : { spendsSpareTokens: scope.client?.spendsSpareTokens === true },
      );
      const heldBy =
        replaying ||
        initialMessage === undefined ||
        (linkOrigin !== undefined && input.workflowRun !== undefined)
          ? undefined
          : yield* refuseStartOnOutage(
              {
                launches: yield* DelegateLaunches.DelegateLaunches,
                threads: context.threads,
                getProviders: Effect.flatMap(registry.getProviders, (providers) =>
                  providersOnKey(registry, gatewayKeys, providers, wantedKey, cwd),
                ),
              },
              {
                projectId,
                modelSelection,
                gatewayKey: (yield* gatewayKeys.choiceOf(modelSelection.instanceId, wantedKey, cwd))
                  .name,
                limitWait: !isRemoteDelegate
                  ? "never"
                  : input.delegatedFrom?.waitForLimit
                    ? "any"
                    : "short",
              },
            );
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      // A link's word for it, like `delegatedFrom`: nothing else may name a run.
      const workflowRun =
        linkOrigin === undefined || input.workflowRun === undefined
          ? {}
          : { workflowRun: input.workflowRun };
      const start =
        settings === undefined
          ? {
              runtimeMode: startedRuntimeMode,
              modelSelection,
              started: { place: "machine" } satisfies AgentThreadPlace,
            }
          : yield* agentThreadStart(
              scope,
              launches,
              {
                projectId,
                modelSelection,
                runtimeMode: startedRuntimeMode,
                interactionMode,
                workspaceStrategy: strategy ?? { type: "root" },
                // The project's folder, when named, is a folder of this machine.
                place:
                  input.place ??
                  (fromRun
                    ? "sandbox"
                    : input.workspaceStrategy?.type === "root"
                      ? "machine"
                      : undefined),
                initialMessage,
                ...(linkOrigin === undefined ? {} : { linkOrigin }),
                ...workflowRun,
              },
              { settings, provider },
            );
      const started: AgentThreadPlace = start.started;
      if (!replaying && fromRun !== undefined)
        yield* launches
          .checkRun({
            projectId,
            workspaceStrategy: { type: "root", fromRun },
            place: started.place,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created.${runCheckHint(error)}`,
                }),
            ),
          );
      // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
      // A sandbox makes no branch here that could be taken already.
      if (!replaying && strategy?.type === "worktree")
        yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy:
              started.place === "sandbox" ? { ...strategy, branch: undefined } : strategy,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
                }),
            ),
          );
      const usageLeft =
        initialMessage &&
        (yield* (yield* UsageLeft.UsageLeft).ofModel(provider, start.modelSelection));
      const result = yield* ThreadMessageIntake.launchThread({
        commandId,
        threadId,
        projectId,
        ...(reviewPullRequest === undefined ? {} : { reviewPullRequest }),
        title: firstLineTitle(input.title) ?? input.title,
        ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
        ...(input.generateTitle === true ? {} : { titleRenamed: true }),
        modelSelection: start.modelSelection,
        runtimeMode: start.runtimeMode,
        interactionMode,
        // A worker gets its caller's tools as they are now; later changes stay with the caller.
        ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
        workspaceStrategy: strategy ?? { type: "root" },
        place: started.place,
        ...(initialMessage === undefined ? {} : { initialMessage }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(linkOrigin === undefined ? {} : { linkOrigin }),
        // Kept only alongside linkOrigin: thread.create drops it otherwise.
        ...(delegatedFrom === undefined ? {} : { delegatedFrom }),
        ...workflowRun,
        ...(yield* markOfStart({
          callerId: caller?.id,
          spendsSpareTokensThere: scope.client?.spendsSpareTokens,
        })),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "AttachmentClaimError") {
            return new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            });
          }
          if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            });
          }
          // The administrator's ceiling refuses the mode; say so rather than "unavailable".
          if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.cause.message,
            });
          }
          return unavailable();
        }),
      );
      const thread = result.projection.thread;
      const run = result.projection.runs.find((run) => run.userMessageId === messageId);
      // A retry leaves the thread's group to the user. One that raced the first call only
      // shows as resumed.
      if (caller !== undefined && !replaying && !result.resumed)
        yield* SpawnGroup.groupSpawnedThread(scope, context.threads, caller.id, (group) =>
          SpawnGroup.joinSpawnGroup(context.threads, thread.id, group),
        );
      const link = McpInvocationContext.threadLinkFor(scope, thread.id, thread.title);
      if (input.notifyOnCompletion === true && caller !== undefined && run !== undefined)
        yield* notifyWhenLaunchEnds({
          callerId: caller.id,
          threadId: thread.id,
          projectId: thread.projectId,
          runId: run.id,
          link,
        });
      const place = (replaying ? run?.place : undefined) ?? started.place;
      const startedFrom =
        !replaying && !result.resumed
          ? yield* newThreadFiles(projectId, strategy ?? { type: "root" }, place)
          : replayedFiles(result.projection.turnItems, fromRun);
      const next = [
        heldBy && orchestratorMcpHeldTaskNext(heldBy.resetsAt),
        yield* wordOnSpareKey(thread, place),
      ].filter((word) => word !== undefined);
      return {
        threadId: thread.id,
        link,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
        ...started,
        place,
        ...(startedFrom && { startedFrom }),
        ...(usageLeft && { usageLeft }),
        ...(repeats && earlier.attachments > 0 && { attachmentsLeft: earlier.attachments }),
        ...(next.length > 0 && { next: next.join(" ") }),
      };
    }),
  // The launched thread carries the caller's link, if it has one.
  "stamped",
  // An older one would ignore the run and start from today's commit.
  ({ workspaceStrategy }) =>
    workspaceStrategy?.fromRun
      ? "A thread can start from a run only in the environment that has the run. Omit environmentId. No thread was created."
      : undefined,
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: McpToolAccess.afterForwarding(
    launchesThread,
    (input, environmentId, launched) =>
      Effect.gen(function* () {
        const { scope, threads, caller } = yield* loadCaller();
        const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
        if (input.notifyOnCompletion === true && caller !== undefined && launched.runId !== null)
          yield* notifyWhenLaunchEnds(
            {
              callerId: caller.id,
              threadId: launched.threadId,
              projectId: launched.projectId,
              runId: launched.runId,
              link: launched.link,
            },
            environmentId,
          );
        // A task or a workflow step there belongs to its run here, not to a group.
        if (
          caller === undefined ||
          Option.isNone(forwarding) ||
          input.delegatedFrom !== undefined ||
          input.workflowRun !== undefined
        )
          return launched;
        // The machine there refuses while its Thread groups is off, and an older one has no such tool.
        yield* SpawnGroup.groupSpawnedThread(
          scope,
          threads,
          caller.id,
          (group) =>
            forwarding.value.call(scope, ThreadToolkit.tools.t3_thread_group, environmentId, {
              threadId: launched.threadId,
              action: "group",
              group,
            }),
          `${environmentId}:${launched.threadId}`,
        );
        return launched;
      }).pipe(Effect.orElseSucceed(() => launched)),
  ),
  t3_thread_import: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        // The receiving half of a move, which only arrives over a link.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment moving a thread here can import one.",
          });
        if (input.messages.some((message) => Option.isNone(DateTime.make(message.createdAt))))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Every message needs a createdAt that is a date.",
          });
        const handoffs = yield* HandoffImport.HandoffImport;
        const uploadOwner = McpInvocationContext.pendingUploadOwner(scope);
        const { projectId, workspace: scratch } = yield* handoffs.destination(input, uploadOwner);
        const projects = yield* access;
        const project = yield* projects
          .getById(projectId)
          .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
        if (project === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        if (input.subagentBranches?.length && input.bundle === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Subagent branches require a Git bundle.",
          });
        if (input.worktreePath !== undefined && input.bundle !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A bundle lands in a new worktree; omit worktreePath.",
          });
        const worktreePath =
          input.worktreePath === undefined
            ? undefined
            : yield* projectWorktreePath(project.workspaceRoot, input.worktreePath);
        const cwd = worktreePath ?? project.workspaceRoot;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const { instanceId, options } = input.modelSelection;
        let providers = yield* registry.getProviders;
        const workspaceSnapshot = providers
          .find((candidate) => candidate.instanceId === instanceId)
          ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        if (runtimeMode !== "full-access" && options?.length && workspaceSnapshot === undefined) {
          const scanCwd = yield* projects.workspaceScanDirectory(cwd);
          providers = yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd });
        }
        const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: input.modelSelection.options,
          descriptors: providerOptionDescriptors(provider),
          held: undefined,
        });
        // A mode this provider does not offer steps down, so the thread shows what it runs in.
        const offeredMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
          modelSelection: input.modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
        const imports = yield* ThreadImportService.ThreadImportService;
        const bundle = input.bundle;
        const workspace =
          bundle === undefined
            ? scratch
            : () =>
                handoffs.applyBundle({
                  projectId,
                  repoRoot: project.workspaceRoot,
                  handoffId: input.source.handoffId,
                  fenced: linkOrigin !== undefined && linkOriginIsFenced(linkOrigin),
                  bundle,
                  subagentBranches: input.subagentBranches,
                  uploadOwner,
                });
        // A moved thread keeps its group only where Thread groups is on.
        const { group, ...moved } = input;
        return yield* imports
          .importThread({
            ...moved,
            projectId,
            ...(scope.threadGroups === true && group !== undefined ? { group } : {}),
            ...(worktreePath === undefined ? {} : { worktreePath }),
            runtimeMode: offeredMode,
            interactionMode,
            linkOrigin,
            ...(workspace === undefined ? {} : { workspace }),
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : new OrchestratorMcpFailure({
                    code:
                      error._tag === "ThreadImportProjectMismatchError" ||
                      error._tag === "ThreadImportOtherLinkError"
                        ? "invalid_request"
                        : "orchestration_error",
                    message: error.message,
                  }),
            ),
          );
      }),
    // A moved thread carries the link that moved it, like a launch.
    "stamped",
  ),
  t3_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      // Identities are resolved: linked environments find this side's project by repository.
      const page = yield* projects
        .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(unavailable));
      return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
    }),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t3_project_create: McpToolAccess.writesEnvironment(
    ({ workspaceRoot, ...input }) =>
      Effect.gen(function* () {
        const projects = yield* Project.ProjectService;
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            (input.scripts?.length ?? 0) > 0 ||
            (input.trackedFolders?.length ?? 0) > 0 ||
            input.createWorkspaceRootIfMissing !== undefined ||
            (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders
            .createNamedProject({
              name: input.title,
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          const project = yield* projects
            .getById(created.projectId)
            .pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
              ),
            );
          return {
            ...(yield* withSavedProjectSettingsAfterCreate)(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          };
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
          });
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t3_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t3_project_clone: McpToolAccess.writesEnvironment(
    (input) =>
      Effect.gen(function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
      }),
    // An existing destination is never adopted.
    { linkedCallers: "allowed" },
  ),
});
