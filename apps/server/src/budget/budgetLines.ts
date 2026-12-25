import type {
  EnvironmentId,
  ThreadBudgetAbove,
  ThreadBudgetId,
  ThreadId,
} from "@t3tools/contracts";
import { utcMinuteText as timeText } from "@t3tools/shared/threadBudgetGoOn";
import * as DateTime from "effect/DateTime";

import type { LinkedCount } from "./budgetMachines.ts";
import { sameTime } from "./budgetPolicy.ts";
import { type BudgetThread, type BudgetTree, childrenOf, threadsUnder } from "./budgetTree.ts";

export const viaOf = ({
  from,
  via,
}: Pick<ThreadBudgetAbove, "from" | "via">): ReadonlyArray<EnvironmentId> =>
  via ?? [from.environmentId];

export const isSameWay = (
  a: Pick<ThreadBudgetAbove, "from" | "via">,
  b: Pick<ThreadBudgetAbove, "from" | "via">,
) => viaOf(a).join() === viaOf(b).join();

const isSameLine = (a: ThreadBudgetAbove, b: ThreadBudgetAbove) =>
  a.id === b.id &&
  a.linkSessionId === b.linkSessionId &&
  a.from.environmentId === b.from.environmentId &&
  a.from.threadId === b.from.threadId &&
  a.title === b.title &&
  a.stopUsd === b.stopUsd &&
  isSameWay(a, b) &&
  sameTime(a.changedAt, b.changedAt) &&
  sameTime(a.startedAt, b.startedAt) &&
  sameTime(a.dueAt, b.dueAt);

export const linesAfterWrite = (
  current: ReadonlyArray<ThreadBudgetAbove>,
  {
    replaces,
    lines,
  }: {
    readonly replaces: ReadonlyArray<string>;
    readonly lines: ReadonlyArray<ThreadBudgetAbove>;
  },
): ReadonlyArray<ThreadBudgetAbove> | null => {
  const next = [
    ...current.filter(({ linkSessionId }) => !replaces.includes(linkSessionId)),
    ...lines,
  ];
  const isUnchanged =
    next.length === current.length &&
    next.every((line) => current.some((other) => isSameLine(line, other)));
  return isUnchanged ? null : next;
};

export const lineKey = ({ linkSessionId, id }: Pick<ThreadBudgetAbove, "linkSessionId" | "id">) =>
  `${linkSessionId} ${id}`;

export interface LinedThreads {
  readonly key: string;
  readonly line: ThreadBudgetAbove;
  readonly threads: ReadonlyArray<BudgetThread>;
  readonly counted: ReadonlyArray<ThreadId>;
  readonly under: ReadonlyArray<BudgetThread>;
}

const isUnderAnother = (tree: BudgetTree, threadId: ThreadId, roots: ReadonlySet<ThreadId>) => {
  const seen = new Set([threadId]);
  let next = tree.get(threadId)?.managerId ?? null;
  while (next !== null && !seen.has(next)) {
    if (roots.has(next)) return true;
    seen.add(next);
    next = tree.get(next)?.managerId ?? null;
  }
  return false;
};

export const linedThreadsOf = (tree: BudgetTree): ReadonlyArray<LinedThreads> => {
  const groups = new Map<string, { line: ThreadBudgetAbove; threads: Array<BudgetThread> }>();
  for (const thread of tree.values())
    for (const line of thread.budgetsAbove) {
      const group = groups.get(lineKey(line));
      if (group === undefined) groups.set(lineKey(line), { line, threads: [thread] });
      else {
        group.threads.push(thread);
        if (line.revision > group.line.revision) group.line = line;
      }
    }
  const children = childrenOf(tree);
  return [...groups].map(([key, { line, threads }]) => {
    const roots = new Set(threads.map(({ id }) => id));
    const under = new Map(
      [...roots]
        .flatMap((id) => threadsUnder(children, id))
        .map((thread) => [thread.id, thread] as const),
    );
    for (const id of roots) under.delete(id);
    return {
      key,
      line,
      threads,
      counted: [...roots].filter((id) => !isUnderAnother(tree, id, roots)),
      under: [...under.values()],
    };
  });
};

export interface HeldLine extends LinedThreads {
  readonly via: ReadonlyArray<EnvironmentId>;
  readonly usedUsd: number;
  readonly leftUsd: number | null;
  readonly there: LinkedCount | null;
  readonly isOutOfMoney: boolean;
  readonly isOutOfTime: boolean;
}

export const isHeldOut = ({ isOutOfMoney, isOutOfTime }: HeldLine) => isOutOfMoney || isOutOfTime;

export const heldLineOf = (
  lined: LinedThreads,
  {
    usedUsd,
    there,
    now,
  }: {
    readonly usedUsd: number;
    readonly there: LinkedCount | null;
    readonly now: DateTime.Utc;
  },
): HeldLine => {
  const { stopUsd, dueAt } = lined.line;
  return {
    ...lined,
    via: viaOf(lined.line),
    usedUsd,
    leftUsd: stopUsd === null ? null : Math.max(0, stopUsd - usedUsd),
    there,
    isOutOfMoney: stopUsd !== null && usedUsd >= stopUsd,
    isOutOfTime: dueAt !== null && DateTime.isGreaterThanOrEqualTo(now, dueAt),
  };
};

export interface BudgetFiguresHere {
  readonly via: ReadonlyArray<EnvironmentId>;
  readonly leftUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
  readonly changedAt: DateTime.Utc | undefined;
  readonly isOutOfMoney: boolean;
  readonly isOutOfTime: boolean;
}

export const withoutLoops = (
  hereId: EnvironmentId,
  held: ReadonlyArray<HeldLine>,
  own: ReadonlyMap<ThreadBudgetId, BudgetFiguresHere>,
): ReadonlyArray<HeldLine> => {
  const isLooped = ({ via }: HeldLine) => via.includes(hereId);
  const direct = held.filter((one) => !isLooped(one));
  const figuresOf = (id: ThreadBudgetId): BudgetFiguresHere | undefined => {
    const nearest = direct
      .filter(({ line }) => line.id === id)
      .toSorted((a, b) => a.via.length - b.via.length)[0];
    return (
      own.get(id) ??
      (nearest && { ...nearest, stopAt: nearest.line.dueAt, changedAt: nearest.line.changedAt })
    );
  };
  return held.flatMap((one) => {
    if (!isLooped(one)) return [one];
    const figures = figuresOf(one.line.id);
    if (figures === undefined) return [];
    const { via, leftUsd, stopAt, changedAt, isOutOfMoney, isOutOfTime } = figures;
    const line = { ...one.line, dueAt: stopAt, ...(changedAt && { changedAt }) };
    return [{ ...one, line, via, leftUsd, isOutOfMoney, isOutOfTime }];
  });
};

export const lineStopText = ({ line, isOutOfMoney, isOutOfTime }: HeldLine, title: string) => {
  const reasons = [
    ...(isOutOfMoney ? ["its budget is used up"] : []),
    ...(isOutOfTime && line.dueAt !== null ? [`it was due ${timeText(line.dueAt)}`] : []),
  ];
  return `Stopped with "${title}": ${reasons.join(" and ")}.`;
};
