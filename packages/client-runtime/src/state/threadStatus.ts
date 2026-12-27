import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { unseenBudgetAlert } from "@t3tools/shared/threadBudgetAlert";
import type { OrchestrationV2BudgetStop } from "@t3tools/contracts";
import { type M, msg } from "gt-i18n";
import { runsUnderStop, stopHoldsCompletion } from "./stoppedAgents.ts";
import { type BudgetedThread, budgetStopCause } from "./threadBudgetStop.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "paused"
  | "checking"
  | "stopped"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?:
    | (Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest" | "budgetStop"> &
        BudgetedThread &
        Partial<Pick<EnvironmentThreadShell["source"], "lastVisitedAt" | "settledOverride">>)
    | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?:
    | Pick<
        EnvironmentThreadShell["source"],
        "latestRunQuiet" | "pause" | "pendingBackgroundTasks" | "fired"
      >
    | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  // A scheduled check that said nothing has no result to mark Done.
  if (thread.source?.fired !== undefined || thread.source?.latestRunQuiet === true) return false;
  if (thread.source !== undefined && stopHoldsCompletion(thread.source)) return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest?.kind !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest?.kind === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest?.kind === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  const budgetStop = thread.source?.budgetStop?.state;
  if (budgetStop === "paused" || budgetStop === "checking") return budgetStop;
  if (
    thread.source &&
    budgetStopCause(thread.source)?.by === "own" &&
    !runsUnderStop(thread.runtime)
  ) {
    return "stopped";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ? "waiting" : "ready";
}

export function budgetPauseNotice(
  budgetStop: OrchestrationV2BudgetStop | undefined,
  time: string | null,
  resolve: M,
): string | null {
  switch (budgetStop?.state) {
    case "paused":
      return time === null
        ? resolve(msg("Paused, budget opens soon"))
        : resolve(msg`Paused, budget opens around ${{ time }}`);
    case "checking":
      return resolve(msg("Stopped, checking why"));
    default:
      return null;
  }
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread)
    ? status
    : backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
      ? "waiting"
      : "ready";
}

export function hasUnseenBudgetAlert({ source }: Pick<ThreadListStatusInput, "source">): boolean {
  if (source === undefined) return false;
  const { budget, lastVisitedAt, settledOverride = null } = source;
  return unseenBudgetAlert({ budget, lastVisitedAt, settledOverride }) !== null;
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
  readonly hasUnseenAlert?: boolean;
}): boolean {
  if (
    input.hasUnseenAlert === true ||
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (["preparing", "working", "waiting", "paused", "checking"].includes(input.status)) {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
