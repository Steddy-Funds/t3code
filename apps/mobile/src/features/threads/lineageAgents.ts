import type { AgentLineageNode } from "@t3tools/client-runtime/state/threads";
import {
  agentTreeKey,
  flattenAgentTree,
  type AgentTree,
} from "@t3tools/client-runtime/state/thread-relationships";

import type { TreeRowProps } from "../../components/ui/TreeRow.types";

export type LineageScope = "active" | "lineage";

export type LineageAgentStatus =
  | "starting"
  | "approval"
  | "input"
  | "working"
  | "waiting"
  | "offline"
  | "failed"
  | "stopped"
  | "done";

export interface LineageAgentItem {
  readonly kind: "lineage";
  readonly key: string;
  /** Null for an agent whose thread this device does not hold. */
  readonly node: AgentLineageNode | null;
  /** Names an agent without a `node` that runs in a linked environment. */
  readonly remote: Tree["remote"];
  readonly status: LineageAgentStatus;
  /** Live agents below this one. */
  readonly liveBelow: number;
  /** The thread's own tokens per minute, its children's excluded. */
  readonly burnRate: number;
  readonly level: number;
  readonly branch: NonNullable<TreeRowProps["branch"]> | null;
  readonly stem: NonNullable<TreeRowProps["stem"]> | null;
  readonly trunkLines: NonNullable<TreeRowProps["trunkLines"]>;
}

export interface LineageAgentCounts {
  readonly running: number;
  readonly waiting: number;
  readonly active: number;
  readonly family: number;
}

type Tree = AgentTree<AgentLineageNode>;

function lineageAgentStatus(tree: Tree): LineageAgentStatus {
  if (tree.lastSeenWorking) return "offline";
  if (tree.node === null) {
    return tree.remote === undefined ? "starting" : tree.working ? "working" : "done";
  }
  const { thread } = tree.node;
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.blocking !== false)
    return request.kind === "user_input" ? "input" : "approval";
  if (tree.working) return "working";
  if (tree.live > 0) return "waiting";
  if (thread.status === "failed") return "failed";
  if (thread.status === "interrupted" || thread.status === "cancelled") return "stopped";
  return "done";
}

function agentsByKey(tree: Tree, burnRates: ReadonlyMap<string, number>) {
  const agents = new Map<
    string,
    Pick<LineageAgentItem, "status" | "liveBelow" | "burnRate"> & { readonly live: number }
  >();
  const rateOf = ({ node }: Tree) => (node === null ? 0 : (burnRates.get(node.key) ?? 0));
  const visit = (subtree: Tree) => {
    if (subtree.node !== null || subtree.remote !== undefined)
      agents.set(agentTreeKey(subtree, "", 0), {
        status: lineageAgentStatus(subtree),
        live: subtree.live,
        liveBelow: subtree.live - (subtree.working ? 1 : 0),
        burnRate: Math.max(
          0,
          subtree.children.reduce((rate, child) => rate - rateOf(child), rateOf(subtree)),
        ),
      });
    subtree.children.forEach(visit);
  };
  visit(tree);
  return agents;
}

export function lineageAgentItems(
  tree: Tree,
  scope: LineageScope,
  burnRates: ReadonlyMap<string, number>,
): LineageAgentItem[] {
  const agents = agentsByKey(tree, burnRates);
  const rows = flattenAgentTree(tree, scope, burnRates);
  const items: LineageAgentItem[] = [];
  // Whether the later sibling at each depth is live, for the rails that run past this row to it.
  const laterSibling: (boolean | undefined)[] = [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { key, depth, node, remote } = rows[index]!;
    const agent = agents.get(key);
    const live = agent === undefined || agent.live > 0;
    const liveBelow = agent?.liveBelow ?? 0;
    items.push({
      kind: "lineage",
      key,
      node,
      remote,
      status: agent?.status ?? "starting",
      liveBelow,
      burnRate: agent?.burnRate ?? 0,
      level: depth,
      branch: depth === 0 ? null : { last: laterSibling[depth] === undefined, active: live },
      stem: (rows[index + 1]?.depth ?? 0) > depth ? { active: liveBelow > 0 } : null,
      trunkLines: laterSibling.flatMap((active, level) =>
        active === undefined || level === 0 || level > depth ? [] : [{ level, active }],
      ),
    });
    laterSibling.length = depth;
    laterSibling[depth] = live;
  }
  return items.reverse();
}

export function lineageAgentCounts(
  tree: Tree,
  burnRates: ReadonlyMap<string, number>,
): LineageAgentCounts {
  let waiting = 0;
  for (const { status } of agentsByKey(tree, burnRates).values())
    if (status === "approval" || status === "input" || status === "waiting") waiting += 1;
  return {
    running: tree.live,
    waiting,
    active: flattenAgentTree(tree, "active", burnRates).length,
    family: tree.size,
  };
}

function sameItem(a: LineageAgentItem, b: LineageAgentItem): boolean {
  return (
    a.key === b.key &&
    a.node?.thread === b.node?.thread &&
    a.remote === b.remote &&
    a.status === b.status &&
    a.liveBelow === b.liveBelow &&
    a.burnRate === b.burnRate &&
    a.level === b.level &&
    a.branch?.last === b.branch?.last &&
    a.branch?.active === b.branch?.active &&
    a.stem?.active === b.stem?.active &&
    a.trunkLines.length === b.trunkLines.length &&
    a.trunkLines.every(
      (line, index) =>
        line.level === b.trunkLines[index]!.level && line.active === b.trunkLines[index]!.active,
    )
  );
}

/** Keeps the rows a tree update left alone by identity, and the whole list when none changed. */
export function reuseLineageItems(
  previous: ReadonlyArray<LineageAgentItem>,
  next: ReadonlyArray<LineageAgentItem>,
): ReadonlyArray<LineageAgentItem> {
  const byKey = new Map(previous.map((item) => [item.key, item]));
  const items = next.map((item) => {
    const old = byKey.get(item.key);
    return old !== undefined && sameItem(old, item) ? old : item;
  });
  return items.length === previous.length && items.every((item, index) => item === previous[index])
    ? previous
    : items;
}
