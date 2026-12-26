import { type AgentTree, buildAgentTree } from "@t3tools/client-runtime/state/thread-relationships";
import type { AgentLineageNode } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  RuntimeRequestId,
  ThreadBudgetId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import { lineageAgentCounts, lineageAgentItems, reuseLineageItems } from "./lineageAgents";

const environmentId = EnvironmentId.make("env");
const node = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) => ({
  key: id,
  environmentId,
  thread: { ...makeRawThreadShell({}), id: ThreadId.make(id), title: id, ...overrides },
});
const working = { activityRunStatus: "running" } as const;
const approval = {
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request"),
    kind: "command",
    createdAt: DateTime.makeUnsafe(0),
  },
} as const;

/** coordinator > builder (working) > scout (done); writer (approval) > test (done); reviewer. */
function family(): AgentTree<AgentLineageNode> {
  const nodes: Record<string, AgentLineageNode[]> = {
    coordinator: [node("builder", working), node("writer", approval), node("reviewer", working)],
    builder: [node("scout")],
    writer: [node("test")],
  };
  return buildAgentTree<AgentLineageNode>(
    node("coordinator", { blockedOnThreadWait: true }),
    (parent) => nodes[parent.key] ?? [],
  );
}

const rates = new Map([
  ["coordinator", 100],
  ["builder", 60],
  ["reviewer", 30],
]);

describe("lineageAgentItems", () => {
  it("tells working, waiting and done agents apart and gives each its own burn", () => {
    expect(
      lineageAgentItems(family(), "lineage", rates).map(
        ({ key, status, liveBelow, burnRate, level }) => [key, level, status, liveBelow, burnRate],
      ),
    ).toEqual([
      ["coordinator", 0, "waiting", 2, 10],
      ["builder", 1, "working", 0, 60],
      ["scout", 2, "done", 0, 0],
      ["writer", 1, "approval", 0, 0],
      ["test", 2, "done", 0, 0],
      ["reviewer", 1, "working", 0, 30],
    ]);
  });

  it("says stopped for a thread out of budget whose run had ended", () => {
    const budget = {
      id: ThreadBudgetId.make("budget"),
      startedAt: DateTime.makeUnsafe(0),
      changedAt: DateTime.makeUnsafe(0),
      dueFrom: DateTime.makeUnsafe(0),
      offsetUsd: 0,
      usd: 100,
      dueAt: null,
      hard: true,
      wentOnTo: {},
      usedUsd: 100,
      warnedPercent: { usd: 100, due: 0 },
      linked: [],
    };
    const pause = {
      cutRunId: null,
      causes: [{ type: "budget" as const, id: budget.id, at: "2026-06-20T00:00:30.000Z" }],
    };
    const statusOf = (overrides: Partial<OrchestrationV2ThreadShell>) =>
      lineageAgentItems(
        buildAgentTree<AgentLineageNode>(
          node("agent", { status: "completed", ...overrides }),
          () => [],
        ),
        "lineage",
        rates,
      ).map(({ status }) => status);
    expect(statusOf({ budget, pause })).toEqual(["stopped"]);
    expect(statusOf({ budget, pause, status: "failed" })).toEqual(["stopped"]);
    expect(statusOf({ budget })).toEqual(["done"]);
  });

  it("runs each rail past a nested agent to its parent's next sibling", () => {
    const rails = lineageAgentItems(family(), "lineage", rates).map(
      ({ key, branch, stem, trunkLines }) => ({ key, last: branch?.last, stem, trunkLines }),
    );
    expect(rails).toEqual([
      { key: "coordinator", last: undefined, stem: { active: true }, trunkLines: [] },
      {
        key: "builder",
        last: false,
        stem: { active: false },
        trunkLines: [{ level: 1, active: false }],
      },
      { key: "scout", last: true, stem: null, trunkLines: [{ level: 1, active: false }] },
      {
        key: "writer",
        last: false,
        stem: { active: false },
        trunkLines: [{ level: 1, active: true }],
      },
      { key: "test", last: true, stem: null, trunkLines: [{ level: 1, active: true }] },
      { key: "reviewer", last: true, stem: null, trunkLines: [] },
    ]);
  });

  it("counts the family for the header", () => {
    expect(lineageAgentCounts(family(), rates)).toEqual({
      running: 2,
      waiting: 2,
      active: 3,
      family: 6,
    });
  });

  it("keeps the rows an update left alone, and the list when nothing changed", () => {
    const tree = family();
    const before = lineageAgentItems(tree, "lineage", rates);
    expect(reuseLineageItems(before, lineageAgentItems(tree, "lineage", rates))).toBe(before);

    const after = reuseLineageItems(
      before,
      lineageAgentItems(tree, "lineage", new Map([...rates, ["reviewer", 40]])),
    );
    expect(after.map((item, index) => item === before[index])).toEqual([
      false,
      true,
      true,
      true,
      true,
      false,
    ]);
  });
});
