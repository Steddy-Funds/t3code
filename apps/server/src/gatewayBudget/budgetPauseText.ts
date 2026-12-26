import {
  MessageId,
  type OrchestrationV2BudgetStop,
  type OrchestrationV2Subagent,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MESSAGE_PREFIX = "message:budget-pause:";

export type NoticeKind = "first" | "still";

export interface PausedTask {
  readonly task: Pick<OrchestrationV2Subagent, "id" | "title">;
  readonly until: string;
}

export const budgetPauseMessageId = (
  kind: NoticeKind,
  taskId: OrchestrationV2Subagent["id"],
  firstRunId: RunId,
  untilMs: number,
) => MessageId.make(`${MESSAGE_PREFIX}${kind}:${untilMs}:${taskId}:${firstRunId}`);

export const timeGivenIn = (messageId: MessageId) =>
  Number(messageId.slice(MESSAGE_PREFIX.length).split(":")[1]);

export const isBudgetPauseMessage = (messageId: MessageId, kind?: NoticeKind) =>
  messageId.startsWith(kind === undefined ? MESSAGE_PREFIX : `${MESSAGE_PREFIX}${kind}:`);

const aroundUtc = (iso: string) =>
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

const named = ({ id, title }: PausedTask["task"]) => `${id}${title == null ? "" : ` (${title})`}`;

export const budgetPauseText = (paused: ReadonlyArray<PausedTask>, kind: NoticeKind) => {
  const still = kind === "still" ? "still " : "";
  const answers =
    'It answers "cancelled", and the piece is yours to give away, or "already_running", and then leave it where it is.';
  const [only] = paused;
  if (only !== undefined && paused.length === 1)
    return [
      `Delegated task ${named(only.task)} is ${still}paused, because the gateway's budget is used up for its model. It hasn't failed and keeps its work. T3 Code goes on with it by itself around ${aroundUtc(only.until)}. You hear its result as usual, so there is nothing to do.`,
      `Only if you give this piece to another model instead: first call ${cancelIfPausedCall(only.task.id)}. ${answers}`,
    ].join("\n");
  return [
    `${paused.length} delegated tasks are ${still}paused, because the gateway's budget is used up for their model. They haven't failed and keep their work. T3 Code goes on with each by itself around its time below. You hear their results as usual, so there is nothing to do.`,
    ...paused.map(
      ({ task, until }) =>
        `- ${named(task)}: around ${aroundUtc(until)}. To take it back: ${cancelIfPausedCall(task.id)}`,
    ),
    `Only if you give one of these pieces to another model instead: first make its call above. ${answers}`,
  ].join("\n");
};
