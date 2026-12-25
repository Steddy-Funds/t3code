import { MessageId, type OrchestrationV2Subagent, type RunId } from "@t3tools/contracts";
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
