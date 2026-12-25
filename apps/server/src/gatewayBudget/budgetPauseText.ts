import {
  MessageId,
  type OrchestrationV2BudgetStop,
  type OrchestrationV2Subagent,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MESSAGE_PREFIX = "message:budget-pause:";

export interface PauseNotice {
  readonly until: string;
  readonly isStill: boolean;
}

export const budgetPauseMessageId = (
  taskId: OrchestrationV2Subagent["id"],
  firstRunId: RunId,
  notice: "first" | "still",
) => MessageId.make(`${MESSAGE_PREFIX}${taskId}:${firstRunId}:${notice}`);

export const isBudgetPauseMessage = (messageId: MessageId) => messageId.startsWith(MESSAGE_PREFIX);

export const aroundUtc = (iso: string) =>
  `${DateTime.formatIso(DateTime.makeUnsafe(iso)).slice(0, 16).replace("T", " ")} UTC`;

export const cancelIfPausedCall = (taskId: OrchestrationV2Subagent["id"]) =>
  `task_cancel ${JSON.stringify({ taskId, onlyIfPaused: true })}`;

export const pausedTaskNext = (
  taskId: OrchestrationV2Subagent["id"],
  { state, until }: OrchestrationV2BudgetStop,
) =>
  state === "checking"
    ? "A usage limit stopped it, and T3 Code is still reading whether that was the gateway's budget. You hear when it goes on or has failed. Do not wait on it or poll it."
    : `It is paused, because the gateway's budget is used up for its model. T3 Code goes on with it by itself${until === undefined ? "" : ` around ${aroundUtc(until)}`}, and its completion wakes this thread. Do not wait on it or poll it. Before you give the piece to another model, call ${cancelIfPausedCall(taskId)}.`;

export const budgetPauseText = (
  { id, title }: Pick<OrchestrationV2Subagent, "id" | "title">,
  { until, isStill }: PauseNotice,
) => {
  const task = `Delegated task ${id}${title == null ? "" : ` (${title})`}`;
  return [
    `${task} is ${isStill ? "still " : ""}paused, because the gateway's budget is used up for its model. It hasn't failed and keeps its work. T3 Code goes on with it by itself around ${aroundUtc(until)}. You hear its result as usual, so there is nothing to do.`,
    `Only if you give this piece to another model instead: first call ${cancelIfPausedCall(id)}. It answers "cancelled", and the piece is yours to give away, or "already_running", and then leave it where it is.`,
  ].join("\n");
};
