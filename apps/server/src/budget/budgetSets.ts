import type {
  EnvironmentId,
  ThreadBudget,
  ThreadBudgetId,
  ThreadBudgetLine,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { type HeldLine, leftOf } from "./budgetLines.ts";
import type { MachineCosts } from "./budgetMachines.ts";
import { type BudgetStanding, sameTime } from "./budgetPolicy.ts";
import { type BudgetThread, type BudgetTree, childrenOf, threadsUnder } from "./budgetTree.ts";

const RESEND_SHARE = 0.1;
const SMALLEST_USD = 1e-6;

export interface BudgetOver {
  readonly id: ThreadBudgetId;
  readonly from: ThreadBudgetLine["from"];
  readonly title: string | null;
  readonly startedAt: DateTime.Utc;
  readonly leftUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly machines: MachineCosts;
}

export interface RemoteThread {
  readonly parentId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export type WantedLines = ReadonlyMap<ThreadBudgetId, BudgetOver>;

const smaller = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

const earlier = (a: DateTime.Utc | null, b: DateTime.Utc | null) =>
  a === null ? b : b === null ? a : DateTime.min(a, b);

export const linesByMachine = (
  overs: ReadonlyArray<BudgetOver>,
  remotes: ReadonlyArray<RemoteThread>,
): ReadonlyMap<EnvironmentId, WantedLines> => {
  const byParent = Map.groupBy(remotes, ({ parentId }) => parentId);
  const machines = new Map<EnvironmentId, Map<ThreadBudgetId, BudgetOver>>();
  for (const over of overs) {
    if (over.leftUsd === null && over.stopAt === null) continue;
    const there = Map.groupBy(
      over.threadIds.flatMap((id) => byParent.get(id) ?? []),
      ({ environmentId }) => environmentId,
    );
    for (const [environmentId, threads] of there) {
      const lines = machines.get(environmentId) ?? new Map<ThreadBudgetId, BudgetOver>();
      machines.set(environmentId, lines);
      const same = lines.get(over.id);
      const threadIds = new Set([
        ...(same?.threadIds ?? []),
        ...threads.map(({ threadId }) => threadId),
      ]);
      lines.set(over.id, {
        ...(same ?? over),
        leftUsd: smaller(over.leftUsd, same?.leftUsd ?? null),
        stopAt: earlier(over.stopAt, same?.stopAt ?? null),
        threadIds: [...threadIds].sort(),
      });
    }
  }
  return machines;
};

export const isOver = ({ leftUsd, stopAt }: BudgetOver, now: DateTime.Utc) =>
  (leftUsd !== null && leftUsd <= 0) ||
  (stopAt !== null && DateTime.isLessThanOrEqualTo(stopAt, now));

export const lineOf = (
  { id, from, title, startedAt, leftUsd, stopAt, threadIds }: BudgetOver,
  usedThereUsd: number,
): ThreadBudgetLine => ({
  id,
  from,
  title,
  startedAt,
  stopUsd: leftUsd === null ? null : leftUsd <= 0 ? 0 : usedThereUsd + leftUsd,
  dueAt: stopAt,
  threadIds,
});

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
      !sameTime(known.dueAt, line.dueAt) ||
      movedStop(known.stopUsd, line.stopUsd, wanted.get(line.id)?.leftUsd ?? null) ||
      known.threadIds.length !== line.threadIds.length ||
      known.threadIds.some((id, index) => id !== line.threadIds[index])
    );
  });
};

export const oversOf = (
  hereId: EnvironmentId,
  tree: BudgetTree,
  budgets: ReadonlyArray<{
    readonly thread: BudgetThread;
    readonly budget: ThreadBudget;
    readonly machines: MachineCosts;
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
    ...budgets.map(({ thread, budget, machines, standing }) => ({
      id: budget.id,
      from: { environmentId: hereId, threadId: thread.id },
      title: thread.title,
      startedAt: budget.startedAt,
      leftUsd: standing.stopUsd === null ? null : Math.max(0, standing.stopUsd - standing.usedUsd),
      stopAt: standing.stopAt,
      threadIds: withUnder(thread.id),
      machines,
    })),
    ...held.map((one) => ({
      id: one.line.id,
      from: one.line.from,
      title: one.line.title,
      startedAt: one.line.startedAt,
      leftUsd: leftOf(one),
      stopAt: one.line.dueAt,
      threadIds: [
        ...new Set([...one.threads, ...one.under].map(({ id }) => id).concat(one.counted)),
      ],
      machines: one.machines,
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
