import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  type AgentTreeNode,
  buildAgentTree,
  deriveThreadRelationshipGraph,
  flattenAgentTree,
  immediateThreadRelationships,
  resolveMergeBackTargetThreadId,
  resolveThreadWait,
  selectLatestSubagentsByChildThread,
  threadRelationshipRowStatus,
} from "./threadRelationships.ts";

describe("thread relationships", () => {
  it.each([
    ["running", "completed"],
    ["completed", "running"],
  ])("keeps parent %s independent of child %s", (parentStatus, childStatus) => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          activityRunStatus: parentStatus,
          status: "cancelled",
          lineage: { parentThreadId: null },
        },
        {
          id: child,
          activityRunStatus: childStatus,
          lineage: { parentThreadId: parent, relationshipToParent: "fork" },
        },
      ] as never,
      projection: null,
    });
    expect(threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!)).toBe(
      parentStatus,
    );
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent)[0]!),
    ).toBe(childStatus);
  });

  it.each([
    ["subagent", "awaiting_children"],
    ["monitor", "completed"],
  ])("labels a settled child holding a %s task %s", (kind, expected) => {
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        { id: parent, status: "completed", lineage: { parentThreadId: null } },
        {
          id: child,
          activityRunStatus: null,
          latestRunId: "run-follow-up",
          status: "completed",
          pendingBackgroundTasks: [{ taskId: "grandchild", kind, awaited: true }],
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
      ] as never,
      // The parent's record still reads completed from the child's first task.
      projection: {
        thread: { id: parent },
        subagents: [{ childThreadId: child, status: "completed" }],
        contextTransfers: [],
      } as never,
    });
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent)[0]!),
    ).toBe(expected);
  });

  const hardBudget = (usedUsd: number) => ({
    id: "stop",
    usd: 100,
    usedUsd,
    dueAt: DateTime.makeUnsafe(0),
    hard: true,
    wentOnTo: {},
  });
  const ownStop = { type: "budget", budget: hardBudget(100) };
  const stopAbove = { type: "budget", budget: null };
  it.each([
    ["out of budget", "completed", ownStop, "outOfBudget"],
    ["out of budget", "interrupted", ownStop, "outOfBudget"],
    ["out of budget", "failed", ownStop, "outOfBudget"],
    ["out of budget", "cancelled", ownStop, "outOfBudget"],
    ["out of budget", "idle", ownStop, "outOfBudget"],
    ["out of budget", "running", { ...ownStop, activityRunStatus: "running" }, "running"],
    ["past due", "completed", { ...ownStop, budget: hardBudget(1) }, "pastDue"],
    ["stopped from above", "completed", stopAbove, "interrupted"],
    ["stopped from above", "completed", { ...stopAbove, pendingBackgroundTasks: [] }, "completed"],
    ["paused for load", "completed", { type: "load" }, "awaiting_children"],
  ])("labels a parent %s after a %s run on its agent's page", (_, status, stopped, expected) => {
    const { type, ...parentFields } = stopped;
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          activityRunStatus: null,
          latestRunId: "run-parent",
          status,
          pause: { cutRunId: null, causes: [{ type, id: "stop", at: DateTime.makeUnsafe(0) }] },
          pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", awaited: true }],
          ...parentFields,
          lineage: { parentThreadId: null },
        },
        {
          id: child,
          status: "interrupted",
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
      ] as never,
      projection: {
        thread: {
          id: child,
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
        subagents: [],
        contextTransfers: [],
      } as never,
    });
    expect(threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!)).toBe(
      expected,
    );
  });

  const prWatch = { taskId: "pull-request-watch:github.com/o/r#1", kind: "monitor" };
  it.each([
    [[{ taskId: "a", kind: "subagent" }, prWatch], false, "agents", "1 agent"],
    [
      [
        { taskId: "a", kind: "subagent" },
        { taskId: "b", kind: "subagent" },
      ],
      false,
      "agents",
      "2 agents",
    ],
    [[], true, "agents", "Agents"],
    [[prWatch], false, "pull_request", "PR"],
    [
      [prWatch, { ...prWatch, taskId: "pull-request-watch:github.com/o/r#2" }],
      false,
      "pull_request",
      "2 PRs",
    ],
    [[{ taskId: "c", kind: "command" }], false, "background", "Waiting"],
  ])("names what a waiting thread waits on: %j blocked=%s", (tasks, blocked, reason, label) => {
    expect(
      resolveThreadWait({ pendingBackgroundTasks: tasks, blockedOnThreadWait: blocked }),
    ).toEqual({ reason, label });
  });

  it("counts live agents across the whole tree, grandchildren included", () => {
    const node = (id: string, thread: Omit<AgentTreeNode["thread"], "id"> = {}): AgentTreeNode => ({
      key: id,
      thread: { id, ...thread },
    });
    // The slice's own run is done and its lane is between runs, but the lane's scout still works.
    const slice = node("slice");
    const lane = node("lane", {
      pendingBackgroundTasks: [{ kind: "subagent", childThreadId: "scout" }],
    });
    const scout = node("scout", { activityRunStatus: "running" });
    const children = new Map([
      ["slice", [lane]],
      ["lane", [scout]],
    ]);
    const childrenOf = (parent: AgentTreeNode) => children.get(parent.key) ?? [];
    const sliceTree = buildAgentTree(slice, childrenOf);
    expect(sliceTree).toMatchObject({ working: false, live: 1, size: 3 });
    // The lane waits on its working scout, so only the scout counts.
    expect(sliceTree.children[0]).toMatchObject({ working: false, live: 1, size: 2 });
    expect(sliceTree.children[0]?.children[0]).toMatchObject({ working: true, live: 1 });

    // A working parent counts itself; a pending child not yet running counts once, and a
    // pending subagent with no thread of its own counts too.
    const busy = node("busy", {
      activityRunStatus: "running",
      pendingBackgroundTasks: [
        { kind: "subagent", childThreadId: "starting" },
        { kind: "subagent" },
        { kind: "command" },
      ],
    });
    const starting = node("starting");
    children.set("busy", [starting, lane]);
    const busyTree = buildAgentTree(busy, childrenOf);
    expect(busyTree).toMatchObject({ working: true, live: 4, size: 5 });
    expect(busyTree.children.map((child) => [child.node?.key ?? null, child.working])).toEqual([
      [null, true],
      ["starting", true],
      ["lane", false],
    ]);

    // An idle child nobody waits on is lineage, not a live agent.
    children.set("done", [node("finished")]);
    expect(buildAgentTree(node("done"), childrenOf)).toMatchObject({ live: 0, size: 2 });

    // An active run lists no tasks, only how many subagents run; one of them has its own thread.
    children.set("holds", [scout, node("idle")]);
    const holds = node("holds", { activityRunStatus: "running", runningSubagentCount: 3 });
    expect(buildAgentTree(holds, childrenOf)).toMatchObject({ working: true, live: 4, size: 5 });
    // Between runs the tasks say what still works, so a stale count adds nothing.
    const between = node("holds", { runningSubagentCount: 3 });
    expect(buildAgentTree(between, childrenOf)).toMatchObject({ live: 1, size: 3 });

    // A thread blocked in t3_thread_wait is waiting, not working.
    expect(
      buildAgentTree(
        node("waits", { activityRunStatus: "running", blockedOnThreadWait: true }),
        childrenOf,
      ).live,
    ).toBe(0);
  });

  it("counts under a thread stopped by its budget only the agents whose own run goes on", () => {
    const node = (id: string, thread: Omit<AgentTreeNode["thread"], "id"> = {}): AgentTreeNode => ({
      key: id,
      thread: { id, ...thread },
    });
    const stopped = {
      pause: {
        cutRunId: null,
        causes: [{ type: "budget" as const, id: "budget-1", at: "2026-06-20T00:00:30.000Z" }],
      },
      pendingBackgroundTasks: [
        { kind: "subagent", childThreadId: "stopped-agent" },
        { kind: "subagent" },
      ],
      runningSubagentCount: 2,
    };
    const childrenOf = (parent: AgentTreeNode) =>
      parent.key === "parent"
        ? [node("stopped-agent"), node("still-running", { activityRunStatus: "running" })]
        : [];

    expect(buildAgentTree(node("parent", stopped), childrenOf)).toMatchObject({ live: 1, size: 3 });
    expect(
      buildAgentTree(node("parent", { ...stopped, activityRunStatus: "running" }), childrenOf),
    ).toMatchObject({ live: 2, size: 3 });
    expect(buildAgentTree(node("parent", { ...stopped, pause: null }), childrenOf)).toMatchObject({
      live: 3,
      size: 4,
    });
  });

  it("flattens agent trees in depth-first order for active and lineage scopes", () => {
    const node = (id: string, thread: Omit<AgentTreeNode["thread"], "id"> = {}): AgentTreeNode => ({
      key: id,
      thread: { id, ...thread },
    });
    const root = node("root", {
      activityRunStatus: "running",
      pendingBackgroundTasks: [{ kind: "subagent" }],
    });
    const activeChild = node("active-child", {
      pendingBackgroundTasks: [{ kind: "subagent", childThreadId: "grandchild" }],
    });
    const grandchild = node("grandchild", { activityRunStatus: "running" });
    const coolingChild = node("cooling-child");
    const idleChild = node("idle-child");
    const children = new Map([
      ["root", [activeChild, coolingChild, idleChild]],
      ["active-child", [grandchild]],
    ]);
    const tree = buildAgentTree(root, (parent) => children.get(parent.key) ?? []);
    const rates = new Map([["cooling-child", 120]]);

    expect(
      flattenAgentTree(tree, "active", rates).map(({ key, depth, node: item, working }) => ({
        key,
        depth,
        id: item?.thread.id ?? null,
        working,
      })),
    ).toEqual([
      { key: "root", depth: 0, id: "root", working: true },
      { key: "root:pending:0", depth: 1, id: null, working: true },
      { key: "active-child", depth: 1, id: "active-child", working: false },
      { key: "grandchild", depth: 2, id: "grandchild", working: true },
      { key: "cooling-child", depth: 1, id: "cooling-child", working: false },
    ]);

    expect(
      flattenAgentTree(tree, "lineage", rates).map(({ depth, node: item }) => [
        depth,
        item?.thread.id ?? null,
      ]),
    ).toEqual([
      [0, "root"],
      [1, null],
      [1, "active-child"],
      [2, "grandchild"],
      [1, "cooling-child"],
      [1, "idle-child"],
    ]);
  });

  it("does not label a missing parent with its child's running status", () => {
    const parent = ThreadId.make("missing-parent");
    const child = ThreadId.make("child");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: child,
          status: "running",
          lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
        },
      ] as never,
      projection: null,
    });
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!),
    ).toBeNull();
  });
  it.each([["running", "completed"]])(
    "keeps parent %s independent of child %s",
    (parentStatus, childStatus) => {
      const parent = ThreadId.make("parent");
      const child = ThreadId.make("child");
      const graph = deriveThreadRelationshipGraph({
        threads: [
          {
            id: parent,
            activityRunStatus: parentStatus,
            status: "cancelled",
            lineage: { parentThreadId: null },
          },
          {
            id: child,
            activityRunStatus: childStatus,
            lineage: { parentThreadId: parent, relationshipToParent: "fork" },
          },
        ] as never,
        projection: null,
      });
      expect(
        threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!),
      ).toBe(parentStatus);
      expect(
        threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent)[0]!),
      ).toBe(childStatus);
    },
  );

  it.each(["fork", "subagent"] as const)(
    "keeps the parent edge of an opened %s omitted from the shell",
    (relationshipToParent) => {
      const parent = ThreadId.make("parent");
      const child = ThreadId.make("omitted-child");
      const projection = {
        thread: {
          id: child,
          forkedFrom:
            relationshipToParent === "fork"
              ? { type: "run", threadId: parent, runId: "source-run" }
              : null,
          lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent },
        },
        subagents: [],
        contextTransfers: [],
      } as never;
      const graph = deriveThreadRelationshipGraph({ threads: [], projection });
      expect(immediateThreadRelationships(graph, child)).toEqual([
        expect.objectContaining({
          threadId: parent,
          edge: expect.objectContaining({
            sourceThreadId: parent,
            targetThreadId: child,
            kind: relationshipToParent,
          }),
        }),
      ]);
      expect(resolveMergeBackTargetThreadId(projection)).toBe(
        relationshipToParent === "fork" ? parent : null,
      );
    },
  );

  it("combines subagent and transfer edges with archived shell state", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    const transferTarget = ThreadId.make("thread-transfer");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          title: "Parent",
          status: "completed",
          archivedAt: null,
          forkedFrom: null,
          lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
        },
        {
          id: child,
          title: "Subagent",
          status: "completed",
          archivedAt: "2026-06-24T00:00:00.000Z",
          forkedFrom: null,
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          },
        },
      ] as never,
      projection: {
        thread: { id: parent },
        subagents: [{ childThreadId: child, status: "completed" }],
        contextTransfers: [
          {
            sourceThreadId: child,
            targetThreadId: transferTarget,
            status: "completed",
          },
        ],
      } as never,
    });

    expect(graph.nodes.get(child)?.thread?.archivedAt).not.toBeNull();
    expect(graph.nodes.get(transferTarget)?.missing).toBe(true);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceThreadId: parent,
          targetThreadId: child,
          kind: "subagent",
        }),
        expect.objectContaining({
          sourceThreadId: child,
          targetThreadId: transferTarget,
          kind: "transfer",
        }),
      ]),
    );
  });

  it("resolves merge-back only for forks and prefers the recorded fork source", () => {
    const source = ThreadId.make("thread-source");
    const fallbackParent = ThreadId.make("thread-parent");
    const fork = ThreadId.make("thread-fork");

    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: { type: "run", threadId: source, runId: "run-source" },
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(source);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(fallbackParent);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "subagent",
          },
        },
      } as never),
    ).toBeNull();
  });
});

const current = ThreadId.make("thread-current");

describe("web thread lineage ordering", () => {
  it("prefers a newer pending follow-up over a completed task, but keeps a running task over a queued follow-up stamped later", () => {
    const childA = ThreadId.make("thread-child-followup");
    const childB = ThreadId.make("thread-child-running");
    const earlier = DateTime.makeUnsafe("2026-06-01T10:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-06-01T10:05:00.000Z");

    const selected = selectLatestSubagentsByChildThread([
      {
        id: "pending-after-completed",
        childThreadId: childA,
        status: "pending",
        startedAt: null,
        updatedAt: later,
      },
      {
        id: "completed-older",
        childThreadId: childA,
        status: "completed",
        startedAt: earlier,
        updatedAt: earlier,
      },
      {
        id: "queued-behind-running",
        childThreadId: childB,
        status: "pending",
        startedAt: later,
        updatedAt: later,
      },
      {
        id: "still-running",
        childThreadId: childB,
        status: "running",
        startedAt: earlier,
        updatedAt: earlier,
      },
    ]);

    expect(selected.get(childA)?.id).toBe("pending-after-completed");
    expect(selected.get(childB)?.id).toBe("still-running");

    const graph = deriveThreadRelationshipGraph({
      threads: [],
      projection: {
        thread: {
          id: current,
          forkedFrom: null,
          lineage: { rootThreadId: current, parentThreadId: null, relationshipToParent: null },
        },
        subagents: [
          {
            childThreadId: childA,
            status: "pending",
            startedAt: null,
            updatedAt: later,
          },
          {
            childThreadId: childA,
            status: "completed",
            startedAt: earlier,
            updatedAt: earlier,
          },
          {
            childThreadId: childB,
            status: "pending",
            startedAt: later,
            updatedAt: later,
          },
          {
            childThreadId: childB,
            status: "running",
            startedAt: earlier,
            updatedAt: earlier,
          },
        ],
        contextTransfers: [],
      } as never,
    });
    expect(graph.edges).toEqual([
      {
        sourceThreadId: current,
        targetThreadId: childA,
        kind: "subagent",
        status: "pending",
      },
      {
        sourceThreadId: current,
        targetThreadId: childB,
        kind: "subagent",
        status: "running",
      },
    ]);
  });
});
