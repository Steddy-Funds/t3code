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
  dependsOnThreadIds: [],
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
        dependsOnInitiativeIds: [],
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
        dependsOnInitiativeIds: [],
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
        dependsOnInitiativeIds: [],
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
        dependsOnInitiativeIds: [],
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
        dependsOnInitiativeIds: [],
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

  it("computes exact overlap and overdue prerequisite slip days for threads and initiatives while clearing completed prerequisites", () => {
    const nodes = [
      node("t-prereq-overlap", "Ledger API"),
      node("t-dependent-overlap", "Checkout UI"),
      node("t-prereq-overdue", "Legacy Auth Cutover"),
      node("t-dependent-overdue", "SSO Rollout"),
      node("t-prereq-done", "Done Foundation"),
      node("t-dependent-clean", "Clean Consumer"),
    ];
    const records = [
      progress("t-prereq-overlap", {
        startDate: "2026-12-18",
        targetDate: "2026-12-30",
        status: "in_progress",
      }),
      progress("t-dependent-overlap", {
        startDate: "2026-12-26",
        targetDate: "2027-01-08",
        status: "in_progress",
        dependsOnThreadIds: [ThreadId.make("t-prereq-overlap")],
      }),
      progress("t-prereq-overdue", {
        startDate: "2026-12-10",
        targetDate: "2026-12-21",
        status: "in_progress",
      }),
      progress("t-dependent-overdue", {
        startDate: "2026-12-22",
        targetDate: "2027-01-05",
        status: "not_started",
        dependsOnThreadIds: [ThreadId.make("t-prereq-overdue")],
      }),
      progress("t-prereq-done", {
        startDate: "2026-12-10",
        targetDate: "2026-12-20",
        pointsTotal: 5,
        pointsCompleted: 5,
        status: "completed",
      }),
      progress("t-dependent-clean", {
        startDate: "2026-12-18",
        targetDate: "2026-12-30",
        status: "in_progress",
        dependsOnThreadIds: [ThreadId.make("t-prereq-done")],
      }),
    ];

    const initiatives: ReadonlyArray<RoadmapInitiativeRecord> = [
      {
        id: RoadmapInitiativeId.make("init-core"),
        title: "Core Ledger",
        description: null,
        startDate: "2026-12-10",
        targetDate: "2026-12-22",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [
          ThreadId.make("t-prereq-overlap"),
          ThreadId.make("t-dependent-overlap"),
        ],
        dependsOnInitiativeIds: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: RoadmapInitiativeId.make("init-billing"),
        title: "Billing Launch",
        description: null,
        startDate: "2026-12-20",
        targetDate: "2027-01-15",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [
          ThreadId.make("t-prereq-overdue"),
          ThreadId.make("t-dependent-overdue"),
        ],
        dependsOnInitiativeIds: [RoadmapInitiativeId.make("init-core")],
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: RoadmapInitiativeId.make("init-done"),
        title: "Completed Launch",
        description: null,
        startDate: "2026-12-18",
        targetDate: "2026-12-24",
        status: "completed",
        scoreLabel: "pts",
        registeredThreadIds: [],
        dependsOnInitiativeIds: [RoadmapInitiativeId.make("init-core")],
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

    const overlapThread = snapshot.threadProgress.find(
      (item) => item.threadId === ThreadId.make("t-dependent-overlap"),
    );
    expect(overlapThread?.slip).toEqual({
      atRisk: true,
      maxSlipDays: 4,
      blockingPredecessorIds: ["t-prereq-overlap"],
      causes: [
        {
          predecessorId: "t-prereq-overlap",
          predecessorKind: "thread",
          predecessorTitle: "Ledger API",
          kind: "overlap",
          slipDays: 4,
          predecessorTargetDate: "2026-12-30",
        },
      ],
    });

    const overdueThread = snapshot.threadProgress.find(
      (item) => item.threadId === ThreadId.make("t-dependent-overdue"),
    );
    expect(overdueThread?.slip).toEqual({
      atRisk: true,
      maxSlipDays: 4,
      blockingPredecessorIds: ["t-prereq-overdue"],
      causes: [
        {
          predecessorId: "t-prereq-overdue",
          predecessorKind: "thread",
          predecessorTitle: "Legacy Auth Cutover",
          kind: "overdue_prerequisite",
          slipDays: 4,
          predecessorTargetDate: "2026-12-21",
        },
      ],
    });

    const cleanThread = snapshot.threadProgress.find(
      (item) => item.threadId === ThreadId.make("t-dependent-clean"),
    );
    expect(cleanThread?.slip).toBeNull();

    const billingInit = snapshot.initiatives.find(
      (item) => item.id === RoadmapInitiativeId.make("init-billing"),
    );
    expect(billingInit?.slip).toEqual({
      atRisk: true,
      maxSlipDays: 3,
      blockingPredecessorIds: ["init-core"],
      causes: [
        {
          predecessorId: "init-core",
          predecessorKind: "initiative",
          predecessorTitle: "Core Ledger",
          kind: "overdue_prerequisite",
          slipDays: 3,
          predecessorTargetDate: "2026-12-22",
        },
        {
          predecessorId: "init-core",
          predecessorKind: "initiative",
          predecessorTitle: "Core Ledger",
          kind: "overlap",
          slipDays: 2,
          predecessorTargetDate: "2026-12-22",
        },
      ],
    });

    const doneInit = snapshot.initiatives.find(
      (item) => item.id === RoadmapInitiativeId.make("init-done"),
    );
    expect(doneInit?.slip).toBeNull();
  });

  it("keeps Gantt bar slip identical to thread rollup slip when threads have no explicit stored schedule dates", () => {
    const nodes = [
      node("undated-prereq", "Undated Prereq"),
      node("undated-dep", "Undated Dependent"),
    ];
    const records = [
      progress("undated-prereq", {
        startDate: null,
        targetDate: null,
        status: "in_progress",
      }),
      progress("undated-dep", {
        startDate: null,
        targetDate: null,
        status: "in_progress",
        dependsOnThreadIds: [ThreadId.make("undated-prereq")],
      }),
    ];
    const initiatives: ReadonlyArray<RoadmapInitiativeRecord> = [
      {
        id: RoadmapInitiativeId.make("init-undated"),
        title: "Undated Initiative",
        description: null,
        startDate: "2026-12-01",
        targetDate: "2027-01-30",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [ThreadId.make("undated-prereq"), ThreadId.make("undated-dep")],
        dependsOnInitiativeIds: [],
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

    const headerRollup = snapshot.threadProgress.find(
      (item) => item.threadId === ThreadId.make("undated-dep"),
    );
    const ganttBar = snapshot.initiatives[0]?.threads.find(
      (bar) => bar.threadId === ThreadId.make("undated-dep"),
    );
    expect(headerRollup?.slip).toBeNull();
    expect(ganttBar?.slip).toBeNull();
    expect(ganttBar?.scheduledStartDate).toBeNull();
    expect(ganttBar?.scheduledTargetDate).toBeNull();
  });

  it("evaluates overdue slip against explicit local todayIso rather than UTC date prefix", () => {
    const nodes = [node("p-local", "Local Prereq"), node("d-local", "Local Dependent")];
    const records = [
      progress("p-local", {
        startDate: "2026-12-20",
        targetDate: "2026-12-25",
        status: "in_progress",
      }),
      progress("d-local", {
        startDate: "2026-12-26",
        targetDate: "2027-01-02",
        status: "not_started",
        dependsOnThreadIds: [ThreadId.make("p-local")],
      }),
    ];

    const eveningLocal = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives: [],
      threadNodes: nodes,
      nowIso: "2026-12-26T01:00:00.000Z",
      todayIso: "2026-12-25",
    });
    expect(
      eveningLocal.threadProgress.find((item) => item.threadId === ThreadId.make("d-local"))?.slip,
    ).toBeNull();

    const nextMorningLocal = computeRoadmapSnapshot({
      progressRecords: records,
      initiatives: [],
      threadNodes: nodes,
      nowIso: "2026-12-26T13:00:00.000Z",
      todayIso: "2026-12-26",
    });
    expect(
      nextMorningLocal.threadProgress.find((item) => item.threadId === ThreadId.make("d-local"))
        ?.slip,
    ).toMatchObject({
      atRisk: true,
      maxSlipDays: 1,
    });
  });
});
