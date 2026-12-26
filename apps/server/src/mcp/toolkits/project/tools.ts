import { McpAttachmentInput } from "../attachment/input.ts";
import {
  clampedPositiveInt,
  ComputeCommit,
  type ComputeStartPlace,
  GitRefName,
  NonNegativeInt,
  ModelSelection,
  PROJECT_TRACKED_FOLDERS_MAX,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2RunStatus,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  RuntimeMode,
  ProviderInteractionMode,
  Project,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpLaunchedBudget,
  OrchestratorMcpPlace,
  OrchestratorMcpQuotesInput,
  OrchestratorMcpStartedPlace,
  OrchestratorMcpUsageLeft,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  OrchestratorMcpThreadImportInput,
  OrchestratorMcpThreadImportResult,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as IdentityRoster from "../../../identity/IdentityRoster.ts";
import * as Overrides from "../../../identity/Overrides.ts";
import * as SignatureCheck from "../../../identity/SignatureCheck.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import { ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import { UserClock } from "../../../userClock/UserClock.ts";
import * as DelegateLaunches from "../../../orchestration-v2/DelegateLaunches.ts";
import { QuoteResolver } from "../../../identity/QuoteResolver.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { ComputeService } from "../../../compute/ComputeService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
const ProjectListTool = Tool.make("t3_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(Project),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("t3_project_read", {
  ...shared,
  description: "Read one project: workspace and saved scripts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("t3_project_create", {
  ...shared,
  description:
    "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project still exists). Clone first with `t3_project_clone` if needed.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [...shared.dependencies, ManagedProjectFolders.ManagedProjectFolders],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("t3_project_update", {
  ...shared,
  description: "Update one project's settings. Omitted fields are unchanged.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("t3_project_delete", {
  ...shared,
  description: "Delete one project. Nonempty needs `force: true`. Folder on disk stays.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
}).annotate(Tool.Destructive, true);
const ProjectCloneTool = Tool.make("t3_project_clone", {
  ...shared,
  description:
    "Clone a repository (`destinationPath` new or empty). Register after with `t3_project_create`, with the same `environmentId`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
// Agents see the three as one object, so `fromRun` belongs to each: a type without it would drop it.
const fromRun = Schema.optional(
  Schema.Struct({ threadId: ThreadId, runId: RunId }).annotate({
    description:
      "Try a sandbox run again (`list_compute_runs`): a new sandbox with the files and skills it started with, whatever `type` says. Files T3 Code doesn't save, such as .env and ignored ones, are missing. Takes no other field here. Omit `message` and `modelSelection` to use that run's. The conversation before it stays behind: if its message needs that, pass one that stands alone. What its message asks for, such as a merge or an email, is done again: then pass a changed one. Permissions, the user's instructions and tool versions are today's.",
  }),
);
const ThreadLaunchWorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(GitRefName),
    fromRun,
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    /** Required without `fromRun`; the handler checks it. */
    worktreePath: Schema.optional(TrimmedNonEmptyString),
    branch: Schema.optional(GitRefName),
    fromRun,
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: Schema.optional(GitRefName),
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
    repositories: Schema.optional(
      Schema.Array(Schema.Struct({ path: TrimmedNonEmptyString }))
        .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
        .annotate({
          description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
        }),
    ),
    fromRun,
  }),
]);

const isCommitId = Schema.is(ComputeCommit);

/** What a launched thread's files are, in words an agent can pass on. */
export const launchStartedFrom = (
  strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  place: ComputeStartPlace | undefined,
): string => {
  switch (strategy.type) {
    case "worktree":
      return `${strategy.baseRef}${strategy.startFromOrigin && !isCommitId(strategy.baseRef) ? ", as on its remote if it is there" : ""}, without uncommitted changes`;
    case "existing_worktree":
      return place === "sandbox"
        ? `the commit checked out in ${strategy.worktreePath}, without uncommitted changes`
        : `the existing worktree ${strategy.worktreePath}`;
    case "root":
      if (strategy.fromRun)
        return `the files and skills that run ${strategy.fromRun.runId} of thread ${strategy.fromRun.threadId} started with`;
      return place === "sandbox"
        ? `the project's ${strategy.branch ? `commit on the branch ${strategy.branch}` : "current commit"}, without uncommitted changes`
        : "the project's own folder";
  }
};
const ThreadLaunchTool = Tool.make("t3_thread_launch", {
  ...shared,
  description:
    "Top-level thread. Task in `message`. Inherits project, model, modes (cannot exceed yours). Outside a thread: `projectId` or `scratch`. Reuse `clientRequestId` to retry or check via `t3_thread_list`. Follow: `t3_thread_read`/`t3_thread_wait`. Cite `link`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    reviewPullRequest: Schema.optional(
      Schema.String.annotate({
        description: "Dedicated review thread's PR URL; it settles on merge.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    runtimeMode: Schema.optional(RuntimeMode.annotate({ description: "As in `delegate_task`." })),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "worktree: from baseRef. Honor a requested base; else independent work: remote/branch (e.g. origin/main), startFromOrigin true; no remote: local default. Stacked/unpublished: local base, startFromOrigin false. existing_worktree: bind worktreePath. root: project checkout, not yours; omit for its current commit. In a sandbox worktree only names the commit, branch unused; root and existing_worktree are machine folders. Uncommitted edits not copied.",
      }),
    ),
    place: OrchestratorMcpPlace,
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    quotes: OrchestratorMcpQuotesInput,
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `t3_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    ...OrchestratorMcpLaunchedBudget,
    notifyOnCompletion: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Wake you once when its first run ends, only to act on its result. Best effort.",
      }),
    ),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(
      Schema.Struct({
        ...OrchestrationV2DelegatedFrom.fields,
        waitForLimit: Schema.optional(Schema.Boolean),
      }),
    ),
    /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
    ...OrchestratorMcpStartedPlace,
    usageLeft: OrchestratorMcpUsageLeft,
    /** Older linked environments omit it, as does a retry whose first launch no longer tells. */
    startedFrom: Schema.optional(Schema.String).annotate({
      description: "What its files really are. Tell the user this, not what you asked for.",
    }),
    attachmentsLeft: Schema.optional(NonNegativeInt).annotate({
      description: "Files of the run's message that did not come along.",
    }),
    next: Schema.optional(Schema.String),
  }),
  dependencies: [
    ...shared.dependencies,
    ComputeService,
    ThreadLaunchService.ThreadLaunchService,
    QuoteResolver,
    DelegateLaunches.DelegateLaunches,
    ThreadBudgets,
    UserClock,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
    EventSink.EventSinkV2,
    IdentityRoster.IdentityRoster,
    Overrides.Overrides,
    ServerEnvironment.ServerEnvironmentIdentity,
    SignatureCheck.SignatureCheck,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadImportTool = Tool.make("t3_thread_import", {
  ...shared,
  description:
    "Create a thread here that continues a conversation handed off from another T3 Code environment. `messages` become its history; `continuationPrompt` starts its first run. A retry with the same `source` returns the same thread.",
  parameters: OrchestratorMcpThreadImportInput,
  success: OrchestratorMcpThreadImportResult,
  dependencies: [
    ...shared.dependencies,
    ThreadImportService.ThreadImportService,
    ProviderRegistry.ProviderRegistry,
    HandoffImport.HandoffImport,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  // A linked environment's handoff calls this; nothing else is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ThreadImportTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);
