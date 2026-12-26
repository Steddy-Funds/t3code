import type {
  AuthSessionId,
  BudgetStopReason,
  EnvironmentId,
  ThreadBudgetNotice,
  ThreadId,
} from "@t3tools/contracts";

import type { BudgetStoppedThread } from "./BudgetPauses.ts";
import { type HeldLine, isHeldOut, lineStopText } from "./budgetLines.ts";
import { type SaidDue, stopLine } from "./budgetText.ts";
import { type BudgetThread, managersOf } from "./budgetTree.ts";

export interface BudgetStop {
  readonly at: BudgetStoppedThread;
  readonly reason: BudgetStopReason;
  readonly thread: BudgetThread;
  readonly isTop: boolean;
  readonly linkSessionId: AuthSessionId | null;
  readonly key: string;
  readonly textWith: (due: SaidDue | null) => string;
  readonly notice: ThreadBudgetNotice;
}

export const pairKey = ({ threadId, budgetId }: BudgetStoppedThread) => `${budgetId} ${threadId}`;

export const reasonsByPair = (
  stops: ReadonlyArray<BudgetStop>,
): ReadonlyMap<string, BudgetStopReason> =>
  new Map(
    [...Map.groupBy(stops, ({ at }) => pairKey(at))].map(([key, together]) => [
      key,
      {
        isUsedUp: together.some(({ reason }) => reason.isUsedUp),
        isPastDue: together.some(({ reason }) => reason.isPastDue),
      },
    ]),
  );

export const isSameReason = (a: BudgetStopReason, b: BudgetStopReason) =>
  a.isUsedUp === b.isUsedUp && a.isPastDue === b.isPastDue;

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
      reason: { isUsedUp: one.parts.money !== null, isPastDue: one.parts.due !== null },
      thread,
      isTop,
      linkSessionId: null,
      key: `budget-stop:${one.budget.id}:${one.budget.changedAt.epochMilliseconds}`,
      textWith: (due) => stopLine({ ...one.parts, due }, above),
      notice: { kind: "stopped", budgetId: one.budget.id, ...one.parts, above },
    };
  });

export const lineThreadsOf = ({ threads, under }: HeldLine): ReadonlyArray<BudgetThread> =>
  [...threads, ...under].filter(({ isDeleted }) => !isDeleted);

const isShown = ({ isDeleted, isArchived, isSettled }: BudgetThread) =>
  !isDeleted && !isArchived && !isSettled;

const isTopIn = ({ threads, under }: HeldLine) => {
  const lined = new Set(threads.map(({ id }) => id));
  const together = new Map([...threads, ...under].map((thread) => [thread.id, thread]));
  return (thread: BudgetThread) =>
    lined.has(thread.id) || !managersOf(together, thread.id).some(isShown);
};

export const lineStopsOf = (held: ReadonlyArray<HeldLine>): ReadonlyArray<BudgetStop> =>
  held.filter(isHeldOut).flatMap((one) => {
    const { line, isOutOfMoney, isOutOfTime } = one;
    const { dueAt } = line;
    const label = one.threads.find(({ linkLabel }) => linkLabel !== null)?.linkLabel;
    const title = line.title ?? label ?? "The thread on another machine";
    const stop = {
      reason: { isUsedUp: isOutOfMoney, isPastDue: isOutOfTime },
      linkSessionId: line.linkSessionId,
      key: `budget-stop:${line.id}:${line.linkSessionId}:${line.revision}`,
      textWith: (due: SaidDue | null) => lineStopText(one, title, due),
      notice: {
        kind: "stopped",
        budgetId: line.id,
        money: null,
        due: isOutOfTime && dueAt !== null ? { dueAt, stopAt: dueAt } : null,
        above: { ...line.from, title },
      },
    } as const;
    const isTop = isTopIn(one);
    return lineThreadsOf(one).map((thread) => ({
      at: { threadId: thread.id, budgetId: line.id },
      thread,
      isTop: isTop(thread),
      ...stop,
    }));
  });

export const stoppedThreadsByLink = (
  stops: ReadonlyArray<BudgetStop>,
  isHeldByLoad: (threadId: ThreadId) => boolean,
): ReadonlyMap<AuthSessionId, number> => {
  const counts = new Map<AuthSessionId, number>();
  for (const [threadId, together] of Map.groupBy(stops, ({ thread }) => thread.id)) {
    const isShown = together.some(
      ({ isTop, thread }) => isTop && !thread.isArchived && !thread.isSettled,
    );
    const isHeldHere =
      isHeldByLoad(threadId) || together.some(({ linkSessionId }) => linkSessionId === null);
    if (!isShown || isHeldHere) continue;
    for (const linkSessionId of new Set(together.flatMap((stop) => stop.linkSessionId ?? [])))
      counts.set(linkSessionId, (counts.get(linkSessionId) ?? 0) + 1);
  }
  return counts;
};
