import { mSource, msg } from "gt-i18n";
import { type M as MFunctionType, plural, part } from "gt-i18n";
import {
  isOrchestrationV2WorkActive,
  isStoppedByBudget,
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure } from "./models.ts";
import { runsUnderStop, workingBackgroundTasks, type MaybeStopped } from "./stoppedAgents.ts";
import { type BudgetedThread, budgetStopCause, stopReason } from "./threadBudgetStop.ts";

export type ThreadRelationshipKind = "parent" | "fork" | "subagent" | "transfer";

/** A settled thread whose own subagents still run: a kind of working, not done. */
export const AWAITING_CHILDREN_STATUS = "awaiting_children";

type ThreadStatusSource = BudgetedThread & {
  readonly activityRunStatus?: string | null | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<{ readonly kind: string }> | undefined;
};

export function threadAwaitsChildren(thread: ThreadStatusSource | null | undefined): boolean {
  return (
    thread != null &&
    workingBackgroundTasks(thread, thread.pendingBackgroundTasks).some(
      (task) => task.kind === "subagent",
    )
  );
}

export type ThreadWaitReason = "agents" | "pull_request" | "background";

/** What a waiting thread waits on, so a list row can say more than "Waiting". */
export function resolveThreadWait(
  thread: {
    readonly blockedOnThreadWait?: boolean | undefined;
    readonly pendingBackgroundTasks?:
      | ReadonlyArray<{ readonly kind: string; readonly taskId: string }>
      | undefined;
  },
  resolve: MFunctionType = mSource,
): { readonly reason: ThreadWaitReason; readonly label: string } {
  const tasks = thread.pendingBackgroundTasks ?? [];
  const agents = tasks.filter((task) => task.kind === "subagent").length;
  // A blocking delegate or t3_thread_wait holds an active run, which lists no tasks.
  if (agents > 0 || thread.blockedOnThreadWait === true) {
    return {
      reason: "agents",
      label:
        agents === 0
          ? resolve(msg({ context: "waiting on agents" })`Agents`)
          : resolve(
              msg`${plural({ count: agents }, { one: part`${{ count: agents }} agent`, other: part`${{ count: agents }} agents` })}`,
            ),
    };
  }
  const pullRequests = tasks.filter(isPullRequestWatchTask).length;
  if (pullRequests > 0) {
    return {
      reason: "pull_request",
      label:
        pullRequests === 1
          ? resolve(msg({ context: "waiting on one pull request" })`PR`)
          : resolve(
              msg`${plural({ count: pullRequests }, { one: part`${{ count: pullRequests }} PR`, other: part`${{ count: pullRequests }} PRs` })}`,
            ),
    };
  }
  return {
    reason: "background",
    label: resolve(msg({ context: "thread waiting on background work" })`Waiting`),
  };
}

export interface AgentTreeNode {
  readonly key: string;
  readonly thread: MaybeStopped & {
    readonly id: string;
    readonly activityRunStatus?: string | null | undefined;
    readonly blockedOnThreadWait?: boolean | undefined;
    readonly pendingBackgroundTasks?:
      | ReadonlyArray<{ readonly kind: string; readonly childThreadId?: string | undefined }>
      | undefined;
    /** Set while a run holds its subagents, when they are not listed as background tasks. */
    readonly runningSubagentCount?: number | undefined;
  };
}

export interface AgentTree<Node> {
  /** Null for a pending subagent whose thread is not known yet. */
  readonly node: Node | null;
  /** Counts as a live agent itself. */
  readonly working: boolean;
  /** Live agents in this subtree. */
  readonly live: number;
  /** Agents in this subtree, idle ones included. */
  readonly size: number;
  readonly children: ReadonlyArray<AgentTree<Node>>;
}

/**
 * A thread's agent lineage, grandchildren included. A thread works while its run does,
 * unless it only waits on its children. A child its parent still waits on works even
 * between its runs, and a pending subagent with no known thread works as one agent.
 */
export function buildAgentTree<Node extends AgentTreeNode>(
  root: Node,
  childrenOf: (node: Node) => ReadonlyArray<Node>,
): AgentTree<Node> {
  const seen = new Set<string>([root.key]);
  const build = (node: Node, awaited: boolean): AgentTree<Node> => {
    const { thread } = node;
    const children = childrenOf(node).filter((child) => !seen.has(child.key));
    for (const child of children) seen.add(child.key);
    const childIds = new Set(children.map((child) => child.thread.id));
    const awaitedChildIds = new Set<string>();
    const subtrees: AgentTree<Node>[] = [];
    for (const task of workingBackgroundTasks(thread, thread.pendingBackgroundTasks)) {
      if (task.kind !== "subagent") continue;
      if (task.childThreadId !== undefined && childIds.has(task.childThreadId)) {
        awaitedChildIds.add(task.childThreadId);
      } else {
        subtrees.push({ node: null, working: true, live: 1, size: 1, children: [] });
      }
    }
    for (const child of children) {
      subtrees.push(build(child, awaitedChildIds.has(child.thread.id)));
    }
    const runActive =
      thread.activityRunStatus === "preparing" ||
      thread.activityRunStatus === "starting" ||
      thread.activityRunStatus === "running";
    if (runActive && !isStoppedByBudget(thread)) {
      const known = subtrees.filter((subtree) => subtree.live > 0).length;
      for (let missing = (thread.runningSubagentCount ?? 0) - known; missing > 0; missing -= 1) {
        subtrees.push({ node: null, working: true, live: 1, size: 1, children: [] });
      }
    }
    const below = subtrees.reduce((sum, subtree) => sum + subtree.live, 0);
    const running = runActive && thread.blockedOnThreadWait !== true;
    const working = running || (awaited && below === 0);
    return {
      node,
      working,
      live: below + (working ? 1 : 0),
      size: 1 + subtrees.reduce((sum, subtree) => sum + subtree.size, 0),
      children: subtrees,
    };
  };
  return build(root, false);
}

export interface LineageAgentRow<Node> {
  readonly key: string;
  readonly depth: number;
  /** Null for a pending subagent whose thread is not known yet. */
  readonly node: Node | null;
  readonly working: boolean;
}

/**
 * Flattens an agent tree in depth-first order. Active scope keeps descendants that are live
 * or still winding down a recent burn rate; lineage scope keeps every descendant.
 */
export function flattenAgentTree<Node extends { readonly key: string }>(
  tree: AgentTree<Node>,
  scope: "active" | "lineage",
  burnRates: ReadonlyMap<string, number>,
): ReadonlyArray<LineageAgentRow<Node>> {
  const rows: LineageAgentRow<Node>[] = [];
  const visit = (subtree: AgentTree<Node>, depth: number, parentKey: string, index: number) => {
    const key = subtree.node?.key ?? `${parentKey}:pending:${index}`;
    rows.push({
      key,
      depth,
      node: subtree.node,
      working: subtree.working,
    });
    const children =
      scope === "lineage"
        ? subtree.children
        : subtree.children.filter(
            (child) =>
              child.live > 0 || (child.node !== null && (burnRates.get(child.node.key) ?? 0) > 0),
          );
    children.forEach((child, childIndex) => {
      visit(child, depth + 1, key, childIndex);
    });
  };
  visit(tree, 0, "root", 0);
  return rows;
}

function budgetStopStatus(thread: ThreadStatusSource): string | null {
  const stop = budgetStopCause(thread);
  if (stop === null || runsUnderStop({ status: thread.activityRunStatus })) return null;
  if (stop.by === "own" && thread.budget) return stopReason(thread.budget);
  const isCutFromItsAgents = thread.pendingBackgroundTasks?.some(({ kind }) => kind === "subagent");
  return isCutFromItsAgents ? "interrupted" : null;
}

function shellRelationshipStatus(thread: ThreadStatusSource, settled: string | null) {
  return (
    budgetStopStatus(thread) ??
    thread.activityRunStatus ??
    (threadAwaitsChildren(thread) ? AWAITING_CHILDREN_STATUS : settled)
  );
}

export interface ThreadRelationshipNode {
  readonly threadId: ThreadId;
  readonly thread: OrchestrationV2ThreadShell | null;
  readonly missing: boolean;
}

export interface ThreadRelationshipEdge {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly kind: ThreadRelationshipKind;
  readonly status: string | null;
}

export interface ThreadRelationshipGraph {
  readonly nodes: ReadonlyMap<ThreadId, ThreadRelationshipNode>;
  readonly edges: ReadonlyArray<ThreadRelationshipEdge>;
}

export interface ThreadRelationshipWalkRow {
  readonly threadId: ThreadId;
  readonly fromThreadId: ThreadId;
  readonly depth: number;
  readonly edge: ThreadRelationshipEdge;
}

export function resolveMergeBackTargetThreadId(
  projection: Pick<ThreadStructure, "thread"> | null,
): ThreadId | null {
  if (projection?.thread.lineage.relationshipToParent !== "fork") return null;
  return projection.thread.forkedFrom?.type === "run"
    ? projection.thread.forkedFrom.threadId
    : projection.thread.lineage.parentThreadId;
}

function edgeKey(edge: ThreadRelationshipEdge): string {
  return `${edge.sourceThreadId}\u001f${edge.targetThreadId}\u001f${edge.kind}`;
}

export function selectLatestSubagentsByChildThread<
  Subagent extends {
    readonly childThreadId: ThreadId | null;
    readonly status: Parameters<typeof isOrchestrationV2WorkActive>[0];
    readonly startedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  },
>(subagents: ReadonlyArray<Subagent>): Map<ThreadId, Subagent> {
  // A queued follow-up is stamped startedAt while still pending; only its status says it waits.
  const isRunning = (subagent: Subagent) =>
    subagent.status !== "pending" && isOrchestrationV2WorkActive(subagent.status);
  const orderMs = (subagent: Subagent) =>
    DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
  const latestByChildId = new Map<ThreadId, Subagent>();
  for (const subagent of subagents) {
    if (subagent.childThreadId === null) continue;
    const previous = latestByChildId.get(subagent.childThreadId);
    if (previous === undefined) {
      latestByChildId.set(subagent.childThreadId, subagent);
      continue;
    }
    const previousRunning = isRunning(previous);
    const nextRunning = isRunning(subagent);
    if (previousRunning && !nextRunning) continue;
    if ((!previousRunning && nextRunning) || orderMs(subagent) >= orderMs(previous)) {
      latestByChildId.set(subagent.childThreadId, subagent);
    }
  }
  return latestByChildId;
}

export function deriveThreadRelationshipGraph(input: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projection: ThreadStructure | null;
}): ThreadRelationshipGraph {
  const threadsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const thread of input.threads) {
    // Callers order shells from most to least authoritative. In particular,
    // live shells precede archived snapshots, which may still contain a stale
    // copy during archive refresh.
    if (!threadsById.has(thread.id)) {
      threadsById.set(thread.id, thread);
    }
  }
  const threads = [...threadsById.values()];
  const nodes = new Map<ThreadId, ThreadRelationshipNode>(
    threads.map((thread) => [thread.id, { threadId: thread.id, thread, missing: false }]),
  );
  const edgesByKey = new Map<string, ThreadRelationshipEdge>();
  const ensureNode = (threadId: ThreadId) => {
    if (!nodes.has(threadId)) {
      nodes.set(threadId, { threadId, thread: null, missing: true });
    }
  };
  const addEdge = (edge: ThreadRelationshipEdge) => {
    ensureNode(edge.sourceThreadId);
    ensureNode(edge.targetThreadId);
    edgesByKey.set(
      edgeKey(edge),
      edge.kind === "subagent" && edge.status === "rolled_back"
        ? { ...edge, status: "interrupted" }
        : edge,
    );
  };

  const selectedThread = input.projection?.thread;
  const lineageThreads =
    selectedThread !== undefined && !threadsById.has(selectedThread.id)
      ? [...threads, { ...selectedThread, activityRunStatus: null, status: null }]
      : threads;
  for (const thread of lineageThreads) {
    const parentThreadId =
      thread.forkedFrom?.type === "run"
        ? thread.forkedFrom.threadId
        : thread.lineage.parentThreadId;
    if (parentThreadId === null) continue;
    addEdge({
      sourceThreadId: parentThreadId,
      targetThreadId: thread.id,
      kind: thread.lineage.relationshipToParent === "subagent" ? "subagent" : "fork",
      status: shellRelationshipStatus(thread, thread.status),
    });
  }

  if (input.projection !== null) {
    const ownerThreadId = input.projection.thread.id;
    const latestByChildId = selectLatestSubagentsByChildThread(input.projection.subagents);
    for (const [childThreadId, subagent] of latestByChildId) {
      const child = threadsById.get(childThreadId);
      addEdge({
        sourceThreadId: ownerThreadId,
        targetThreadId: childThreadId,
        kind: "subagent",
        status:
          child === undefined
            ? orchestrationV2SubagentDisplayStatus(subagent)
            : shellRelationshipStatus(
                child,
                child.latestRunId != null && !isOrchestrationV2WorkActive(subagent.status)
                  ? child.status
                  : orchestrationV2SubagentDisplayStatus(subagent),
              ),
      });
    }
    for (const transfer of input.projection.contextTransfers) {
      if (transfer.sourceThreadId === transfer.targetThreadId) continue;
      addEdge({
        sourceThreadId: transfer.sourceThreadId,
        targetThreadId: transfer.targetThreadId,
        kind: "transfer",
        // A fork's transfer stays pending until the fork's first turn starts, so the fork is idle, not queued.
        status:
          transfer.type === "fork" && transfer.status === "pending" ? "idle" : transfer.status,
      });
    }
  }

  return { nodes, edges: [...edgesByKey.values()] };
}

export function immediateThreadRelationships(
  graph: ThreadRelationshipGraph,
  threadId: ThreadId,
): ReadonlyArray<ThreadRelationshipWalkRow> {
  const visited = new Set<ThreadId>();
  const rows: ThreadRelationshipWalkRow[] = [];

  for (const edge of graph.edges) {
    const relatedId =
      edge.sourceThreadId === threadId
        ? edge.targetThreadId
        : edge.targetThreadId === threadId
          ? edge.sourceThreadId
          : null;
    if (relatedId === null || visited.has(relatedId)) continue;
    visited.add(relatedId);
    rows.push({ threadId: relatedId, fromThreadId: threadId, depth: 1, edge });
  }

  return rows;
}

export function isParentThreadRelationship(
  edge: ThreadRelationshipEdge,
  currentThreadId: ThreadId,
): boolean {
  return edge.kind !== "transfer" && edge.targetThreadId === currentThreadId;
}

export function threadRelationshipRowStatus(
  graph: ThreadRelationshipGraph,
  row: Pick<ThreadRelationshipWalkRow, "threadId" | "edge">,
): string | null {
  if (row.edge.kind === "transfer" || row.threadId === row.edge.targetThreadId) {
    return row.edge.status;
  }
  const thread = graph.nodes.get(row.threadId)?.thread;
  return thread ? shellRelationshipStatus(thread, thread.status) : null;
}

function threadCreatedAtMillis(node: ThreadRelationshipNode | undefined): number | null {
  const createdAt: unknown = node?.thread?.createdAt;
  if (!DateTime.isDateTime(createdAt)) return null;
  const millis = DateTime.toEpochMillis(createdAt);
  return Number.isFinite(millis) ? millis : null;
}

/**
 * Web pins the parent and distinct merge-back target before newest-created-first ordering.
 * Mobile does not share this exception; do not reuse it as the canonical relationship order.
 */
export function orderWebThreadLineageRows(input: {
  readonly graph: ThreadRelationshipGraph;
  readonly rows: ReadonlyArray<ThreadRelationshipWalkRow>;
  readonly currentThreadId: ThreadId;
  readonly mergeTargetThreadId: ThreadId | null;
}): ReadonlyArray<ThreadRelationshipWalkRow> {
  const pinRank = (row: ThreadRelationshipWalkRow): number => {
    if (isParentThreadRelationship(row.edge, input.currentThreadId)) return 0;
    if (row.threadId === input.mergeTargetThreadId) return 1;
    return 2;
  };

  return [...input.rows].sort((left, right) => {
    const rankDelta = pinRank(left) - pinRank(right);
    if (rankDelta !== 0) return rankDelta;
    const leftCreatedAt = threadCreatedAtMillis(input.graph.nodes.get(left.threadId));
    const rightCreatedAt = threadCreatedAtMillis(input.graph.nodes.get(right.threadId));
    if (leftCreatedAt !== rightCreatedAt) {
      if (leftCreatedAt === null) return 1;
      if (rightCreatedAt === null) return -1;
      return rightCreatedAt - leftCreatedAt;
    }
    return left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0;
  });
}
