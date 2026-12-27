import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ThreadPriority } from "./threadTags.ts";
import { AuthMcpClientAccess } from "./auth.ts";
import {
  ClientSurface,
  ContextTransferId,
  EnvironmentId,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  GitRefName,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ComputeStartPlace } from "./compute.ts";
import {
  ScheduledTask,
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
import { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "./providerPolicy.ts";
import { PinTagSlug } from "./pinTags.ts";
import { PullRequestState } from "./pullRequest.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
} from "./threadPullRequest.ts";
import { secretRequestPageUrl } from "./secretRequest.ts";
import { ThreadBudget, ThreadManagedFrom } from "./threadBudget.ts";
import { hasOnlyPairedSurrogates } from "./threadMetadataMcp.ts";
import { ThreadBudgetDueAbove } from "./threadBudget.ts";
import { LastThreadTitleRegeneration, ThreadTitleRegeneration } from "./threadTitle.ts";
import {
  ThreadGatewayKey,
  ThreadGroup,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2FileOperation,
  OrchestrationV2RunStatus,
  OrchestrationV2TurnItemStatus,
  isProviderNativeSubagentThread,
} from "./orchestrationV2.ts";
import {
  ProviderOptionSelection,
  ProviderOptionSelections,
  ProviderOptionSelectionValue,
} from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  MessageStanding,
  MessageRef,
  Quoted,
  QuotedRemovedKey,
  QuotedSigner,
  SignatureVerdict,
  Quote,
  QuoteRequest,
  SignedMessageSubmission,
  SignedOnlyRejection,
  Signer,
} from "./signedMessage.ts";

export const OrchestratorMcpQuotesInput = Schema.optional(
  Schema.Array(QuoteRequest).check(Schema.isMaxLength(20)),
);

export const OrchestratorMcpPlace = Schema.optional(
  ComputeStartPlace.annotate({
    description:
      "Where it runs: a 'sandbox', or this 'machine' from the start. A sandbox has none of this machine's Docker, services, logins or other folders: name 'machine' for work that needs them, or when the user names this machine. Otherwise omit it for the user's default.",
  }),
);
/** Older linked environments omit it. */
export const OrchestratorMcpStartedPlace = {
  place: Schema.optional(ComputeStartPlace),
  placeReason: Schema.optional(Schema.String).annotate({
    description: "Why it runs on the machine though sandboxes are the default.",
  }),
  runtimeModeReason: Schema.optional(Schema.String).annotate({
    description: "What the user's limit for agents' tasks took from it.",
  }),
};

export const OrchestratorMcpUsageLeft = Schema.optional(Schema.String).annotate({
  description: "What the logins behind its model have left.",
});

export const ORCHESTRATOR_MCP_PROMPT_MAX_CHARS = 120_000;
const OrchestratorMcpPrompt = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ORCHESTRATOR_MCP_PROMPT_MAX_CHARS),
);
const OrchestratorMcpTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
export const OrchestratorMcpClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Reuse it to retry the same call. A new call gets a new key." });

// OpenCode 1.15 serializes nested MCP union objects as JSON strings; decode that form at the boundary.
const OrchestratorMcpScheduleFromJsonString = Schema.fromJsonString(
  ScheduledTaskUpsertSchedule,
).annotate({
  description: "JSON-text schedule. Prefer the object form.",
});

const OrchestratorMcpSchedule = Schema.Union([
  ScheduledTaskUpsertSchedule,
  OrchestratorMcpScheduleFromJsonString,
]).annotate({
  description:
    "Trigger: {type:'interval',everyMs}, {type:'fixed_time',timeOfDay,weekdays?}, {type:'once',runAt}, {type:'webhook'}, or {type:'load',condition}.",
});

const OrchestratorMcpTargetOptionsFromRecord = Schema.Record(
  Schema.String,
  ProviderOptionSelectionValue,
).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) =>
        Effect.succeed(Object.entries(record).map(([id, value]) => ({ id, value }))),
      encode: (selections: ReadonlyArray<ProviderOptionSelection>) =>
        Effect.succeed(
          Object.fromEntries(selections.map((selection) => [selection.id, selection.value])),
        ),
    }),
  ),
);

export const OrchestratorMcpTargetOptions = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  OrchestratorMcpTargetOptionsFromRecord,
]);
export type OrchestratorMcpTargetOptions = typeof OrchestratorMcpTargetOptions.Type;

const OrchestratorMcpModelSelectionJsonSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
  }),
).schema;

// Advertise the canonical shape, but decode with ModelSelection so legacy `provider` calls still work.
export const OrchestratorMcpModelSelection = Schema.Any.check(
  Schema.makeFilter(() => true, { toJsonSchema: () => OrchestratorMcpModelSelectionJsonSchema }),
).pipe(Schema.decodeTo(ModelSelection, SchemaTransformation.passthrough({ strict: false })));

export const OrchestratorMcpTarget = Schema.Struct({
  providerInstanceId: Schema.optional(
    ProviderInstanceId.annotate({
      description: "Provider instance id from `orchestrator_capabilities`.",
    }),
  ),
  driverKind: Schema.optional(
    ProviderDriverKind.annotate({
      description: "Prefer `providerInstanceId`.",
    }),
  ),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description:
        "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    }),
  ),
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description:
        "Linked environment to run in. Provider and model default to yours; others come from `orchestrator_capabilities` with this `environmentId`.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description:
        "With `environmentId`: its project to run in. Default: the one with this project's repository.",
    }),
  ),
});
export type OrchestratorMcpTarget = typeof OrchestratorMcpTarget.Type;

export const OrchestratorMcpRuntimeMode = Schema.Union([Schema.Literal("inherit"), RuntimeMode]);
export type OrchestratorMcpRuntimeMode = typeof OrchestratorMcpRuntimeMode.Type;

export const OrchestratorMcpInteractionMode = Schema.Union([
  Schema.Literal("inherit"),
  ProviderInteractionMode,
]);
export type OrchestratorMcpInteractionMode = typeof OrchestratorMcpInteractionMode.Type;

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const OrchestratorMcpDelegatedTaskStatus = Schema.Literals([
  "queued",
  "starting",
  "running",
  "paused",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpDelegatedTaskStatus = typeof OrchestratorMcpDelegatedTaskStatus.Type;

export const OrchestratorMcpTerminalDelegatedTaskStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpTerminalDelegatedTaskStatus =
  typeof OrchestratorMcpTerminalDelegatedTaskStatus.Type;

export const OrchestratorMcpBudgetUsd = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1_000_000_000),
);

const OrchestratorMcpChildBudget = {
  usd: Schema.optional(
    OrchestratorMcpBudgetUsd.annotate({
      description: "US dollars for it and its agents. Only for work the user gave a budget.",
    }),
  ),
  due: Schema.optional(
    Schema.String.annotate({
      description:
        "Use a user deadline or an internal deadline from the execution plan, never later than yours if set. Use the user's clock ('18:00', no offset) or a span ('90 minutes'). Late, it goes on and you are woken.",
    }),
  ),
};

export const OrchestratorMcpLaunchedBudget = {
  usd: Schema.optional(
    OrchestratorMcpBudgetUsd.annotate({ description: "As in `delegate_task`." }),
  ),
  due: Schema.optional(Schema.String.annotate({ description: "As in `delegate_task`." })),
};

export const OrchestratorMcpDelegateTaskInput = Schema.Struct({
  task: OrchestratorMcpPrompt,
  quotes: OrchestratorMcpQuotesInput,
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  title: Schema.optional(OrchestratorMcpTitle),
  role: Schema.optional(OrchestratorMcpTaskRole),
  /** The server describes it, since that depends on whether sandboxes are shared. */
  isolation: Schema.optional(Schema.Literals(["shared", "worktree"])),
  place: OrchestratorMcpPlace,
  newSandbox: Schema.optional(Schema.Boolean).annotate({
    description:
      "True only when the user asks for a separate sandbox for this task. It costs a start and hourly time of its own.",
  }),
  mode: Schema.optional(
    Schema.Literals(["async", "wait"]).annotate({
      description:
        "Default 'async'. 'wait' only if this turn needs the result. A question or approval ends the wait.",
    }),
  ),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Mode 'wait' only. At most 45 s. A timeout does not cancel the child.",
  }),
  waitForLimit: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True only after a refusal for a usage limit offers it, for work no other model can do. T3 then starts the task by itself once the limit ends, however long that takes.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({
      description:
        "Omit unless the user asks for a supervised child, or pass 'auto' with `place` 'sandbox' for one that needs no machine, such as to run untrusted code: there it may do everything, but can't use or ask for a machine. On a machine, narrow modes pause for human approval, not read-only. Above yours is rejected.",
    }),
  ),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  ...OrchestratorMcpChildBudget,
});
export type OrchestratorMcpDelegateTaskInput = typeof OrchestratorMcpDelegateTaskInput.Type;

/** Why `t3_thread_send` refused a thread whose turn waits on these live questions. */
export const orchestratorMcpQuestionBlocksSend = (
  threadId: string,
  requestIds: ReadonlyArray<string>,
): string =>
  `Nothing was sent: thread ${threadId} is waiting on a question, and a message cannot reach it. Read the question with t3_pending_request action read, threadId ${threadId}, and requestId ${requestIds.join(" or ")}. Answer it with action respond only when the answer follows from the user's instructions; otherwise ask the user. Never guess an answer.`;

/** Why `t3_thread_send` refused a subagent its provider runs. Nothing was sent or claimed. */
export const orchestratorMcpReadOnlySubagentSend = (input: {
  readonly threadId: string;
  readonly parentThreadId: string | null;
  readonly callerIsParent: boolean;
}): string => {
  const next = input.callerIsParent
    ? " It is your own subagent: use your provider's subagent tool if it can still reach it."
    : input.parentThreadId === null
      ? ""
      : ` To change its work, message its parent thread ${input.parentThreadId}.`;
  return `Nothing was sent: thread ${input.threadId} is a subagent its provider runs, so it is read-only. Do not send to it again. t3_thread_read shows its work.${next}`;
};

const OrchestratorMcpThreadReadOnly = Schema.optional(Schema.Literal(true)).annotate({
  description:
    "A subagent its provider runs. Read it, but t3_thread_send refuses it; to change its work, message its parent thread. Absent when the thread takes messages.",
});

/** `readOnly` for a list or read result: set only on provider-run subagents. */
export const orchestratorMcpThreadReadOnly = (
  thread: Parameters<typeof isProviderNativeSubagentThread>[0],
): { readonly readOnly?: true } =>
  isProviderNativeSubagentThread(thread) ? { readOnly: true } : {};

// Set only on results for still-running tasks whose completion will wake the parent.
export const ORCHESTRATOR_MCP_RUNNING_TASK_NEXT =
  "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";
export const orchestratorMcpHeldTaskNext = (until?: string) =>
  `Not started yet: the provider's usage limit refuses new work. T3 starts this task by itself ${until === undefined ? "once the limit ends" : `and tries next at ${until}`}. Do not cancel it or delegate it again because of the wait. ${ORCHESTRATOR_MCP_RUNNING_TASK_NEXT}`;
// A string, not a literal: linked environments on other versions send their own wording.
const OrchestratorMcpRunningTaskNext = Schema.String;

// Optional: linked environments on older versions omit it.
const OrchestratorMcpExecutedModel = Schema.NullOr(Schema.String).annotate({
  description:
    "Model the provider reported running, or null when unavailable. Can differ from the requested `model`.",
});

const OrchestratorMcpChildWork = Schema.Struct({
  branch: Schema.optional(Schema.String),
  uncommitted: Schema.optional(Schema.Number),
  problem: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
}).annotate({
  description:
    "What an ended child leaves from its work in a sandbox. Its commits are on `branch` in your repository; no branch means it committed nothing new. `uncommitted` counts changed files that are not on it. `problem` says why its commits could not be brought. `note` says when it was last saved, if later changes may be missing.",
});

export const OrchestratorMcpDelegateTaskResult = Schema.Struct({
  taskId: NodeId,
  /** Null for a task that runs in a linked environment; see `remoteChild`. */
  childThreadId: Schema.NullOr(ThreadId),
  /** The linked environment and thread a remote task runs as. */
  remoteChild: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  link: Schema.optional(Schema.String),
  childRunId: Schema.NullOr(RunId),
  childNodeId: NodeId,
  status: OrchestratorMcpDelegatedTaskStatus.annotate({
    description:
      "starting means the child's provider has not started its turn yet, so no work has begun. paused means the gateway's budget stopped it and T3 goes on with it by itself: it has not failed.",
  }),
  workState: Schema.Literals(["working", "waiting_for_children", "result_available"]),
  hasPendingChildRuns: Schema.Boolean,
  latestTerminalRunId: Schema.NullOr(RunId),
  latestTerminalStatus: Schema.NullOr(OrchestratorMcpTerminalDelegatedTaskStatus),
  latestTerminalSummary: Schema.NullOr(Schema.String),
  latestTerminalResultContextTransferId: Schema.NullOr(ContextTransferId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.NullOr(Schema.String),
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
  summary: Schema.NullOr(Schema.String),
  resultContextTransferId: Schema.NullOr(ContextTransferId),
  hasPendingQuestion: Schema.Boolean.annotate({
    description:
      "A question blocks the child and ends a wait. Answer via `t3_pending_request` on `childThreadId`, or the user does.",
  }),
  pendingApproval: Schema.NullOr(
    Schema.Struct({ requestId: RuntimeRequestId, kind: ProviderRequestKind, runId: RunId }),
  ).annotate({
    description: "Oldest pending approval, or null. Ends a wait. Grants no approval rights.",
  }),
  waitTimedOut: Schema.Boolean.annotate({
    description: "True only on the timed-out wait call. The child keeps running.",
  }),
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
  work: Schema.optional(OrchestratorMcpChildWork),
  ...OrchestratorMcpStartedPlace,
  usageLeft: OrchestratorMcpUsageLeft,
});
export type OrchestratorMcpDelegateTaskResult = typeof OrchestratorMcpDelegateTaskResult.Type;

export const OrchestratorMcpTaskStatusInput = Schema.Struct({
  taskId: NodeId,
});
export type OrchestratorMcpTaskStatusInput = typeof OrchestratorMcpTaskStatusInput.Type;

export const OrchestratorMcpTaskCancelInput = Schema.Struct({
  taskId: NodeId,
  onlyIfPaused: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True to take back a paused task: cancels it only while it is still paused, and otherwise changes nothing and answers already_running or its final status.",
    }),
  ),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpTaskCancelInput = typeof OrchestratorMcpTaskCancelInput.Type;

export const OrchestratorMcpTaskCancelResult = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals([
    "cancel_requested",
    "already_running",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
});
export type OrchestratorMcpTaskCancelResult = typeof OrchestratorMcpTaskCancelResult.Type;

export const OrchestratorMcpCreateThreadRequest = Schema.Struct({
  prompt: Schema.optional(OrchestratorMcpPrompt),
  quotes: OrchestratorMcpQuotesInput,
  title: Schema.optional(OrchestratorMcpTitle),
  target: Schema.optional(OrchestratorMcpTarget),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({ description: "As in `delegate_task`." }),
  ),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  place: OrchestratorMcpPlace,
  ...OrchestratorMcpLaunchedBudget,
});
export type OrchestratorMcpCreateThreadRequest = typeof OrchestratorMcpCreateThreadRequest.Type;

export const OrchestratorMcpCreateThreadsInput = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreateThreadRequest).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpCreateThreadsInput = typeof OrchestratorMcpCreateThreadsInput.Type;

export const OrchestratorMcpCreatedThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  Schema.Literal("preparing"),
  OrchestratorMcpDelegatedTaskStatus,
  Schema.Literal("rolled_back"),
]);
export type OrchestratorMcpCreatedThreadStatus = typeof OrchestratorMcpCreatedThreadStatus.Type;

export const OrchestratorMcpCreatedThread = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpCreatedThreadStatus,
  title: Schema.String,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  ...OrchestratorMcpStartedPlace,
});
export type OrchestratorMcpCreatedThread = typeof OrchestratorMcpCreatedThread.Type;

export const OrchestratorMcpCreateThreadsResult = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreatedThread),
});
export type OrchestratorMcpCreateThreadsResult = typeof OrchestratorMcpCreateThreadsResult.Type;

export const OrchestratorMcpThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestratorMcpThreadStatus = typeof OrchestratorMcpThreadStatus.Type;

const OrchestratorMcpProjectTarget = Schema.optional(
  ProjectId.annotate({
    description: "Project to use. Default: your thread's project. Required outside a thread.",
  }),
);

/**
 * A linked environment to act in instead of this one. The tools that take it
 * forward the call there, where the link's access and the caller's own modes
 * both apply.
 */
export const OrchestratorMcpEnvironmentTarget = Schema.optional(
  EnvironmentId.annotate({
    description:
      "Linked environment to act in. Omit for this one. Ids are then that environment's.",
  }),
);

// Codex hides `minimum` and `maximum` from the model, so a value above the maximum clamps on
// decode instead of failing the call; pagination returns the rest. Values below 1 still fail:
// 0 asks for nothing, and answering it with one item would be a different request.
export const clampedPositiveInt = (maximum: number) =>
  PositiveInt.pipe(
    Schema.decodeTo(
      PositiveInt.check(Schema.isLessThanOrEqualTo(maximum)),
      SchemaTransformation.transform({
        decode: (value) => Math.min(value, maximum),
        encode: (value) => value,
      }),
    ),
  );

export const OrchestratorMcpThreadListInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  allProjects: Schema.optional(Schema.Boolean),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  statuses: Schema.optional(
    Schema.Array(OrchestratorMcpThreadStatus).check(Schema.isMaxLength(10)),
  ),
  titleContains: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  settled: Schema.optional(Schema.Boolean),
  snoozed: Schema.optional(Schema.Boolean),
  includeSubagents: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
});
export type OrchestratorMcpThreadListInput = typeof OrchestratorMcpThreadListInput.Type;

/** state is null until the host is read. */
export const OrchestratorMcpThreadPullRequest = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  source: ThreadPullRequestLinkSource,
  state: Schema.NullOr(PullRequestState),
  watching: Schema.Boolean,
  watchStartedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadPullRequest = typeof OrchestratorMcpThreadPullRequest.Type;

/** Background work still open on the thread, as its provider reported it. */
export const OrchestratorMcpThreadBackgroundTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  /** The run that started this task, when known. It can precede the latest run. */
  runId: Schema.optional(RunId),
  kind: Schema.Literals(["subagent", "command", "monitor", "background_task"]),
  description: Schema.optional(TrimmedNonEmptyString),
  /** The agent waits on this command or monitor. Other kinds always hold the thread. */
  awaited: Schema.optional(Schema.Literal(true)),
  childThreadId: Schema.optional(ThreadId),
});
export type OrchestratorMcpThreadBackgroundTask = typeof OrchestratorMcpThreadBackgroundTask.Type;

const OrchestratorMcpBudgetStop = Schema.optional(Schema.Literals(["paused", "stopped"])).annotate({
  description:
    "The gateway's budget stopped it. paused: goes on by itself. stopped: waits for somebody.",
});

export const OrchestratorMcpThreadListItem = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Present only on backgrounded threads. */
  backgrounded: Schema.optional(Schema.Literal(true)),
  fired: Schema.optional(Schema.Literal(true)),
  /** Present only while load management has the thread paused. */
  loadPaused: Schema.optional(Schema.Literal(true)),
  budgetStop: OrchestratorMcpBudgetStop,
  /** Load management may pause only low-priority threads. Absent from older servers. */
  effectivePriority: Schema.optional(ThreadPriority),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  promotedAt: Schema.optional(IsoDateTime),
  /** First pin class; "pin" for a plain pin; absent when unpinned or from older servers. */
  pinTag: Schema.optional(PinTagSlug),
  group: Schema.optional(ThreadGroup),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  /** A question or approval waits on an answer. Absent from linked environments that predate it. */
  waitingForInput: Schema.optional(Schema.Boolean),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  readOnly: OrchestratorMcpThreadReadOnly,
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  itemCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadListItem = typeof OrchestratorMcpThreadListItem.Type;

export const OrchestratorMcpThreadListResult = Schema.Struct({
  /** null with `allProjects`. */
  projectId: Schema.NullOr(ProjectId),
  currentThreadId: Schema.NullOr(ThreadId),
  threads: Schema.Array(OrchestratorMcpThreadListItem),
  nextCursor: Schema.NullOr(NonNegativeInt),
  total: NonNegativeInt,
});
export type OrchestratorMcpThreadListResult = typeof OrchestratorMcpThreadListResult.Type;

export const OrchestratorMcpThreadReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId.annotate({
    description: "Thread id (last segment of `t3-thread://v2/<envId>/<threadId>`).",
  }),
  itemId: Schema.optional(TurnItemId),
  textOffset: Schema.optional(NonNegativeInt),
  view: Schema.optional(Schema.Literals(["messages", "activity"])),
  afterPosition: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  beforePosition: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)).annotate({ description: "Max 100." }),
  runLimit: Schema.optional(clampedPositiveInt(50)).annotate({ description: "Max 50." }),
  maxCharsPerItem: Schema.optional(clampedPositiveInt(20_000)).annotate({
    description: "Max 20000.",
  }),
  signed: Schema.optional(Schema.Literals(["sig", "gpg"])),
});
export type OrchestratorMcpThreadReadInput = typeof OrchestratorMcpThreadReadInput.Type;

const OrchestratorMcpThreadBudget = Schema.optional(
  Schema.Struct({
    usd: Schema.NullOr(Schema.Finite),
    usedUsd: Schema.Finite,
    stopUsd: Schema.optional(Schema.Finite),
    dueAt: Schema.NullOr(Schema.String),
    hard: Schema.Boolean,
    startedAt: Schema.String,
  }),
).annotate({
  description: "The thread's own budget, for it and every agent under it. Absent when it has none.",
});

export const OrchestratorMcpThreadDetail = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  activeRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first, on the first page only; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(LastThreadTitleRegeneration)),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  readOnly: OrchestratorMcpThreadReadOnly,
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  runCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  pendingRequestCount: NonNegativeInt,
  /** Live questions the active turn waits on; answer them with `t3_pending_request`. Absent when none. */
  pendingQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Present only on backgrounded threads. */
  backgrounded: Schema.optional(Schema.Literal(true)),
  fired: Schema.optional(Schema.Literal(true)),
  /** Present only while load management has the thread paused. */
  loadPaused: Schema.optional(Schema.Literal(true)),
  budgetStop: OrchestratorMcpBudgetStop,
  budget: OrchestratorMcpThreadBudget,
  pausedByBudget: Schema.optional(Schema.String).annotate({
    description:
      "Present only while a budget has it stopped, its own or one above: why, and what it waits for.",
  }),
  /** Load management may pause only low-priority threads. Absent from older servers. */
  effectivePriority: Schema.optional(ThreadPriority),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  promotedAt: Schema.optional(IsoDateTime),
  /** First pin class; "pin" for a plain pin; absent when unpinned or from older servers. */
  pinTag: Schema.optional(PinTagSlug),
  group: Schema.optional(ThreadGroup),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadDetail = typeof OrchestratorMcpThreadDetail.Type;

export const OrchestratorMcpThreadRun = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  status: OrchestrationV2RunStatus,
  /** The provider's limit holds its start, and T3 tries again then. */
  limitedUntil: Schema.optional(IsoDateTime),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadRun = typeof OrchestratorMcpThreadRun.Type;

const QuotePreview = Schema.Struct({
  found: Schema.Literal("preview"),
  state: Schema.Literals(["original", "carried", "not_found"]),
  source: Schema.optional(MessageRef),
  author: Schema.optional(Quoted.fields.author),
  clientSurface: ForwardCompatibleOptional(ClientSurface),
  signer: Schema.optional(QuotedSigner),
  removedKey: Schema.optional(QuotedRemovedKey),
  sentAt: Schema.optional(IsoDateTime),
  signedAt: Schema.optional(IsoDateTime),
  verdict: Schema.optional(SignatureVerdict),
  attestedBy: Schema.optional(EnvironmentId),
  overridden: Schema.optional(Schema.Literals(["withdrawn", "replaced"])),
  carriedTextDiffers: Schema.optional(Schema.Literal(true)),
  answerHashMismatch: Schema.optional(Schema.Literal(true)),
  laterFromSigner: Schema.optional(Quoted.fields.laterFromSigner),
  text: Schema.String,
  textTruncated: Schema.Boolean,
  fullLength: NonNegativeInt,
  fullQuoteWithItemId: TurnItemId,
});
export const OrchestratorMcpThreadTimelineItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  itemId: TurnItemId,
  subagentId: Schema.optional(NodeId),
  runId: Schema.NullOr(RunId),
  messageId: Schema.NullOr(MessageId),
  createdBy: Schema.NullOr(OrchestrationV2Actor),
  creationSource: Schema.NullOr(OrchestrationV2CreationSource),
  clientSurface: ForwardCompatibleOptional(ClientSurface),
  senderThreadId: Schema.optional(ThreadId),
  type: Schema.String,
  fileOperation: Schema.optional(OrchestrationV2FileOperation),
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
  /** A provider description appears on the first text page only. */
  commandDescription: Schema.optional(Schema.String),
  commandDescriptionTruncated: Schema.optional(Schema.Literal(true)),
  text: Schema.NullOr(Schema.String),
  /** Redacted command fragments covered by this text page, without the prompt or separator. */
  commandInput: Schema.optional(Schema.String),
  commandOutput: Schema.optional(Schema.String),
  textTruncated: Schema.Boolean,
  nextTextOffset: Schema.optional(Schema.NullOr(NonNegativeInt)),
  standing: Schema.optional(MessageStanding),
  signers: Schema.optional(Schema.Array(Signer)),
  signedBlock: Schema.optional(Schema.String),
  quotes: Schema.optional(Schema.Array(Schema.Union([Quote, QuotePreview]))),
  quoteCount: Schema.optional(NonNegativeInt),
  sentAt: Schema.optional(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadTimelineItem = typeof OrchestratorMcpThreadTimelineItem.Type;

export const OrchestratorMcpThreadReadResult = Schema.Struct({
  thread: OrchestratorMcpThreadDetail,
  recentRuns: Schema.Array(OrchestratorMcpThreadRun),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  /** null when nothing is older than the page. Missing from peers that only read forward. */
  earlierPosition: Schema.optional(Schema.NullOr(NonNegativeInt)),
  /** How to read the rest of cut-off items; present only when an item has `textTruncated`. */
  note: Schema.optional(Schema.String),
});
export type OrchestratorMcpThreadReadResult = typeof OrchestratorMcpThreadReadResult.Type;

export const OrchestratorMcpThreadSendInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  message: OrchestratorMcpPrompt,
  quotes: OrchestratorMcpQuotesInput,
  mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  freshContext: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Start a new provider session without the thread's earlier context, like /clear. Never steers.",
    }),
  ),
  outputSchema: Schema.optional(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        "JSON Schema for a result the turn must return as data, read back as `output` from `t3_thread_wait`. Never steers.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadSendInput = typeof OrchestratorMcpThreadSendInput.Type;

export const OrchestratorMcpThreadSendResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  messageId: MessageId,
  runId: RunId,
  taskId: Schema.optional(NodeId),
  status: OrchestrationV2RunStatus,
  delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  /** With `steered`: whether the provider has read the message yet. */
  read: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpThreadSendResult = typeof OrchestratorMcpThreadSendResult.Type;

export const OrchestratorMcpThreadWaitInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Default 30000, max 45000.",
  }),
  untilDelegatedWorkSettled: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also wait for its delegated and background tasks and their completions to settle. `resultRun` then names the run with its final answer.",
    }),
  ),
  untilOutput: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also wait for the `output` the run was asked for, which a later turn may submit.",
    }),
  ),
});
export type OrchestratorMcpThreadWaitInput = typeof OrchestratorMcpThreadWaitInput.Type;

export const OrchestratorMcpThreadWaitResult = Schema.Struct({
  pendingQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpThreadStatus,
  timedOut: Schema.Boolean,
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
  /** With untilDelegatedWorkSettled, once settled: the run whose reply is the thread's result. */
  resultRun: Schema.optional(Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus })),
  /** What the run returned against the `outputSchema` it was sent with. Absent until submitted. */
  output: Schema.optional(Schema.Json),
});
export type OrchestratorMcpThreadWaitResult = typeof OrchestratorMcpThreadWaitResult.Type;

export const OrchestratorMcpThreadInterruptInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  /**
   * Stop the thread as its Stop button does instead: interrupt its running
   * turn whichever run that is, hold its queued messages, end its pull request
   * watches and stop every task it delegated. `runId` is then not used.
   */
  stop: Schema.optional(Schema.Boolean),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadInterruptInput = typeof OrchestratorMcpThreadInterruptInput.Type;

export const OrchestratorMcpThreadInterruptResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: Schema.Union([
    Schema.Literal("interrupt_requested"),
    Schema.Literal("no_active_run"),
    Schema.Literals(["completed", "failed", "cancelled", "interrupted", "rolled_back"]),
  ]),
});
export type OrchestratorMcpThreadInterruptResult = typeof OrchestratorMcpThreadInterruptResult.Type;

export const OrchestratorMcpThreadForceStopInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: RunId.annotate({
    description: "The run that ignored Stop. Force stop refuses if a newer run has started.",
  }),
});
export type OrchestratorMcpThreadForceStopInput = typeof OrchestratorMcpThreadForceStopInput.Type;

export const OrchestratorMcpCapabilitiesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  search: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Match model ids and labels. Replaces the short list.",
    }),
  ),
  refresh: Schema.optional(
    Schema.Boolean.annotate({
      description: "Re-probe provider model catalogs.",
    }),
  ),
});
export type OrchestratorMcpCapabilitiesInput = typeof OrchestratorMcpCapabilitiesInput.Type;

export const OrchestratorMcpModelOption = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(ProviderOptionSelectionValue),
  default: Schema.optional(ProviderOptionSelectionValue),
});
export type OrchestratorMcpModelOption = typeof OrchestratorMcpModelOption.Type;

export const OrchestratorMcpProviderCapability = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** Omitted when it only restates the id. */
      label: Schema.optional(Schema.String),
      options: Schema.optional(Schema.Array(OrchestratorMcpModelOption)),
      /** Set only on the user's favorite models. */
      favorite: Schema.optional(Schema.Literal(true)),
      outage: Schema.optional(Schema.String).annotate({
        description: "Why this model can't run now. Pick one without it.",
      }),
    }),
  ),
  /** Models left out of `models`: unlisted visible models, or matches past the cap with `search`. */
  omittedModels: Schema.optional(NonNegativeInt),
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  canRunChildTask: Schema.Boolean,
  canRunCrossProviderChildTask: Schema.Boolean,
  constraints: Schema.Array(Schema.String),
  isOut: Schema.optional(Schema.Literal(true)),
});
export type OrchestratorMcpProviderCapability = typeof OrchestratorMcpProviderCapability.Type;

/** One message of a conversation moved here from another environment. */
export const OrchestratorMcpImportedMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String.check(Schema.isMaxLength(200_000)),
  createdAt: IsoDateTime,
  signature: Schema.optional(SignedMessageSubmission),
});
export type OrchestratorMcpImportedMessage = typeof OrchestratorMcpImportedMessage.Type;

export const MAX_HANDOFF_SUBAGENT_BRANCHES = 500;

export const OrchestratorMcpThreadImportInput = Schema.Struct({
  group: Schema.optional(ThreadGroup),
  /** Where the conversation comes from; with `handoffId`, this names the import. */
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    gatewayKey: Schema.optional(ThreadGatewayKey),
  }),
  /** A No project move carries its folder as a pending tar upload instead of a project. */
  projectId: Schema.optional(ProjectId),
  scratch: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** The checkout the thread works in here, already prepared. Omit for the project root. */
  worktreePath: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(GitRefName),
  /**
   * The thread's git work, uploaded with t3_attachment_prepare_upload: a
   * bundle of its branch and working tree. It lands in a new worktree here,
   * which the thread then works in; worktreePath must then be omitted.
   */
  bundle: Schema.optional(
    Schema.Struct({
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      branch: Schema.NullOr(GitRefName),
      tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    }),
  ),
  // Older receivers reject unknown top-level arguments, but silently discard nested fields.
  subagentBranches: Schema.optional(
    Schema.Array(
      Schema.Struct({
        branch: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
        commit: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      }),
    ).check(Schema.isMaxLength(MAX_HANDOFF_SUBAGENT_BRANCHES)),
  ),
  budget: Schema.optional(ThreadBudget),
  managedFrom: Schema.optional(ThreadManagedFrom),
  messages: Schema.Array(OrchestratorMcpImportedMessage).check(Schema.isMaxLength(2_000)),
  /** Sent as the thread's first message here, so its agent picks up where it left off. */
  continuationPrompt: Schema.optional(OrchestratorMcpPrompt),
});
export type OrchestratorMcpThreadImportInput = typeof OrchestratorMcpThreadImportInput.Type;

/** The message that starts a moved thread's first turn where it landed. */
export const threadMoveMessageId = (threadId: ThreadId) => MessageId.make(`${threadId}:continue`);

/**
 * Whether a user message is the one a move started the thread with. It names the thread it
 * came from as its sender, and clients draw it as a divider instead of a message.
 */
export const isThreadMoveMessage = (message: {
  readonly id: string;
  readonly linkedSender?: unknown;
}): boolean =>
  message.linkedSender !== undefined && /^thread:import:[0-9a-f]+:continue$/.test(message.id);

export const OrchestratorMcpThreadImportResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  /** False when this import already happened; the thread is returned as it is. */
  created: Schema.Boolean,
  runId: Schema.NullOr(RunId),
});
export type OrchestratorMcpThreadImportResult = typeof OrchestratorMcpThreadImportResult.Type;

export const OrchestratorMcpThreadHandoffInput = Schema.Struct({
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description: "Suggested machine, linked or not. Omit to let the user pick.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "That environment's project; omit for the one with this thread's repository.",
    }),
  ),
  continuationPrompt: Schema.optional(
    OrchestratorMcpPrompt.annotate({
      description: "What is left to do.",
    }),
  ),
});
export type OrchestratorMcpThreadHandoffInput = typeof OrchestratorMcpThreadHandoffInput.Type;

export const OrchestratorMcpThreadHandoffResult = Schema.Struct({
  /** The user was asked; the thread moves only if they accept. */
  state: Schema.Literal("proposed"),
  /** The suggested environment, when one was named. */
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.NullOr(Schema.String),
  message: Schema.String,
});
export type OrchestratorMcpThreadHandoffResult = typeof OrchestratorMcpThreadHandoffResult.Type;

export const OrchestratorMcpEnvironmentLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Whether it answered just now. An expired link must be linked again there. */
  status: Schema.Literals(["reachable", "unreachable", "expired"]),
  /** The most the linked environment lets this one's agents do there. */
  access: AuthMcpClientAccess,
  expiresAt: IsoDateTime,
  lastError: Schema.NullOr(Schema.String),
});
export type OrchestratorMcpEnvironmentLink = typeof OrchestratorMcpEnvironmentLink.Type;

export const OrchestratorMcpEnvironmentLinksResult = Schema.Struct({
  environmentId: EnvironmentId,
  links: Schema.Array(OrchestratorMcpEnvironmentLink),
  /** What to do when the machine the user means is not among `links`. */
  notListed: Schema.String,
});
export type OrchestratorMcpEnvironmentLinksResult =
  typeof OrchestratorMcpEnvironmentLinksResult.Type;

export const OrchestratorMcpCapabilitiesResult = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  inheritedProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  inheritedModel: Schema.NullOr(Schema.String),
  inheritedOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  usageLeft: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "What the logins behind the models have left, a line for each group. A start can still be refused.",
  }),
  modelsNote: Schema.optional(Schema.String),
  providers: Schema.Array(OrchestratorMcpProviderCapability),
  features: Schema.Struct({
    appOwnedSubagents: Schema.Boolean,
    asyncPolling: Schema.Boolean,
    cancellation: Schema.Boolean,
    batchThreadCreation: Schema.Boolean,
    threadManagement: Schema.Boolean,
    incrementalThreadRead: Schema.Boolean,
    scheduledTasks: Schema.Boolean,
    maxBatchThreads: Schema.Number,
  }),
});
export type OrchestratorMcpCapabilitiesResult = typeof OrchestratorMcpCapabilitiesResult.Type;

export const OrchestratorMcpScheduleTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  prompt: OrchestratorMcpPrompt,
  schedule: OrchestratorMcpSchedule,
  title: Schema.optional(OrchestratorMcpTitle),
  enabled: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
  bindToCurrentThread: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Post here, else new thread per run. Unset: true in own project; updates keep it.",
    }),
  ),
  freshSession: Schema.optional(
    Schema.Boolean.annotate({
      description: "Runs share one thread, each in a fresh session.",
    }),
  ),
  sendMode: Schema.optional(
    Schema.Literals(["queue", "auto"]).annotate({
      description: "Use `auto` when the bound thread's agent waits in one long turn.",
    }),
  ),
  place: OrchestratorMcpPlace,
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpScheduleTaskInput = typeof OrchestratorMcpScheduleTaskInput.Type;

/** `schedule_task` creates a task, or updates one when `scheduledTaskId` is given. */
export const OrchestratorMcpSaveScheduledTaskInput = Schema.Struct({
  ...OrchestratorMcpScheduleTaskInput.fields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  prompt: Schema.optional(OrchestratorMcpPrompt),
  schedule: Schema.optional(OrchestratorMcpSchedule),
});
export type OrchestratorMcpSaveScheduledTaskInput =
  typeof OrchestratorMcpSaveScheduledTaskInput.Type;

export const OrchestratorMcpScheduledTask = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  title: Schema.String,
  prompt: Schema.optional(Schema.String).annotate({
    description: "Lists omit it unless `scheduledTaskId` is given.",
  }),
  enabled: Schema.Boolean,
  projectId: ProjectId,
  boundThreadId: Schema.NullOr(ThreadId),
  freshSession: Schema.Boolean,
  sendMode: ScheduledTask.fields.sendMode,
  schedule: ScheduledTaskSchedule,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunQueued: ScheduledTask.fields.lastRunQueued,
  webhookUrl: Schema.optional(Schema.String).annotate({
    description:
      "Webhook bearer URL, returned only on task creation to callers allowed to run it. Lists and updates omit it; the user can copy it from Settings. Creation may omit it without T3 Connect remote access or run permission.",
  }),
  webhookSignature: Schema.optional(Schema.Literals(["none", "set"])),
  blockedByPolicy: Schema.optional(Schema.String).annotate({
    description: "Present when an administrator's policy stops this task from running.",
  }),
  ...OrchestratorMcpStartedPlace,
});
export type OrchestratorMcpScheduledTask = typeof OrchestratorMcpScheduledTask.Type;

export const OrchestratorMcpScheduleTaskResult = OrchestratorMcpScheduledTask;
export type OrchestratorMcpScheduleTaskResult = typeof OrchestratorMcpScheduleTaskResult.Type;

export const OrchestratorMcpListScheduledTasksInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "Default: your thread's project, or all outside a thread.",
    }),
  ),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
});
export type OrchestratorMcpListScheduledTasksInput =
  typeof OrchestratorMcpListScheduledTasksInput.Type;

export const OrchestratorMcpListScheduledTasksResult = Schema.Struct({
  // A peer's newer schedule types drop out of a forwarded list instead of failing it.
  tasks: ForwardCompatibleArray(OrchestratorMcpScheduledTask),
});
export type OrchestratorMcpListScheduledTasksResult =
  typeof OrchestratorMcpListScheduledTasksResult.Type;

export const OrchestratorMcpUpdateScheduledTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  schedule: Schema.optional(OrchestratorMcpSchedule),
  enabled: Schema.optional(Schema.Boolean),
  bindToCurrentThread: Schema.optional(Schema.Boolean),
  freshSession: Schema.optional(Schema.Boolean),
  sendMode: OrchestratorMcpScheduleTaskInput.fields.sendMode,
  place: Schema.optional(ComputeStartPlace),
});
export type OrchestratorMcpUpdateScheduledTaskInput =
  typeof OrchestratorMcpUpdateScheduledTaskInput.Type;

// Not trimmed: whitespace in a password matters. The check stays out of the advertised schema.
const PastedSecretValue = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0, { expected: "a non-empty string" }),
);

const RequestSecretFields = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)),
    label: TrimmedNonEmptyString,
    placeholder: Schema.optional(TrimmedNonEmptyString),
    secret: Schema.optional(Schema.Boolean).annotate({
      description: "false shows the typed value, e.g. an email.",
    }),
    optional: Schema.optional(Schema.Boolean).annotate({
      description: "true: may be left empty, then missing from `files`.",
    }),
  }),
)
  .check(Schema.isMinLength(1), Schema.isMaxLength(8))
  .check(
    Schema.makeFilter((fields) =>
      new Set(fields.map((field) => field.name)).size === fields.length
        ? true
        : "Field names must be unique.",
    ),
  );

export const OrchestratorMcpRequestSecretInput = Schema.Struct({
  label: TrimmedNonEmptyString.annotate({
    description: "Card title, such as 'GitHub webhook secret'.",
  }),
  reason: TrimmedNonEmptyString.annotate({
    description: "What it is for and where to get it. A link goes in `url`.",
  }),
  url: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.makeFilter((value) => secretRequestPageUrl(value) !== null, {
        expected: "an http(s) URL",
      }),
    ),
  ).annotate({
    description: "Sign-in or setup page for the value. Shown as a button.",
  }),
  placeholder: Schema.optional(TrimmedNonEmptyString),
  delivery: Schema.optional(Schema.Literals(["secretRef", "file"])).annotate({
    description: "secretRef (default) for a T3 tool; file for a command.",
  }),
  fields: Schema.optional(RequestSecretFields).annotate({
    description:
      'Values only the user has, in one card, e.g. email + password, with delivery "file". Returns `files` by name.',
  }),
  value: Schema.optional(PastedSecretValue).annotate({
    description: "Pasted in this thread; no card.",
  }),
  /** Default 10 minutes. */
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 60 * 60 * 1_000 })),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
    description: "Retry key.",
  }),
});
export type OrchestratorMcpRequestSecretInput = typeof OrchestratorMcpRequestSecretInput.Type;

export const OrchestratorMcpRequestSecretResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("saved"),
    secretRef: SecretRef.annotate({
      description: "One-use. Pass to a tool that accepts a secretRef. You never see the value.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved").annotate({ description: "file holds the value." }),
    file: Schema.String.annotate({
      description:
        "Owner-only file with the value. Read it inside commands and never print it. Deleted after 24 hours.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved"),
    files: Schema.Record(Schema.String, Schema.String).annotate({
      description: "One file per field name, used like `file`.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled", "timed_out"]).annotate({
      description:
        "declined: user chose not to; don't ask again. cancelled: ended with the run. timed_out: no answer in time. After cancelled or timed_out, ask again with a new `clientRequestId` only if still needed.",
    }),
    note: Schema.optional(Schema.String).annotate({ description: "What to do next." }),
  }),
]);
export type OrchestratorMcpRequestSecretResult = typeof OrchestratorMcpRequestSecretResult.Type;

export const REVIEW_NOTE_MAX_LINES = 200;

export const OrchestratorMcpFlagForReviewInput = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)).annotate({
    description: "Workspace-relative.",
  }),
  startLine: PositiveInt.annotate({ description: "1-based, in the file as it is now." }),
  endLine: PositiveInt.annotate({ description: "Inclusive; at most 200 lines." }),
  note: TrimmedNonEmptyString.check(Schema.isMaxLength(600)).annotate({
    description: "What changed and why it matters. Stands alone.",
  }),
  question: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))).annotate({
    description: "Only a decision you need from the user.",
  }),
});
export type OrchestratorMcpFlagForReviewInput = typeof OrchestratorMcpFlagForReviewInput.Type;

export const OrchestratorMcpFlagForReviewResult = Schema.Struct({
  status: Schema.Literal("recorded"),
  noteId: TurnItemId,
});
export type OrchestratorMcpFlagForReviewResult = typeof OrchestratorMcpFlagForReviewResult.Type;

export const OrchestratorMcpReplyToReviewCommentInput = Schema.Struct({
  commentId: TrimmedNonEmptyString.check(Schema.isMaxLength(255)).annotate({
    description: 'The id of its `<context kind="review-comment">` entry.',
  }),
  reply: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)).annotate({
    description: "Your answer: what you changed, or why not. Stands alone.",
  }),
});
export type OrchestratorMcpReplyToReviewCommentInput =
  typeof OrchestratorMcpReplyToReviewCommentInput.Type;

export const OrchestratorMcpReplyToReviewCommentResult = Schema.Struct({
  status: Schema.Literal("recorded"),
  replyId: TurnItemId,
});
export type OrchestratorMcpReplyToReviewCommentResult =
  typeof OrchestratorMcpReplyToReviewCommentResult.Type;

export const OrchestratorMcpEnvironmentLinkInput = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId).annotate({
    description:
      "The machine, when known, e.g. from a mentioned machine. Otherwise the user picks it in the card.",
  }),
  url: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "Only an address the user gave: https, Tailscale, LAN or loopback. Never guess one.",
  }),
  hint: Schema.optional(TrimmedNonEmptyString).annotate({
    description: 'The user\'s words for the machine, e.g. "vps". Preselects it in the card.',
  }),
  reason: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "One sentence for the card.",
  }),
  requestedAccess: Schema.optional(AuthMcpClientAccess).annotate({
    description: "Suggested access. The user picks; default approval-required.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpEnvironmentLinkInput = typeof OrchestratorMcpEnvironmentLinkInput.Type;

export const OrchestratorMcpEnvironmentLinkResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("pending").annotate({
      description:
        "The card is waiting for the user. Their answer arrives as a message in this thread.",
    }),
    turnItemId: TurnItemId,
  }),
  Schema.Struct({
    status: Schema.Literal("linked"),
    environmentId: EnvironmentId.annotate({
      description: "Pass it as environmentId to act there; t3_environment_links lists it.",
    }),
    label: Schema.String,
    access: AuthMcpClientAccess.annotate({ description: "The access the user chose." }),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled"]).annotate({
      description:
        "declined: the user chose not to. cancelled: the card closed unanswered, when the thread was stopped or archived.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    message: Schema.String.annotate({
      description: "Why the other environment refused the link, as the user saw it.",
    }),
  }),
]);
export type OrchestratorMcpEnvironmentLinkResult = typeof OrchestratorMcpEnvironmentLinkResult.Type;

export const OrchestratorMcpEnvironmentUnlinkInput = Schema.Struct({
  environmentId: EnvironmentId.annotate({
    description: "The linked environment to forget, from t3_environment_links.",
  }),
});
export type OrchestratorMcpEnvironmentUnlinkInput =
  typeof OrchestratorMcpEnvironmentUnlinkInput.Type;

export const OrchestratorMcpEnvironmentUnlinkResult = Schema.Struct({
  environmentId: EnvironmentId,
  removed: Schema.Boolean,
  endedThere: Schema.Boolean,
});
export type OrchestratorMcpEnvironmentUnlinkResult =
  typeof OrchestratorMcpEnvironmentUnlinkResult.Type;

export const OrchestratorMcpDeleteScheduledTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
});
export type OrchestratorMcpDeleteScheduledTaskInput =
  typeof OrchestratorMcpDeleteScheduledTaskInput.Type;

export const OrchestratorMcpDeleteScheduledTaskResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  deleted: Schema.Boolean,
});
export type OrchestratorMcpDeleteScheduledTaskResult =
  typeof OrchestratorMcpDeleteScheduledTaskResult.Type;

export class OrchestratorMcpFailure extends Schema.TaggedError<OrchestratorMcpFailure>()(
  "OrchestratorMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "parent_not_active",
      "provider_unavailable",
      "model_unavailable",
      "runtime_mode_escalation_denied",
      "interaction_mode_escalation_denied",
      "task_not_found",
      "task_not_cancellable",
      "thread_not_found",
      "run_not_found",
      "thread_not_sendable",
      "thread_not_interruptible",
      "invalid_request",
      "orchestration_error",
      "thread_credential_required",
      "target_required",
    ]),
    message: Schema.String,
    dueAbove: Schema.optional(ThreadBudgetDueAbove),
    signedOnly: Schema.optional(SignedOnlyRejection),
  },
) {}
