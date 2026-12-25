import {
  ProgressCheckpointId,
  RoadmapInitiativeId,
  ThreadId,
  type RoadmapInitiativeSummary,
  type ThreadProgressRollup,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addCalendarDays,
  applyGanttDateDrag,
  buildGanttDependencyLayout,
  buildGanttTimelineGeometry,
  collectConnectedDependencyNodes,
  computeAutoShiftDaysForSlip,
  computeBarPlacement,
  computeCheckpointDotOffsets,
  computeDependencyConnectorPath,
  computeLocalThreadSlip,
  computeSnappedDayDelta,
  dayNumberToIsoDate,
  isoDateToDayNumber,
  localDateToIsoCalendarDate,
  recomputeInitiativesSlipForToday,
} from "./ganttMath";

const sampleInitiative: RoadmapInitiativeSummary = {
  id: RoadmapInitiativeId.make("init-1"),
  title: "Q1 Checkout Rewrite",
  description: "Payments & cart refresh",
  startDate: "2026-12-20",
  targetDate: "2027-01-12",
  status: "active",
  scoreLabel: "pts",
  registeredThreadIds: [ThreadId.make("t-1")],
  dependsOnInitiativeIds: [],
  slip: null,
  pointsTotal: 21,
  pointsCompleted: 13,
  percent: 62,
  checkpointsTotal: 3,
  checkpointsCompleted: 2,
  contributingThreadCount: 2,
  threads: [],
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-25T00:00:00.000Z",
};

describe("ganttMath", () => {
  it("round-trips calendar dates across leap years and year boundaries", () => {
    for (const iso of ["2024-02-28", "2024-02-29", "2024-03-01", "2026-12-31", "2027-01-01"]) {
      expect(dayNumberToIsoDate(isoDateToDayNumber(iso))).toBe(iso);
    }
    expect(addCalendarDays("2026-12-28", 5)).toBe("2027-01-02");
  });

  it("builds consistent timeline geometry and bar placements across zoom levels", () => {
    for (const zoom of ["days", "weeks", "months"] as const) {
      const geometry = buildGanttTimelineGeometry({
        initiatives: [sampleInitiative],
        todayIso: "2026-12-25",
        zoom,
      });
      expect(geometry.totalWidthPx).toBeGreaterThan(0);
      expect(geometry.todayOffsetPx).toBeGreaterThan(0);
      expect(geometry.todayOffsetPx).toBeLessThan(geometry.totalWidthPx);
      expect(geometry.monthHeaders.length).toBeGreaterThanOrEqual(2);

      const placement = computeBarPlacement(
        geometry,
        sampleInitiative.startDate,
        sampleInitiative.targetDate,
      );
      expect(placement.leftPx).toBeGreaterThanOrEqual(0);
      expect(placement.widthPx).toBeGreaterThanOrEqual(24);
    }
  });

  it("distributes checkpoint dots within bar bounds", () => {
    const dots = computeCheckpointDotOffsets(
      [
        {
          id: ProgressCheckpointId.make("cp-1"),
          label: "Design",
          points: 3,
          done: true,
          completedAt: "2026-12-21T00:00:00.000Z",
        },
        {
          id: ProgressCheckpointId.make("cp-2"),
          label: "Implementation",
          points: 8,
          done: false,
          completedAt: null,
        },
        {
          id: ProgressCheckpointId.make("cp-3"),
          label: "Rollout",
          points: 5,
          done: false,
          completedAt: null,
        },
      ],
      200,
    );
    expect(dots).toHaveLength(3);
    expect(dots[0]!.leftPercent).toBeGreaterThan(0);
    expect(dots[1]!.leftPercent).toBeCloseTo(50, 1);
    expect(dots[2]!.leftPercent).toBeLessThan(100);
  });

  it("clamps extreme outlier dates to a bounded window and reports clipped bars", () => {
    const outlier: RoadmapInitiativeSummary = {
      ...sampleInitiative,
      startDate: "0001-01-01",
      targetDate: "9999-12-31",
    };
    for (const zoom of ["days", "weeks", "months"] as const) {
      const geometry = buildGanttTimelineGeometry({
        initiatives: [outlier],
        todayIso: "2026-12-25",
        zoom,
      });
      expect(geometry.tickColumns.length).toBeLessThanOrEqual(400);
      const placement = computeBarPlacement(geometry, outlier.startDate, outlier.targetDate);
      expect(placement.clippedStart).toBe(true);
      expect(placement.clippedEnd).toBe(true);
      expect(placement.widthPx).toBeGreaterThan(0);
    }
  });

  it("formats local calendar date from local Date components without UTC day shift", () => {
    expect(localDateToIsoCalendarDate(new Date(2026, 11, 25, 23, 30, 0))).toBe("2026-12-25");
    expect(localDateToIsoCalendarDate(new Date(2027, 0, 1, 0, 5, 0))).toBe("2027-01-01");
  });

  it("snaps drag deltas to calendar days and clamps resize edges so startDate <= targetDate", () => {
    expect(computeSnappedDayDelta(34, 34)).toBe(1);
    expect(computeSnappedDayDelta(20, 13)).toBe(2);
    expect(computeSnappedDayDelta(-10, 6.5)).toBe(-2);
    expect(computeSnappedDayDelta(2, 34)).toBe(0);

    expect(
      applyGanttDateDrag({
        startDate: "2026-12-20",
        targetDate: "2026-12-28",
        mode: "move",
        deltaDays: 5,
      }),
    ).toEqual({ startDate: "2026-12-25", targetDate: "2027-01-02" });

    expect(
      applyGanttDateDrag({
        startDate: "2026-12-20",
        targetDate: "2026-12-28",
        mode: "resize-start",
        deltaDays: 20,
      }),
    ).toEqual({ startDate: "2026-12-28", targetDate: "2026-12-28" });

    expect(
      applyGanttDateDrag({
        startDate: "2026-12-20",
        targetDate: "2026-12-28",
        mode: "resize-end",
        deltaDays: -15,
      }),
    ).toEqual({ startDate: "2026-12-20", targetDate: "2026-12-20" });
  });

  it("computes dependency SVG edges, blocking slip status, and transitive hover trace", () => {
    const initA: RoadmapInitiativeSummary = {
      ...sampleInitiative,
      id: RoadmapInitiativeId.make("init-a"),
      title: "Phase A",
      startDate: "2026-12-16",
      targetDate: "2026-12-30",
      threads: [],
    };
    const initB: RoadmapInitiativeSummary = {
      ...sampleInitiative,
      id: RoadmapInitiativeId.make("init-b"),
      title: "Phase B",
      startDate: "2026-12-26",
      targetDate: "2027-01-10",
      dependsOnInitiativeIds: [initA.id],
      threads: [],
    };
    const geometry = buildGanttTimelineGeometry({
      initiatives: [initA, initB],
      todayIso: "2026-12-25",
      zoom: "weeks",
    });

    const layout = buildGanttDependencyLayout({
      initiatives: [initA, initB],
      collapsedIds: new Set(),
      geometry,
      previewDates: new Map(),
      todayIso: "2026-12-25",
    });

    expect(layout.edges).toHaveLength(1);
    expect(layout.edges[0]?.isBlocking).toBe(true);
    expect(layout.edges[0]?.slipDays).toBe(4);
    expect(layout.edges[0]?.path).toContain("M ");
    expect(layout.edges[0]?.path).toContain("Q ");

    const shiftedLayout = buildGanttDependencyLayout({
      initiatives: [initA, initB],
      collapsedIds: new Set(),
      geometry,
      previewDates: new Map([
        ["initiative:init-b", { startDate: "2026-12-30", targetDate: "2027-01-14" }],
      ]),
      todayIso: "2026-12-25",
    });
    expect(shiftedLayout.edges[0]?.isBlocking).toBe(false);
    expect(shiftedLayout.edges[0]?.slipDays).toBe(0);

    const connected = collectConnectedDependencyNodes("initiative:init-b", layout.edges);
    expect(connected.has("initiative:init-a")).toBe(true);
    expect(connected.has("initiative:init-b")).toBe(true);

    expect(
      computeAutoShiftDaysForSlip({
        atRisk: true,
        maxSlipDays: 6,
        blockingPredecessorIds: ["init-a"],
        causes: [
          {
            predecessorId: "init-a",
            predecessorKind: "initiative",
            predecessorTitle: "Phase A",
            kind: "overlap",
            slipDays: 4,
            predecessorTargetDate: "2026-12-30",
          },
        ],
      }),
    ).toBe(4);

    const forwardPath = computeDependencyConnectorPath(
      { x: 100, y: 24, rowHeight: 48 },
      { x: 200, y: 72, rowHeight: 48 },
    );
    expect(forwardPath.startsWith("M 100 24")).toBe(true);
  });

  it("ignores fallback dates for undated Gantt dependency edges and recomputes overdue slip against local todayIso", () => {
    const prereqId = ThreadId.make("t-undated-a");
    const depId = ThreadId.make("t-undated-b");
    const undatedInit: RoadmapInitiativeSummary = {
      ...sampleInitiative,
      id: RoadmapInitiativeId.make("init-undated"),
      startDate: "2026-12-01",
      targetDate: "2027-01-30",
      registeredThreadIds: [prereqId, depId],
      threads: [
        {
          threadId: prereqId,
          title: "Undated A",
          projectId: null,
          parentThreadId: null,
          registeredDirectly: true,
          depth: 0,
          status: "in_progress",
          scoreLabel: "pts",
          pointsTotal: 5,
          pointsCompleted: 1,
          percent: 20,
          startDate: "2026-12-01",
          targetDate: "2027-01-30",
          scheduledStartDate: null,
          scheduledTargetDate: null,
          checkpoints: [],
          checkpointsTotal: 0,
          checkpointsCompleted: 0,
          dependsOnThreadIds: [],
          slip: null,
        },
        {
          threadId: depId,
          title: "Undated B",
          projectId: null,
          parentThreadId: null,
          registeredDirectly: true,
          depth: 0,
          status: "in_progress",
          scoreLabel: "pts",
          pointsTotal: 5,
          pointsCompleted: 0,
          percent: 0,
          startDate: "2026-12-05",
          targetDate: "2027-01-30",
          scheduledStartDate: null,
          scheduledTargetDate: null,
          checkpoints: [],
          checkpointsTotal: 0,
          checkpointsCompleted: 0,
          dependsOnThreadIds: [prereqId],
          slip: null,
        },
      ],
    };

    const geometry = buildGanttTimelineGeometry({
      initiatives: [undatedInit],
      todayIso: "2026-12-25",
      zoom: "weeks",
    });

    const layout = buildGanttDependencyLayout({
      initiatives: [undatedInit],
      collapsedIds: new Set(),
      geometry,
      previewDates: new Map(),
      todayIso: "2026-12-25",
    });
    expect(layout.edges).toHaveLength(1);
    expect(layout.edges[0]?.isBlocking).toBe(false);
    expect(layout.edges[0]?.slipDays).toBe(0);

    const recomputedUndated = recomputeInitiativesSlipForToday({
      initiatives: [undatedInit],
      todayIso: "2026-12-25",
    });
    expect(recomputedUndated[0]?.threads[1]?.slip).toBeNull();

    const prereqRollup: ThreadProgressRollup = {
      threadId: prereqId,
      title: "Dated Prereq",
      projectId: null,
      parentThreadId: null,
      managed: true,
      hasScore: true,
      status: "in_progress",
      scoreLabel: "pts",
      ownPointsTotal: 5,
      ownPointsCompleted: 2,
      pointsTotal: 5,
      pointsCompleted: 2,
      percent: 40,
      checkpoints: [],
      checkpointsTotal: 0,
      checkpointsCompleted: 0,
      startDate: "2026-12-20",
      targetDate: "2026-12-25",
      dependsOnThreadIds: [],
      slip: null,
      updatedAt: "2026-12-25T23:00:00.000Z",
      childContributions: [],
      initiativeIds: [],
    };
    const depRollup: ThreadProgressRollup = {
      ...prereqRollup,
      threadId: depId,
      title: "Dated Dependent",
      startDate: "2026-12-26",
      targetDate: "2027-01-02",
      dependsOnThreadIds: [prereqId],
      slip: {
        atRisk: true,
        maxSlipDays: 1,
        blockingPredecessorIds: [prereqId],
        causes: [
          {
            predecessorId: prereqId,
            predecessorKind: "thread",
            predecessorTitle: "Dated Prereq",
            kind: "overdue_prerequisite",
            slipDays: 1,
            predecessorTargetDate: "2026-12-25",
          },
        ],
      },
    };
    const progressById = new Map<ThreadId, ThreadProgressRollup>([
      [prereqId, prereqRollup],
      [depId, depRollup],
    ]);

    expect(
      computeLocalThreadSlip({
        rollup: depRollup,
        threadProgressById: progressById,
        todayIso: "2026-12-25",
      }),
    ).toBeNull();

    expect(
      computeLocalThreadSlip({
        rollup: { ...depRollup, slip: null },
        threadProgressById: progressById,
        todayIso: "2026-12-26",
      }),
    ).toMatchObject({
      atRisk: true,
      maxSlipDays: 1,
    });
  });
});
