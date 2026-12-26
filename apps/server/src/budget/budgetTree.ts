import type {
  EnvironmentId,
  ProviderInstanceId,
  ThreadBudget,
  ThreadBudgetAbove,
  ThreadId,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { type BudgetActor, dueOf } from "./budgetPolicy.ts";
import type { ThreadBudgetBy } from "./ThreadBudgets.ts";

export interface BudgetThread {
  readonly id: ThreadId;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly managerId: ThreadId | null;
  readonly remoteManager: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null;
  readonly linkSessionId: string | null;
  readonly linkLabel: string | null;
  readonly isLaunchedOverLink: boolean;
  readonly isArchived: boolean;
  readonly isDeleted: boolean;
  readonly isSettled: boolean;
  readonly hasTurn: boolean;
  readonly awaitsWork: boolean;
  readonly isAtWork: boolean;
  readonly budget: ThreadBudget | null;
  readonly budgetsAbove: ReadonlyArray<ThreadBudgetAbove>;
}

export type BudgetTree = ReadonlyMap<ThreadId, BudgetThread>;

export const managersOf = (
  tree: BudgetTree,
  threadId: ThreadId,
  { withDeleted = false }: { readonly withDeleted?: boolean } = {},
): ReadonlyArray<BudgetThread> => {
  const seen = new Set([threadId]);
  const managers: Array<BudgetThread> = [];
  let next = tree.get(threadId)?.managerId ?? null;
  while (next !== null && !seen.has(next)) {
    seen.add(next);
    const manager = tree.get(next);
    if (manager === undefined) break;
    if (withDeleted || !manager.isDeleted) managers.push(manager);
    next = manager.managerId;
  }
  return managers;
};

export const COUNT_AT_REST_EVERY_MS = 10 * 60_000;
const COUNT_AGAIN_AFTER_MS = 60_000;

export const countedAtRest = (
  count: { readonly uncounted: ReadonlyArray<unknown> } | null,
  now: DateTime.Utc,
) =>
  count !== null && count.uncounted.length === 0
    ? now.epochMilliseconds
    : now.epochMilliseconds - COUNT_AT_REST_EVERY_MS + COUNT_AGAIN_AFTER_MS;

export const areAtRest = (
  threads: ReadonlyArray<BudgetThread>,
  under: ReadonlyArray<BudgetThread>,
) =>
  threads.every(({ isSettled, isArchived, isDeleted }) => isSettled || isArchived || isDeleted) &&
  ![...threads, ...under].some(({ isAtWork }) => isAtWork);

export const isUnfinished = ({ isDeleted, isSettled, hasTurn, awaitsWork }: BudgetThread) =>
  !isDeleted && !isSettled && (hasTurn || awaitsWork);

export const isTopThread = (tree: BudgetTree, thread: BudgetThread) =>
  thread.remoteManager === null &&
  !thread.isLaunchedOverLink &&
  thread.budgetsAbove.length === 0 &&
  managersOf(tree, thread.id).length === 0;

export const dueAboveOf = (tree: BudgetTree, thread: BudgetThread): DateTime.Utc | null => {
  const managers = managersOf(tree, thread.id);
  return [
    ...managers.map(({ budget }) => (budget === null ? null : dueOf(budget))),
    ...[thread, ...managers].flatMap(({ budgetsAbove }) => budgetsAbove.map(({ dueAt }) => dueAt)),
  ].reduce(
    (first, dueAt) =>
      first === null || (dueAt !== null && DateTime.isLessThan(dueAt, first)) ? dueAt : first,
    null,
  );
};

export const childrenOf = (tree: BudgetTree) => {
  const children = new Map<ThreadId, Array<BudgetThread>>();
  for (const thread of tree.values()) {
    if (thread.managerId === null) continue;
    const siblings = children.get(thread.managerId);
    if (siblings === undefined) children.set(thread.managerId, [thread]);
    else siblings.push(thread);
  }
  return children;
};

export const threadsUnder = (
  children: ReadonlyMap<ThreadId, ReadonlyArray<BudgetThread>>,
  threadId: ThreadId,
): ReadonlyArray<BudgetThread> => {
  const under = new Map<ThreadId, BudgetThread>();
  const from = [threadId];
  for (const id of from)
    for (const child of children.get(id) ?? []) {
      if (child.id === threadId || under.has(child.id)) continue;
      under.set(child.id, child);
      from.push(child.id);
    }
  return [...under.values()];
};

export const actorOf = (
  by: ThreadBudgetBy,
  thread: BudgetThread,
  managers: ReadonlyArray<BudgetThread>,
  hereId: EnvironmentId,
  callerSessions: ReadonlySet<string>,
): BudgetActor => {
  if (by.type === "user") return "user";
  if (by.environmentId === undefined || by.environmentId === hereId) {
    if (by.linkSessionId !== undefined) return "other";
    if (by.threadId === thread.id) return "self";
    return managers.some(({ id }) => id === by.threadId) ? "above" : "other";
  }
  const { environmentId, threadId } = by;
  const isCaller = (place: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    place !== null && place.environmentId === environmentId && place.threadId === threadId;
  const isAbove = [thread, ...managers].some(
    ({ linkSessionId, remoteManager, budgetsAbove }) =>
      linkSessionId !== null &&
      callerSessions.has(linkSessionId) &&
      (isCaller(remoteManager) || budgetsAbove.some(({ from }) => isCaller(from))),
  );
  return isAbove ? "above" : "other";
};
