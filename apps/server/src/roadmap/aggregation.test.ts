import { describe, expect, it } from "@effect/vitest";
import {
  ProgressCheckpointId,
  ProjectId,
  RoadmapInitiativeId,
  ThreadId,
  type RoadmapInitiativeRecord,
  type ThreadProgressRecord,
} from "@t3tools/contracts";

import type { ThreadLineageNode } from "../persistence/RoadmapStore.ts";
import { computeRoadmapSnapshot } from "./aggregation.ts";

const NOW = "2026-12-25T15:00:00.000Z";
const PROJECT = ProjectId.make("proj-acme");

const node = (
  id: string,
  title: string,
  parent: string | null = null,
  createdAt = "2026-12-15T00:00:00.000Z",
): ThreadLineageNode => ({
  threadId: ThreadId.make(id),
  title,
  projectId: PROJECT,
  parentThreadId: parent === null ? null : ThreadId.make(parent),
  createdAt,
  updatedAt: NOW,
});

const progress = (
  id: string,
  overrides: Partial<ThreadProgressRecord> = {},
): ThreadProgressRecord => ({
  threadId: ThreadId.make(id),
  managed: true,
  pointsTotal: 8,
  pointsCompleted: 5,
  scoreLabel: null,
  status: "in_progress",
  checkpoints: [],
  startDate: "2026-12-16",
  targetDate: "2026-12-28",
  updatedAt: NOW,
  ...overrides,
});

describe("computeRoadmapSnapshot", () => {
  it("rolls up a deep 3-level hierarchy while keeping unscored threads silent", () => {
    const nodes = [
      node("root", "Checkout Epic"),
      node("mid", "Payments Backend", "root"),
      node("leaf-1", "Ledger Schema", "mid"),
      node("leaf-2", "Stripe Webhooks", "mid"),
      node("unscored", "Random Side Question"),
    ];
    const records = [
      progress("mid", { pointsTotal: 3, pointsCompleted: 3, status: "completed" }),
      progress("leaf-1", {
        pointsTotal: 5,
        pointsCompleted: 5,
        status: "completed",
        checkpoints: [
          {
            id: ProgressCheckpointId.make("cp-1"),
            label: "Migration",
            points: 5,
            done: true,
            completedAt: NOW,
          },
        ],
      }),
      progress("leaf-2", {
        pointsTotal: 8,
        pointsCompleted: 3,
        status: "in_progress",
        checkpoints: [
          {
            id: ProgressCheckpointId.make("cp-2"),
            label: "Signature verification",
            points: 3,
            done: true,
            completedAt: NOW,
          },
          {
            id: ProgressCheckpointId.make("cp-3"),
            label: "Idempotency retries",
            points: 5,
            done: false,
            completedAt: null,
          },
        ],
      }),
    ];

    const snapshot = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives: [],
      threadNodes: nodes,
      nowIso: NOW,
    });

    const byId = new Map(snapshot.threadProgress.map((item) => [item.threadId, item]));
    expect(byId.has(ThreadId.make("unscored"))).toBe(false);

    const root = byId.get(ThreadId.make("root"));
    expect(root).toBeDefined();
    expect(root?.managed).toBe(false);
    expect(root?.hasScore).toBe(true);
    expect(root?.pointsTotal).toBe(16);
    expect(root?.pointsCompleted).toBe(11);
    expect(root?.percent).toBe(69);
    expect(root?.checkpointsTotal).toBe(3);
    expect(root?.checkpointsCompleted).toBe(2);
    expect(root?.childContributions).toHaveLength(1);
    expect(root?.childContributions[0]?.threadId).toBe(ThreadId.make("mid"));
    expect(root?.childContributions[0]?.descendantCount).toBe(2);
  });

  it("aggregates cross-root threads into one shared initiative without double-counting overlapping registrations", () => {
    const nodes = [
      node("root-a", "Backend API"),
      node("child-a1", "Auth Middleware", "root-a"),
      node("root-b", "Web Checkout Flow"),
    ];
    const records = [
      progress("root-a", { pointsTotal: 5, pointsCompleted: 5, status: "completed" }),
      progress("child-a1", { pointsTotal: 8, pointsCompleted: 4, status: "in_progress" }),
      progress("root-b", { pointsTotal: 13, pointsCompleted: 6, status: "in_progress" }),
    ];
    const initiatives: ReadonlyArray<RoadmapInitiativeRecord> = [
      {
        id: RoadmapInitiativeId.make("init-checkout"),
        title: "Q1 Checkout Rewrite",
        description: "Unified checkout across web and API",
        startDate: "2026-12-10",
        targetDate: "2027-01-15",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [
          ThreadId.make("root-a"),
          ThreadId.make("child-a1"),
          ThreadId.make("root-b"),
        ],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];

    const snapshot = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives,
      threadNodes: nodes,
      nowIso: NOW,
    });

    expect(snapshot.initiatives).toHaveLength(1);
    const initiative = snapshot.initiatives[0]!;
    expect(initiative.pointsTotal).toBe(26);
    expect(initiative.pointsCompleted).toBe(15);
    expect(initiative.percent).toBe(58);
    expect(initiative.contributingThreadCount).toBe(3);
    expect(initiative.threads.map((bar) => ({ id: bar.threadId, depth: bar.depth }))).toEqual([
      { id: ThreadId.make("root-a"), depth: 0 },
      { id: ThreadId.make("child-a1"), depth: 1 },
      { id: ThreadId.make("root-b"), depth: 0 },
    ]);
  });

  it("handles parent-pointer cycles without infinite loops or double counting", () => {
    const nodes = [
      node("cycle-a", "Cycle A", "cycle-b"),
      node("cycle-b", "Cycle B", "cycle-a"),
      node("self", "Self Loop", "self"),
    ];
    const records = [
      progress("cycle-a", { pointsTotal: 5, pointsCompleted: 2 }),
      progress("cycle-b", { pointsTotal: 8, pointsCompleted: 6 }),
      progress("self", { pointsTotal: 3, pointsCompleted: 3, status: "completed" }),
    ];
    const initiatives: ReadonlyArray<RoadmapInitiativeRecord> = [
      {
        id: RoadmapInitiativeId.make("init-cycle"),
        title: "Cycle Resilience",
        description: null,
        startDate: "2026-12-15",
        targetDate: "2026-12-31",
        status: "active",
        scoreLabel: null,
        registeredThreadIds: [
          ThreadId.make("cycle-a"),
          ThreadId.make("cycle-b"),
          ThreadId.make("self"),
        ],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];

    const snapshot = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives,
      threadNodes: nodes,
      nowIso: NOW,
    });

    const cycleA = snapshot.threadProgress.find(
      (item) => item.threadId === ThreadId.make("cycle-a"),
    );
    expect(cycleA?.pointsTotal).toBe(13);
    expect(cycleA?.pointsCompleted).toBe(8);

    const self = snapshot.threadProgress.find((item) => item.threadId === ThreadId.make("self"));
    expect(self?.pointsTotal).toBe(3);
    expect(self?.pointsCompleted).toBe(3);

    expect(snapshot.initiatives[0]?.pointsTotal).toBe(16);
    expect(snapshot.initiatives[0]?.pointsCompleted).toBe(11);
  });

  it("excludes deleted or missing threads from totals, bars, and registeredThreadIds", () => {
    const nodes = [node("live-1", "Live Thread")];
    const records = [
      progress("live-1", { pointsTotal: 10, pointsCompleted: 4 }),
      progress("deleted-1", { pointsTotal: 20, pointsCompleted: 20, status: "completed" }),
    ];
    const initiatives: ReadonlyArray<RoadmapInitiativeRecord> = [
      {
        id: RoadmapInitiativeId.make("init-prune"),
        title: "Cleanup Initiative",
        description: null,
        startDate: "2026-12-15",
        targetDate: "2026-12-31",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [ThreadId.make("live-1"), ThreadId.make("deleted-1")],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];

    const snapshot = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives,
      threadNodes: nodes,
      nowIso: NOW,
    });

    expect(snapshot.threadProgress.map((item) => item.threadId)).toEqual([ThreadId.make("live-1")]);
    const initiative = snapshot.initiatives[0]!;
    expect(initiative.pointsTotal).toBe(10);
    expect(initiative.pointsCompleted).toBe(4);
    expect(initiative.registeredThreadIds).toEqual([ThreadId.make("live-1")]);
    expect(initiative.threads.map((bar) => bar.threadId)).toEqual([ThreadId.make("live-1")]);
  });

  it("computes deduplicated summaryTotals grouped by unit and caps incomplete progress at 99%", () => {
    const nodes = [
      node("shared-pts", "Shared Backend"),
      node("near-done", "Large Migration"),
      node("design-hrs", "Design Review"),
    ];
    const records = [
      progress("shared-pts", { pointsTotal: 8, pointsCompleted: 5, scoreLabel: "pts" }),
      progress("near-done", { pointsTotal: 200, pointsCompleted: 199, scoreLabel: "pts" }),
      progress("design-hrs", { pointsTotal: 4, pointsCompleted: 2, scoreLabel: "hrs" }),
    ];
    const initiatives: ReadonlyArray<RoadmapInitiativeRecord> = [
      {
        id: RoadmapInitiativeId.make("init-1"),
        title: "Initiative One",
        description: null,
        startDate: "2026-12-10",
        targetDate: "2027-01-10",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [ThreadId.make("shared-pts"), ThreadId.make("near-done")],
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: RoadmapInitiativeId.make("init-2"),
        title: "Initiative Two",
        description: null,
        startDate: "2026-12-12",
        targetDate: "2027-01-12",
        status: "active",
        scoreLabel: null,
        registeredThreadIds: [ThreadId.make("shared-pts"), ThreadId.make("design-hrs")],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];

    const snapshot = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives,
      threadNodes: nodes,
      nowIso: NOW,
    });

    const nearDone = snapshot.threadProgress.find(
      (item) => item.threadId === ThreadId.make("near-done"),
    );
    expect(nearDone?.percent).toBe(99);
    expect(snapshot.summaryTotals).toEqual([
      { unit: "pts", pointsCompleted: 204, pointsTotal: 208, percent: 98 },
      { unit: "hrs", pointsCompleted: 2, pointsTotal: 4, percent: 50 },
    ]);
  });
});
