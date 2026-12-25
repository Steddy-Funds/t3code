import {
  ProgressCheckpointId,
  RoadmapInitiativeId,
  ThreadId,
  type RoadmapInitiativeSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addCalendarDays,
  buildGanttTimelineGeometry,
  computeBarPlacement,
  computeCheckpointDotOffsets,
  dayNumberToIsoDate,
  isoDateToDayNumber,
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
});
