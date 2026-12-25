import type {
  EnvironmentId,
  ThreadBudgetAbove,
  ThreadBudgetId,
  ThreadBudgetLinkedMachine,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { sameTime } from "./budgetPolicy.ts";
import { timeText } from "./budgetText.ts";
import { type BudgetThread, type BudgetTree, childrenOf, threadsUnder } from "./budgetTree.ts";

const isSameLine = (a: ThreadBudgetAbove, b: ThreadBudgetAbove) =>
  a.id === b.id &&
  a.linkSessionId === b.linkSessionId &&
  a.from.environmentId === b.from.environmentId &&
  a.from.threadId === b.from.threadId &&
  a.title === b.title &&
  a.stopUsd === b.stopUsd &&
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
  const deleted = new Map<ThreadBudgetId, Set<ThreadId>>();
  for (const thread of tree.values())
    for (const line of thread.budgetsAbove) {
      if (thread.isDeleted) {
        deleted.set(line.id, (deleted.get(line.id) ?? new Set()).add(thread.id));
        continue;
      }
      const group = groups.get(lineKey(line));
      if (group === undefined) groups.set(lineKey(line), { line, threads: [thread] });
      else {
        group.threads.push(thread);
        if (line.revision > group.line.revision) group.line = line;
      }
    }
  const children = childrenOf(tree);
  return [...groups].map(([key, { line, threads }]) => {
    const roots = new Set([...threads.map(({ id }) => id), ...(deleted.get(line.id) ?? [])]);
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
  readonly usedUsd: number;
  readonly machines: ReadonlyArray<ThreadBudgetLinkedMachine>;
  readonly isOutOfMoney: boolean;
  readonly isOutOfTime: boolean;
}

export const isHeldOut = ({ isOutOfMoney, isOutOfTime }: HeldLine) => isOutOfMoney || isOutOfTime;

export const heldLineOf = (
  lined: LinedThreads,
  {
    usedUsd,
    machines,
    now,
  }: {
    readonly usedUsd: number;
    readonly machines: ReadonlyArray<ThreadBudgetLinkedMachine>;
    readonly now: DateTime.Utc;
  },
): HeldLine => {
  const { stopUsd, dueAt } = lined.line;
  return {
    ...lined,
    usedUsd,
    machines,
    isOutOfMoney: stopUsd !== null && usedUsd >= stopUsd,
    isOutOfTime: dueAt !== null && DateTime.isGreaterThanOrEqualTo(now, dueAt),
  };
};

export const leftOf = ({ line, usedUsd }: Pick<HeldLine, "line" | "usedUsd">) =>
  line.stopUsd === null ? null : Math.max(0, line.stopUsd - usedUsd);

export const lineStopText = ({ line, isOutOfMoney, isOutOfTime }: HeldLine, title: string) => {
  const reasons = [
    ...(isOutOfMoney ? ["its budget is used up"] : []),
    ...(isOutOfTime && line.dueAt !== null ? [`it was due ${timeText(line.dueAt)}`] : []),
  ];
  return `Stopped with "${title}": ${reasons.join(" and ")}.`;
};

export const machinesAfter = (
  before: ReadonlyArray<ThreadBudgetLinkedMachine>,
  now: ReadonlyArray<ThreadBudgetLinkedMachine>,
): ReadonlyArray<ThreadBudgetLinkedMachine> => {
  const machines = new Map<EnvironmentId, ThreadBudgetLinkedMachine>();
  for (const machine of [...before, ...now]) {
    const known = machines.get(machine.environmentId);
    if (known === undefined || known.usedUsd < machine.usedUsd)
      machines.set(machine.environmentId, machine);
  }
  return [...machines.values()];
};
