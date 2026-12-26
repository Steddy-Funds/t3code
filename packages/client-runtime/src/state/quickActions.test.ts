import { type OrchestrationV2Run, RunId, ThreadBudgetId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { offeredQuickActions, type QuickActionThread } from "./quickActions.ts";

const runId = RunId.make("run:1");
const runs = [{ id: runId, ordinal: 1, status: "interrupted" }] as unknown as OrchestrationV2Run[];
const now = DateTime.makeUnsafe("2026-04-20T09:00:00.000Z");
const stoppedBy = (id: string) => ({ type: "budget" as const, id, at: DateTime.formatIso(now) });

const stopped: QuickActionThread["thread"] = {
  quickActions: { runId, actions: [{ id: "merge", label: "Merge it" }] },
  budget: {
    id: ThreadBudgetId.make("budget:own"),
    startedAt: now,
    changedAt: now,
    offsetUsd: 0,
    usd: 1000,
    dueAt: null,
    hard: false,
    wentOnTo: {},
    goOnTo: { usd: 1500 },
    usedUsd: 1250,
    warnedPercent: { usd: 125, due: 0 },
    linked: [],
  },
  pause: { cutRunId: runId, causes: [stoppedBy("budget:own")] },
};
const labels = (thread: QuickActionThread["thread"]) =>
  offeredQuickActions({ thread, runs })?.actions.map(({ label }) => label);

describe("offeredQuickActions", () => {
  it("offers to let a stopped thread go on, before what its agent offered", () => {
    expect(labels(stopped)).toEqual(["Let it go on, to $1,500"]);
    expect(labels({ ...stopped, pause: null })).toEqual(["Merge it"]);
  });

  it("offers no way past a budget above", () => {
    const causes = [stoppedBy("budget:own"), stoppedBy("budget:above")];
    expect(labels({ ...stopped, pause: { cutRunId: runId, causes } })).toEqual(["Merge it"]);
  });
});
