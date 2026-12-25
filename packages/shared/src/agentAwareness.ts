import {
  isDelegatedAppThread,
  isListedAppThread,
  type EnvironmentId,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type Project,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";

export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface SubagentRequestAwareness {
  /** Stable for one wait, so each wait alerts once. */
  readonly requestId: string;
  /** The child's own update time, which moves whenever its request changes. */
  readonly updatedAt: DateTime.Utc;
  /** A card only the user can answer, rather than an approval. */
  readonly waitsForInput?: boolean;
}

/**
 * Turn items that can start or end a subagent's user-only wait: its secret or link card,
 * or a user message that moves past a link card. Filters that drop subagent transcript
 * updates must keep these, or the parent's "Input needed" never appears or never clears.
 */
export const turnItemCanChangeUserWait = (item: { readonly type: string }) =>
  item.type === "secret_request" ||
  item.type === "link_request" ||
  item.type === "machine_request" ||
  item.type === "user_message";

/**
 * What a T3 subagent or side chat waits on the user for, keyed so each wait alerts once. The
 * coordinator answers child questions, but not user-only cards. A wait only the user can end
 * has no card and outlives the run, so it skips the live-run gate; it is all a side chat sends.
 */
export function subagentUserWait(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "creationSource"
    | "lineage"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
  >,
): { readonly id: string; readonly waitsForInput: boolean } | null {
  const subagent =
    thread.lineage.relationshipToParent === "subagent" && !isProviderNativeSubagentThread(thread);
  if (!subagent && thread.lineage.sideChat !== true) return null;
  const request = thread.pendingRuntimeRequest;
  if (
    subagent &&
    request !== null &&
    request.kind !== "auth_refresh" &&
    (request.kind !== "user_input" || request.userOnly === true) &&
    // The activity run stays set when a follow-up is queued behind a blocked run.
    // A link card still asks the user after the run that posted it ends.
    (thread.activityRunStatus != null || request.kind === "user_input")
  ) {
    return { id: request.id, waitsForInput: request.kind === "user_input" };
  }
  // The newest mark wins, ties by task id, so roster order never changes the wait. The mark time
  // is in the id so a re-mark alerts again; undated marks keep their older id.
  let task: { readonly taskId: string; readonly at: string } | null = null;
  for (const candidate of thread.pendingBackgroundTasks ?? []) {
    if (candidate.needsUserAction !== true) continue;
    const at = candidate.needsUserActionAt ?? "";
    if (task === null || at > task.at || (at === task.at && candidate.taskId > task.taskId)) {
      task = { taskId: candidate.taskId, at };
    }
  }
  if (task === null) return null;
  return {
    id: task.at === "" ? `background:${task.taskId}` : `background:${task.taskId}@${task.at}`,
    waitsForInput: true,
  };
}

export interface AgentAwarenessState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

function buildAgentAwarenessDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): string {
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

export interface ProjectThreadAwarenessV2Input {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "title">;
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "delegatedFrom"
    | "promotedAt"
    | "hasActionableProposedPlan"
    | "planReadyAt"
    | "id"
    | "interactionMode"
    | "lineage"
    | "latestRunBackgroundWake"
    | "latestRunQuiet"
    | "latestRunStopRequested"
    | "modelSelection"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "settledOverride"
    | "status"
    | "title"
    | "updatedAt"
  >;
  /** What a live subagent below this thread is waiting on the user for. */
  readonly pendingSubagentRequest?: SubagentRequestAwareness | null;
  /** An agent at any depth below this thread is at work, so its finished run is not the end. */
  readonly agentsWorking?: boolean;
}

/** An agent's plan answers the thread that started it, so the user has nothing to approve there. */
export function planGoesToUser(thread: Parameters<typeof isDelegatedAppThread>[0]): boolean {
  return (
    thread.promotedAt != null || thread.lineage.sideChat === true || !isDelegatedAppThread(thread)
  );
}

type OpenPlanProjection = {
  readonly thread: Parameters<typeof isDelegatedAppThread>[0];
  readonly plans: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["plans"][number], "kind" | "runId" | "status">
  >;
} & Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

/**
 * When the plan the user has yet to answer was ready; null without one. Nothing marks a plan as
 * answered, so any message of theirs after it does. The runs that wake the agent don't.
 */
export function openPlanReadyAt(projection: OpenPlanProjection): DateTime.Utc | null {
  if (!planGoesToUser(projection.thread)) return null;
  const planned = projection.plans
    .filter((plan) => plan.kind === "proposed_plan" && plan.status === "active")
    .flatMap((plan) => projection.runs.filter((run) => run.id === plan.runId))
    .toSorted((left, right) => right.ordinal - left.ordinal)
    .find((run) => run.status === "completed" && !answeredAfter(projection, run.ordinal));
  return planned?.completedAt ?? null;
}

function answeredAfter(projection: OpenPlanProjection, ordinal: number): boolean {
  const later = new Set(
    projection.runs
      .filter(
        (run) =>
          run.ordinal > ordinal && run.status !== "cancelled" && run.status !== "rolled_back",
      )
      .map((run) => run.id),
  );
  return projection.messages.some(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined &&
      message.runId !== null &&
      later.has(message.runId),
  );
}

/** What tells a plan from a question: both go out as `waiting_for_input`, which old apps know. */
export const PLAN_READY_HEADLINE = "Plan ready";

/** The thread waits for the user to answer its plan, also while a wake works beside it. */
function planAwaitsApproval(thread: ProjectThreadAwarenessV2Input["thread"]): boolean {
  return (
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan &&
    thread.settledOverride !== "settled" &&
    (thread.activityRunStatus ?? thread.status) !== "failed"
  );
}

export function projectThreadAwarenessV2(
  input: ProjectThreadAwarenessV2Input,
): AgentAwarenessState | null {
  const { environmentId, project, thread } = input;
  if (!isListedAppThread(thread, false)) return null;
  const subagentRequest = input.pendingSubagentRequest ?? null;
  const workHolds =
    input.agentsWorking === true ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);
  const asked = resolveRequestPhase(thread, subagentRequest);
  // A plan to approve is a question, so it doesn't wait for the agents.
  const planReady = asked === null && planAwaitsApproval(thread);
  const phase =
    asked ?? (planReady ? "waiting_for_input" : resolveRunPhase(thread, workHolds));
  if (phase === null) {
    return null;
  }
  // A stopped run, or a scheduled check that said nothing, has no result to announce.
  if (
    phase === "completed" &&
    (thread.latestRunStopRequested === true || thread.latestRunQuiet === true)
  ) {
    return null;
  }
  // Like a local subagent's, a linked environment's task outcome reaches the user through its parent.
  if (
    thread.promotedAt == null &&
    thread.delegatedFrom != null &&
    (phase === "completed" || phase === "failed")
  ) {
    return null;
  }
  // Resolve the phase first so live or waiting work stays visible after settlement.
  const runStatus = thread.activityRunStatus ?? thread.status;
  if (
    thread.settledOverride === "settled" &&
    (phase === "completed" ||
      phase === "failed" ||
      (phase === "running" && runStatus === "completed")) &&
    !workHolds
  ) {
    return null;
  }
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? "The agent run failed."
        : undefined;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: project.title,
    threadTitle: thread.title,
    phase,
    headline: planReady ? PLAN_READY_HEADLINE : headlineForPhase(phase),
    ...(detail === undefined ? {} : { detail }),
    modelTitle: thread.modelSelection.model,
    // Alerts are keyed by phase and time, so a plan keeps its own time while wakes touch the
    // thread. A child's request leaves the parent's own timestamp alone, so a second wait needs
    // the child's time.
    updatedAt: DateTime.formatIso(
      planReady
        ? (thread.planReadyAt ?? thread.updatedAt)
        : subagentRequest === null
          ? thread.updatedAt
          : DateTime.max(thread.updatedAt, subagentRequest.updatedAt),
    ),
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

function resolveRequestPhase(
  thread: ProjectThreadAwarenessV2Input["thread"],
  subagentRequest: SubagentRequestAwareness | null,
): AgentAwarenessPhase | null {
  if (thread.pendingRuntimeRequest?.kind === "user_input") return "waiting_for_input";
  if (
    thread.pendingRuntimeRequest !== null &&
    thread.pendingRuntimeRequest.kind !== "auth_refresh"
  ) {
    return "waiting_for_approval";
  }
  if (backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])) {
    return "waiting_for_input";
  }
  // The parent can finish its own turn while a delegated child keeps working,
  // so a child's request outranks the parent's run status.
  if (subagentRequest !== null) {
    return subagentRequest.waitsForInput === true ? "waiting_for_input" : "waiting_for_approval";
  }
  return null;
}

function resolveRunPhase(
  thread: ProjectThreadAwarenessV2Input["thread"],
  workHolds: boolean,
): AgentAwarenessPhase | null {
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return workHolds || monitorHoldsWakeCompletion(thread) ? "running" : "completed";
    case "failed":
      return "failed";
    case "idle":
    case "queued":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
  }
}

function headlineForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    case "stale":
      return "Update delayed";
  }
}
