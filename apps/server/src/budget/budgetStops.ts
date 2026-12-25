import type { EnvironmentId, ThreadBudgetNotice } from "@t3tools/contracts";

import type { BudgetStoppedThread } from "./BudgetPauses.ts";
import { type HeldLine, isHeldOut, lineStopText } from "./budgetLines.ts";
import { stopLine } from "./budgetText.ts";
import type { BudgetThread } from "./budgetTree.ts";

export interface BudgetStop {
  readonly at: BudgetStoppedThread;
  readonly thread: BudgetThread;
  readonly isTop: boolean;
  readonly key: string;
  readonly text: string;
  readonly notice: ThreadBudgetNotice;
}

export const pairKey = ({ threadId, budgetId }: BudgetStoppedThread) => `${budgetId} ${threadId}`;

export const stopsOf = (
  hereId: EnvironmentId,
  one: {
    readonly thread: BudgetThread;
    readonly under: ReadonlyArray<BudgetThread>;
    readonly budget: Pick<NonNullable<BudgetThread["budget"]>, "id" | "changedAt">;
    readonly parts: Pick<ThreadBudgetNotice, "money" | "due">;
  },
): ReadonlyArray<BudgetStop> =>
  [one.thread, ...one.under].map((thread) => {
    const isTop = thread.id === one.thread.id;
    const above = isTop
      ? null
      : { environmentId: hereId, threadId: one.thread.id, title: one.thread.title };
    return {
      at: { threadId: thread.id, budgetId: one.budget.id },
      thread,
      isTop,
      key: `budget-stop:${one.budget.id}:${one.budget.changedAt.epochMilliseconds}`,
      text: stopLine(one.parts, above),
      notice: { kind: "stopped", budgetId: one.budget.id, ...one.parts, above },
    };
  });

export const lineThreadsOf = ({ threads, under }: HeldLine): ReadonlyArray<BudgetThread> =>
  [...threads, ...under].filter(({ isDeleted }) => !isDeleted);

export const lineStopsOf = (held: ReadonlyArray<HeldLine>): ReadonlyArray<BudgetStop> =>
  held.filter(isHeldOut).flatMap((one) => {
    const { line, isOutOfTime } = one;
    const { dueAt } = line;
    const label = one.threads.find(({ linkLabel }) => linkLabel !== null)?.linkLabel;
    const title = line.title ?? label ?? "The thread on another machine";
    const stop = {
      key: `budget-stop:${line.id}:${line.linkSessionId}:${line.revision}`,
      text: lineStopText(one, title),
      notice: {
        kind: "stopped",
        budgetId: line.id,
        money: null,
        due: isOutOfTime && dueAt !== null ? { dueAt, stopAt: dueAt } : null,
        above: { ...line.from, title },
      },
    } as const;
    return lineThreadsOf(one).map((thread) => ({
      at: { threadId: thread.id, budgetId: line.id },
      thread,
      isTop: one.threads.some(({ id }) => id === thread.id),
      ...stop,
    }));
  });
