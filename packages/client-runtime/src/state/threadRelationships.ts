import { mSource, msg } from "gt-i18n";
import { type M as MFunctionType, plural, part } from "gt-i18n";
import {
  isOrchestrationV2WorkActive,
  orchestrationV2SubagentDisplayStatus,
  type EnvironmentId,
  type OrchestrationV2RemoteAgent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure } from "./models.ts";

export type ThreadRelationshipKind = "parent" | "fork" | "subagent" | "transfer";

/** A settled thread whose own subagents still run: a kind of working, not done. */
export const AWAITING_CHILDREN_STATUS = "awaiting_children";

type ThreadStatusSource = {
  readonly activityRunStatus?: string | null | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<{ readonly kind: string }> | undefined;
};

export function threadAwaitsChildren(thread: ThreadStatusSource | null | undefined): boolean {
  return thread?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") === true;
}

export type ThreadWaitReason = "agents" | "agents_offline" | "pull_request" | "background";

/** What a waiting thread waits on, so a list row can say more than "Waiting". */
export function resolveThreadWait(
  thread: {
    readonly blockedOnThreadWait?: boolean | undefined;
    readonly runningSubagentCount?: number | undefined;
    readonly unreachableAgentCount?: number | undefined;
    readonly agentsWorking?: boolean | undefined;
    readonly pendingBackgroundTasks?:
      | ReadonlyArray<{ readonly kind: string; readonly taskId: string }>
      | undefined;
  },
  resolve: MFunctionType = mSource,
): { readonly reason: ThreadWaitReason; readonly label: string } {
  const tasks = thread.pendingBackgroundTasks ?? [];
  const waitedOn = tasks.filter((task) => task.kind === "subagent").length;
  const unreachable = thread.unreachableAgentCount ?? 0;
  const awaited =
    waitedOn === 0 && thread.blockedOnThreadWait === true
      ? (thread.runningSubagentCount ?? 0)
      : waitedOn;
  if (awaited > 0 && unreachable >= awaited) {
    return {
      reason: "agents_offline",
      label: resolve(
        msg`${plural({ count: awaited }, { one: part`${{ count: awaited }} agent offline`, other: part`${{ count: awaited }} agents offline` })}`,
      ),
    };
  }
  const agents = Math.max(0, waitedOn - unreachable);
  // A blocking delegate or t3_thread_wait holds an active run, which lists no tasks. An agent
  // can also be at work with no task of its parent on it.
  if (agents > 0 || thread.blockedOnThreadWait === true || thread.agentsWorking === true) {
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
  readonly environmentId?: EnvironmentId | undefined;
  /** This client cannot reach the agent's environment, so its state is the last one seen. */
  readonly unreachable?: boolean | undefined;
  readonly thread: {
    readonly id: string;
    readonly lineage?: { readonly sideChat?: boolean | undefined } | undefined;
    readonly activityRunStatus?: string | null | undefined;
    readonly blockedOnThreadWait?: boolean | undefined;
    readonly pendingBackgroundTasks?:
      | ReadonlyArray<{
          readonly kind: string;
          readonly childThreadId?: string | undefined;
          readonly remoteChild?: RemoteAgentRef | undefined;
        }>
      | undefined;
    /** Set while a run holds its subagents, when they are not listed as background tasks. */
    readonly runningSubagentCount?: number | undefined;
    readonly agentCount?: number | undefined;
    readonly remoteAgents?: ReadonlyArray<OrchestrationV2RemoteAgent> | undefined;
  };
}

type RemoteAgentRef = Pick<OrchestrationV2RemoteAgent, "environmentId" | "threadId">;

/**
 * What this client can say about an environment: it holds its threads and reaches it, it cannot
 * reach it now, or it does not know it and has only the word of the thread that started the agent.
 */
export type AgentEnvironmentState = "reachable" | "unreachable" | "unknown";

export interface AgentTree<Node> {
  /** Null for an agent whose thread this client does not hold. */
  readonly node: Node | null;
  /** Names an agent without a `node` that runs in a linked environment. */
  readonly remote?: OrchestrationV2RemoteAgent;
  /** Counts as a live agent itself. */
  readonly working: boolean;
  /** Was at work when its environment was last reached, so not counted as live. */
  readonly lastSeenWorking: boolean;
  /** Live agents in this subtree. */
  readonly live: number;
  /** Agents in this subtree that were at work when last seen. */
  readonly unreachable: number;
  /** Agents in this subtree, idle ones and ones this client has not loaded included. */
  readonly size: number;
  readonly children: ReadonlyArray<AgentTree<Node>>;
}

const agentKey = (environmentId: EnvironmentId | undefined, threadId: string) =>
  `${environmentId ?? ""}:${threadId}`;

/** What is listed under one thread of a tree. */
interface AgentPlan<Node> {
  readonly node: Node;
  readonly children: ReadonlyArray<Node>;
  /** Tasks whose agent has no thread yet. */
  starting: number;
  /** Tasks of agents in this thread's environment whose row this client does not hold. */
  unloaded: number;
  /** Agents in other environments whose row this client does not hold. */
  readonly remote: { agent: OrchestrationV2RemoteAgent }[];
  /** Agents this thread waits on that are listed under another thread of the tree. */
  listedElsewhere: number;
  /** A thread that is waiting on it says it is at work, even between its runs. */
  awaited: boolean;
}

/**
 * Places every agent once, under the nearest thread that names it: a thread and its subagent can
 * both have a task at the same agent.
 */
function planAgentTree<Node extends AgentTreeNode>(
  root: Node,
  childrenOf: (node: Node) => ReadonlyArray<Node>,
  environmentState: (environmentId: EnvironmentId) => AgentEnvironmentState,
): ReadonlyMap<string, AgentPlan<Node>> {
  const plans = new Map<string, AgentPlan<Node>>();
  const placed = new Set([agentKey(root.environmentId, root.thread.id)]);
  const nodes = [root];
  for (const node of nodes) {
    const children = childrenOf(node).filter((child) => {
      const key = agentKey(child.environmentId, child.thread.id);
      return !placed.has(key) && placed.add(key);
    });
    plans.set(agentKey(node.environmentId, node.thread.id), {
      node,
      children,
      starting: 0,
      unloaded: 0,
      remote: [],
      listedElsewhere: 0,
      awaited: false,
    });
    nodes.push(...children);
  }
  const unloaded = new Set<string>();
  const remote = new Map<string, { agent: OrchestrationV2RemoteAgent }>();
  for (const plan of plans.values()) {
    const { node } = plan;
    const own = new Set(
      plan.children.map((child) => agentKey(child.environmentId, child.thread.id)),
    );
    const elsewhere = new Set<string>();
    // A thread out of reach may have stopped waiting on an agent that is not.
    const holds = (key: string) => {
      const held = plans.get(key);
      if (held !== undefined && (node.unreachable !== true || held.node.unreachable === true)) {
        held.awaited = true;
      }
      if (!own.has(key)) elsewhere.add(key);
      return held !== undefined;
    };
    for (const task of node.thread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent") continue;
      const { childThreadId, remoteChild } = task;
      if (remoteChild !== undefined) {
        // `remoteAgents` below has the row of one this client does not hold.
        holds(agentKey(remoteChild.environmentId, remoteChild.threadId));
      } else if (childThreadId === undefined) {
        plan.starting += 1;
      } else {
        const key = agentKey(node.environmentId, childThreadId);
        if (holds(key) || unloaded.has(key)) continue;
        unloaded.add(key);
        own.add(key);
        elsewhere.delete(key);
        plan.unloaded += 1;
      }
    }
    for (const agent of node.thread.remoteAgents ?? []) {
      const key = agentKey(agent.environmentId, agent.threadId);
      if (agent.working && holds(key)) continue;
      // A reachable environment lists every agent it still has, so an absent one was removed.
      if (
        plans.has(key) ||
        (!agent.working && environmentState(agent.environmentId) === "reachable")
      ) {
        continue;
      }
      const known = remote.get(key);
      if (known === undefined) {
        const entry = { agent };
        remote.set(key, entry);
        plan.remote.push(entry);
        own.add(key);
        elsewhere.delete(key);
      } else if (agent.working && !known.agent.working) {
        known.agent = agent;
      }
    }
    plan.listedElsewhere = elsewhere.size;
  }
  return plans;
}

/**
 * A thread's agent lineage, grandchildren included. A thread works while its run does,
 * unless it only waits on its children. A child its parent still waits on works even
 * between its runs, and a pending subagent with no known thread works as one agent.
 */
export function buildAgentTree<Node extends AgentTreeNode>(
  root: Node,
  childrenOf: (node: Node) => ReadonlyArray<Node>,
  environmentState: (environmentId: EnvironmentId) => AgentEnvironmentState = () => "unknown",
): AgentTree<Node> {
  const plans = planAgentTree(root, childrenOf, environmentState);
  // Only the thread that started it speaks for an agent without a row, so its reach counts too.
  const leaf = (parent: Node, remote?: OrchestrationV2RemoteAgent): AgentTree<Node> => {
    const atWork = remote?.working ?? true;
    const reached =
      parent.unreachable !== true &&
      (remote === undefined || environmentState(remote.environmentId) !== "unreachable");
    return {
      node: null,
      ...(remote === undefined ? {} : { remote }),
      working: atWork && reached,
      lastSeenWorking: atWork && !reached,
      live: atWork && reached ? 1 : 0,
      unreachable: atWork && !reached ? 1 : 0,
      size: 1,
      children: [],
    };
  };
  // `elsewhere` counts what no `agentCount` includes: agents in other environments, and ones
  // whose thread does not exist yet.
  const build = (node: Node): AgentTree<Node> & { elsewhere: number } => {
    const { thread } = node;
    const plan = plans.get(agentKey(node.environmentId, thread.id))!;
    const starting = Array.from({ length: plan.starting + plan.unloaded }, () => leaf(node));
    const unseen = plan.remote.map(({ agent }) => leaf(node, agent));
    const built = plan.children.map((child) => ({ child, tree: build(child) }));
    const runActive =
      thread.activityRunStatus === "preparing" ||
      thread.activityRunStatus === "starting" ||
      thread.activityRunStatus === "running";
    if (runActive) {
      const atWork = (tree: AgentTree<Node>) => tree.live + tree.unreachable > 0;
      const known =
        starting.length +
        plan.listedElsewhere +
        unseen.filter(atWork).length +
        built.filter(({ child, tree }) => child.thread.lineage?.sideChat !== true && atWork(tree))
          .length;
      for (let missing = (thread.runningSubagentCount ?? 0) - known; missing > 0; missing -= 1) {
        starting.push(leaf(node));
      }
    }
    const subtrees = [...starting, ...unseen, ...built.map(({ tree }) => tree)];
    const sum = (count: (tree: AgentTree<Node>) => number) =>
      subtrees.reduce((total, subtree) => total + count(subtree), 0);
    const liveBelow = sum((tree) => tree.live);
    const unreachableBelow = sum((tree) => tree.unreachable);
    const atWork =
      (runActive && thread.blockedOnThreadWait !== true) ||
      (plan.awaited && liveBelow + unreachableBelow === 0);
    const working = atWork && node.unreachable !== true;
    const lastSeenWorking = atWork && node.unreachable === true;
    let loadedHere = plan.unloaded;
    let elsewhere = unseen.length + starting.length - plan.unloaded;
    for (const { child, tree } of built) {
      if (child.environmentId === node.environmentId) {
        elsewhere += tree.elsewhere;
        loadedHere += tree.size - tree.elsewhere;
      } else {
        elsewhere += tree.size;
      }
    }
    return {
      node,
      working,
      lastSeenWorking,
      live: liveBelow + (working ? 1 : 0),
      unreachable: unreachableBelow + (lastSeenWorking ? 1 : 0),
      // Without a count, from an older server or of none, the loaded rows are all there is to count.
      size: 1 + (thread.agentCount ?? loadedHere) + elsewhere,
      elsewhere,
      children: subtrees,
    };
  };
  return build(root);
}

/** Agents at work below a thread, its side chats left out: they are listed on their own. */
export function liveSubagentCount(
  tree: AgentTree<{
    readonly thread: { readonly lineage?: { readonly sideChat?: boolean | undefined } | undefined };
  }> | null,
): number {
  return (tree?.children ?? []).reduce(
    (count, agent) => count + (agent.node?.thread.lineage?.sideChat === true ? 0 : agent.live),
    0,
  );
}

/** Whether two trees show the same, so a reader can keep the one it has. */
export function sameAgentTree<Node extends AgentTreeNode>(
  left: AgentTree<Node>,
  right: AgentTree<Node>,
): boolean {
  return (
    left.working === right.working &&
    left.lastSeenWorking === right.lastSeenWorking &&
    left.live === right.live &&
    left.unreachable === right.unreachable &&
    left.size === right.size &&
    left.remote === right.remote &&
    left.node?.key === right.node?.key &&
    left.node?.thread === right.node?.thread &&
    left.node?.unreachable === right.node?.unreachable &&
    left.children.length === right.children.length &&
    left.children.every((child, index) => sameAgentTree(child, right.children[index]!))
  );
}

/** What to call an agent whose thread this client does not hold: its task and its machine. */
export function remoteAgentName(agent: Pick<OrchestrationV2RemoteAgent, "title" | "label">) {
  const title = agent.title?.trim();
  return title ? `${title} · ${agent.label}` : agent.label;
}

export interface LineageAgentRow<Node> {
  readonly key: string;
  readonly depth: number;
  /** Null for an agent whose thread this client does not hold. */
  readonly node: Node | null;
  readonly remote?: OrchestrationV2RemoteAgent;
  readonly working: boolean;
  readonly lastSeenWorking: boolean;
}

/** Active scope keeps agents at work, and ones last seen at work somewhere out of reach. */
export function isActiveAgentTree<Node extends { readonly key: string }>(
  tree: AgentTree<Node>,
  burnRates: ReadonlyMap<string, number>,
): boolean {
  return (
    tree.live + tree.unreachable > 0 ||
    (tree.node !== null && (burnRates.get(tree.node.key) ?? 0) > 0)
  );
}

/** A row's key; an agent this client does not hold has no thread key to use. */
export function agentTreeKey<Node extends { readonly key: string }>(
  tree: AgentTree<Node>,
  parentKey: string,
  index: number,
): string {
  if (tree.node !== null) return tree.node.key;
  return tree.remote === undefined
    ? `${parentKey}:pending:${index}`
    : `${tree.remote.environmentId}:${tree.remote.threadId}`;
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
    const key = agentTreeKey(subtree, parentKey, index);
    rows.push({
      key,
      depth,
      node: subtree.node,
      ...(subtree.remote === undefined ? {} : { remote: subtree.remote }),
      working: subtree.working,
      lastSeenWorking: subtree.lastSeenWorking,
    });
    const children =
      scope === "lineage"
        ? subtree.children
        : subtree.children.filter((child) => isActiveAgentTree(child, burnRates));
    children.forEach((child, childIndex) => {
      visit(child, depth + 1, key, childIndex);
    });
  };
  visit(tree, 0, "root", 0);
  return rows;
}

function shellRelationshipStatus(thread: ThreadStatusSource, settled: string | null) {
  return (
    thread.activityRunStatus ?? (threadAwaitsChildren(thread) ? AWAITING_CHILDREN_STATUS : settled)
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
