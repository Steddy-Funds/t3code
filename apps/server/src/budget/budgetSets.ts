import {
  type EnvironmentId,
  MAX_BUDGET_LINES,
  type ThreadBudget,
  type ThreadBudgetId,
  type ThreadBudgetLine,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { type HeldLine, isSameWay } from "./budgetLines.ts";
import type { LinkedCount } from "./budgetMachines.ts";
import { type BudgetStanding, sameTime } from "./budgetPolicy.ts";
import { type BudgetThread, type BudgetTree, childrenOf, threadsUnder } from "./budgetTree.ts";

const RESEND_SHARE = 0.1;
const SMALLEST_USD = 1e-6;
const MAX_THREADS_IN_A_SET = 10_000;

export interface BudgetOver {
  readonly id: ThreadBudgetId;
  readonly from: ThreadBudgetLine["from"];
  readonly title: string | null;
  readonly startedAt: DateTime.Utc;
  readonly leftUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
  readonly via: ReadonlyArray<EnvironmentId>;
  readonly changedAt: DateTime.Utc | undefined;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly there: LinkedCount | null;
}

export interface RemoteThread {
  readonly parentId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface WantedLine extends Omit<BudgetOver, "there"> {
  readonly usedUsd: ReadonlyMap<ThreadId, number>;
}

export type WantedLines = ReadonlyMap<ThreadBudgetId, WantedLine>;

export type SentLines = ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadBudgetLine>>;

const smaller = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

const earlier = (a: DateTime.Utc | null, b: DateTime.Utc | null) =>
  a === null ? b : b === null ? a : DateTime.min(a, b);

const threadsThere = (
  { id, threadIds, there }: BudgetOver,
  remotesOf: ReadonlyMap<ThreadId, ReadonlyArray<RemoteThread>>,
  sent: SentLines,
) => {
  const keptWhileSilent = [...sent].flatMap(([environmentId, lines]) =>
    there === null || there.uncounted.some((one) => one.environmentId === environmentId)
      ? lines
          .filter((line) => line.id === id)
          .flatMap((line) => line.threadIds.map((threadId) => ({ environmentId, threadId })))
      : [],
  );
  return Map.groupBy(
    [
      ...threadIds.flatMap((threadId) => remotesOf.get(threadId) ?? []),
      ...(there?.roots ?? []),
      ...keptWhileSilent,
    ],
    ({ environmentId }) => environmentId,
  );
};

const nearerTo = (
  target: EnvironmentId,
  a: Omit<BudgetOver, "there">,
  b: Omit<BudgetOver, "there"> | undefined,
) => {
  if (b === undefined) return a;
  const [aLoops, bLoops] = [a, b].map(({ via }) => via.includes(target));
  if (aLoops !== bLoops) return aLoops ? b : a;
  return b.via.length <= a.via.length ? b : a;
};

export const linesByMachine = (
  overs: ReadonlyArray<BudgetOver>,
  remotes: ReadonlyArray<RemoteThread>,
  sent: SentLines,
): ReadonlyMap<EnvironmentId, WantedLines> => {
  const remotesOf = Map.groupBy(remotes, ({ parentId }) => parentId);
  const machines = new Map<EnvironmentId, Map<ThreadBudgetId, WantedLine>>();
  for (const { there, ...over } of overs) {
    if (over.leftUsd === null && over.stopAt === null) continue;
    for (const [environmentId, threads] of threadsThere({ ...over, there }, remotesOf, sent)) {
      const lines = machines.get(environmentId) ?? new Map<ThreadBudgetId, WantedLine>();
      machines.set(environmentId, lines);
      const same = lines.get(over.id);
      const usedUsd = new Map(same?.usedUsd);
      for (const root of there?.roots ?? [])
        if (root.environmentId === environmentId)
          usedUsd.set(root.threadId, Math.max(root.costUsd, usedUsd.get(root.threadId) ?? 0));
      const threadIds = new Set([
        ...(same?.threadIds ?? []),
        ...threads.map(({ threadId }) => threadId),
      ]);
      lines.set(over.id, {
        ...nearerTo(environmentId, over, same),
        threadIds: [...threadIds].sort(),
        usedUsd,
      });
    }
  }
  return machines;
};

export const isOver = (
  { leftUsd, stopAt }: Pick<BudgetOver, "leftUsd" | "stopAt">,
  now: DateTime.Utc,
) =>
  (leftUsd !== null && leftUsd <= 0) ||
  (stopAt !== null && DateTime.isLessThanOrEqualTo(stopAt, now));

export const lineOf = (
  { id, from, title, startedAt, leftUsd, stopAt, via, changedAt, threadIds }: WantedLine,
  usedThereUsd: number,
): ThreadBudgetLine => ({
  id,
  from,
  title,
  startedAt,
  stopUsd: leftUsd === null ? null : leftUsd <= 0 ? 0 : usedThereUsd + leftUsd,
  dueAt: stopAt,
  via,
  ...(changedAt && { changedAt }),
  threadIds,
});

export const linesThatFit = (
  lines: ReadonlyArray<ThreadBudgetLine>,
  wanted: WantedLines,
): ReadonlyArray<ThreadBudgetLine> => {
  const threadsIn = (some: ReadonlyArray<ThreadBudgetLine>) =>
    some.reduce((sum, { threadIds }) => sum + threadIds.length, 0);
  if (lines.length <= MAX_BUDGET_LINES && threadsIn(lines) <= MAX_THREADS_IN_A_SET) return lines;
  const leftOf = ({ id }: ThreadBudgetLine) => wanted.get(id)?.leftUsd ?? Infinity;
  const endOf = ({ dueAt }: ThreadBudgetLine) => dueAt?.epochMilliseconds ?? Infinity;
  const isBefore = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
  const nearestStopFirst = lines.toSorted(
    (a, b) => isBefore(leftOf(a), leftOf(b)) || isBefore(endOf(a), endOf(b)),
  );
  let room = MAX_THREADS_IN_A_SET;
  return nearestStopFirst.slice(0, MAX_BUDGET_LINES).flatMap((line) => {
    const threadIds = line.threadIds.slice(0, room);
    room -= threadIds.length;
    return threadIds.length === 0 ? [] : [{ ...line, threadIds }];
  });
};

const movedStop = (sent: number | null, next: number | null, leftUsd: number | null) => {
  if (sent === null || next === null) return sent !== next;
  const moved = Math.abs(sent - next);
  return moved > SMALLEST_USD && moved >= Math.max(0, leftUsd ?? 0) * RESEND_SHARE;
};

export const isAnotherSet = (
  sent: ReadonlyArray<ThreadBudgetLine>,
  next: ReadonlyArray<ThreadBudgetLine>,
  wanted: WantedLines,
) => {
  if (sent.length !== next.length) return true;
  const before = new Map(sent.map((line) => [line.id, line]));
  return next.some((line) => {
    const known = before.get(line.id);
    return (
      known === undefined ||
      known.title !== line.title ||
      !isSameWay(known, line) ||
      !sameTime(known.changedAt, line.changedAt) ||
      !sameTime(known.dueAt, line.dueAt) ||
      movedStop(known.stopUsd, line.stopUsd, wanted.get(line.id)?.leftUsd ?? null) ||
      known.threadIds.length !== line.threadIds.length ||
      known.threadIds.some((id, index) => id !== line.threadIds[index])
    );
  });
};

export const leftUsdOf = ({
  stopUsd,
  usedUsd,
}: Pick<BudgetStanding, "usedUsd" | "stopUsd">): number | null =>
  stopUsd === null ? null : Math.max(0, stopUsd - usedUsd);

export const oversOf = (
  hereId: EnvironmentId,
  tree: BudgetTree,
  budgets: ReadonlyArray<{
    readonly thread: BudgetThread;
    readonly budget: ThreadBudget;
    readonly there: LinkedCount | null;
    readonly standing: Pick<BudgetStanding, "usedUsd" | "stopUsd" | "stopAt">;
  }>,
  held: ReadonlyArray<HeldLine>,
): ReadonlyArray<BudgetOver> => {
  const children = childrenOf(tree);
  const withUnder = (threadId: ThreadId) => [
    threadId,
    ...threadsUnder(children, threadId).map(({ id }) => id),
  ];
  return [
    ...budgets.map(({ thread, budget, there, standing }) => ({
      id: budget.id,
      from: { environmentId: hereId, threadId: thread.id },
      title: thread.title,
      startedAt: budget.startedAt,
      leftUsd: leftUsdOf(standing),
      stopAt: standing.stopAt,
      via: [hereId],
      changedAt: budget.changedAt,
      threadIds: withUnder(thread.id),
      there,
    })),
    ...held.map((one) => ({
      id: one.line.id,
      from: one.line.from,
      title: one.line.title,
      startedAt: one.line.startedAt,
      leftUsd: one.leftUsd,
      stopAt: one.line.dueAt,
      via: [...one.via, hereId],
      changedAt: one.line.changedAt,
      threadIds: [
        ...new Set([...one.threads, ...one.under].map(({ id }) => id).concat(one.counted)),
      ],
      there: one.there,
    })),
  ];
};

export interface ThreadStop {
  readonly stopUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
}

export const stopsByThread = (overs: ReadonlyArray<BudgetOver>) => {
  const stops = new Map<ThreadId, ThreadStop>();
  for (const { threadIds, leftUsd, stopAt } of overs) {
    if (leftUsd === null && stopAt === null) continue;
    for (const threadId of threadIds) {
      const before = stops.get(threadId);
      stops.set(threadId, {
        stopUsd: smaller(leftUsd, before?.stopUsd ?? null),
        stopAt: earlier(stopAt, before?.stopAt ?? null),
      });
    }
  }
  return stops;
};
