import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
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
  | "agentsWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestRunQuiet"> | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  // A scheduled check that said nothing has no result to mark Done.
  if (thread.source?.latestRunQuiet === true) return false;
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
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return holdsCompletion(thread) ? "waiting" : "ready";
}

/** A finished thread is not done while its agents, their agents, or work it awaits still run. */
function holdsCompletion(
  thread: Pick<ThreadListStatusInput, "agentsWorking" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.agentsWorking === true ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  );
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  const seenFailure =
    status === "failed" && thread.latestRun?.status === "failed" && !hasUnseenRunFailure(thread);
  if (status !== "ready" && !seenFailure) return status;
  return holdsCompletion(thread) ? "waiting" : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
