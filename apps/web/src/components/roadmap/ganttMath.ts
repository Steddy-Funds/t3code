import {
  addCalendarDays,
  calendarDayDiff,
  computeRoadmapSlipStatus,
  dayNumberToDateParts,
  dayNumberToIsoDate,
  isoDateToDayNumber,
  type IsoCalendarDate,
  type ProgressCheckpoint,
  type RoadmapInitiativeId,
  type RoadmapInitiativeSummary,
  type RoadmapSlipPredecessorInfo,
  type RoadmapSlipStatus,
  type ThreadId,
  type ThreadProgressRollup,
} from "@t3tools/contracts";

export { addCalendarDays, dayNumberToIsoDate, isoDateToDayNumber };

export const GANTT_INITIATIVE_ROW_HEIGHT_PX = 48;
export const GANTT_THREAD_ROW_HEIGHT_PX = 40;
export const GANTT_EMPTY_THREADS_ROW_HEIGHT_PX = 36;

export type GanttZoomLevel = "days" | "weeks" | "months";
export type GanttDragMode = "move" | "resize-start" | "resize-end";

export interface GanttDateRange {
  readonly startDate: IsoCalendarDate;
  readonly targetDate: IsoCalendarDate;
}

export interface GanttDependencyEdge {
  readonly key: string;
  readonly kind: "initiative" | "thread";
  readonly fromId: string;
  readonly toId: string;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly path: string;
  readonly arrowTipX: number;
  readonly arrowTipY: number;
  readonly isBlocking: boolean;
  readonly slipDays: number;
}

export interface GanttMonthHeader {
  readonly key: string;
  readonly label: string;
  readonly leftPx: number;
  readonly widthPx: number;
}

export interface GanttTickColumn {
  readonly key: string;
  readonly label: string;
  readonly sublabel: string | null;
  readonly leftPx: number;
  readonly widthPx: number;
  readonly isWeekend: boolean;
  readonly isToday: boolean;
}

export interface GanttTimelineGeometry {
  readonly rangeStartDay: number;
  readonly rangeEndDay: number;
  readonly totalDays: number;
  readonly dayWidthPx: number;
  readonly totalWidthPx: number;
  readonly todayDay: number;
  readonly todayOffsetPx: number;
  readonly monthHeaders: ReadonlyArray<GanttMonthHeader>;
  readonly tickColumns: ReadonlyArray<GanttTickColumn>;
}

const MONTH_SHORT_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const DAY_SHORT_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const ZOOM_DAY_WIDTH_PX: Record<GanttZoomLevel, number> = {
  days: 34,
  weeks: 13,
  months: 6.5,
};

const ZOOM_MAX_SPAN_EACH_SIDE_DAYS: Record<GanttZoomLevel, number> = {
  days: 120,
  weeks: 365 * 3,
  months: 365 * 5,
};

export function localDateToIsoCalendarDate(date: Date): IsoCalendarDate {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function getLocalTodayIsoDate(): IsoCalendarDate {
  return localDateToIsoCalendarDate(new Date());
}

function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
  return Math.max(1000, nextMidnight.getTime() - now.getTime());
}

export function subscribeLocalToday(onStoreChange: () => void): () => void {
  let timerId: number | undefined;
  const scheduleNextMidnight = () => {
    timerId = window.setTimeout(() => {
      onStoreChange();
      scheduleNextMidnight();
    }, msUntilNextLocalMidnight());
  };
  const onFocusOrVisible = () => {
    onStoreChange();
  };
  scheduleNextMidnight();
  window.addEventListener("focus", onFocusOrVisible);
  document.addEventListener("visibilitychange", onFocusOrVisible);
  return () => {
    if (timerId !== undefined) window.clearTimeout(timerId);
    window.removeEventListener("focus", onFocusOrVisible);
    document.removeEventListener("visibilitychange", onFocusOrVisible);
  };
}

function dayOfWeekFromDayNumber(dayNumber: number): number {
  return (((dayNumber + 4) % 7) + 7) % 7;
}

export function formatShortCalendarDate(iso: IsoCalendarDate): string {
  const { month, day } = dayNumberToDateParts(isoDateToDayNumber(iso));
  return `${MONTH_SHORT_NAMES[month - 1] ?? ""} ${day}`;
}

export function buildGanttTimelineGeometry(input: {
  readonly initiatives: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly todayIso: IsoCalendarDate;
  readonly zoom: GanttZoomLevel;
}): GanttTimelineGeometry {
  const todayDay = isoDateToDayNumber(input.todayIso);
  let minDay = todayDay - 7;
  let maxDay = todayDay + 35;

  for (const initiative of input.initiatives) {
    const initStart = isoDateToDayNumber(initiative.startDate);
    const initEnd = isoDateToDayNumber(initiative.targetDate);
    if (initStart < minDay) minDay = initStart;
    if (initEnd > maxDay) maxDay = initEnd;
    for (const thread of initiative.threads) {
      const threadStart = isoDateToDayNumber(thread.startDate);
      const threadEnd = isoDateToDayNumber(thread.targetDate);
      if (threadStart < minDay) minDay = threadStart;
      if (threadEnd > maxDay) maxDay = threadEnd;
    }
  }

  const maxSpan = ZOOM_MAX_SPAN_EACH_SIDE_DAYS[input.zoom];
  const minAllowedDay = todayDay - maxSpan;
  const maxAllowedDay = todayDay + maxSpan;
  minDay = Math.max(minAllowedDay, Math.min(todayDay - 7, minDay));
  maxDay = Math.min(maxAllowedDay, Math.max(todayDay + 35, maxDay));

  const paddingBefore = input.zoom === "days" ? 4 : input.zoom === "weeks" ? 2 : 14;
  const paddingAfter = input.zoom === "days" ? 10 : input.zoom === "weeks" ? 10 : 35;
  let rangeStartDay = Math.max(minAllowedDay, minDay - paddingBefore);
  let rangeEndDay = Math.min(maxAllowedDay, maxDay + paddingAfter);

  if (input.zoom === "weeks") {
    const dow = dayOfWeekFromDayNumber(rangeStartDay);
    const mondayOffset = dow === 0 ? 6 : dow - 1;
    rangeStartDay -= mondayOffset;
  } else if (input.zoom === "months") {
    const startParts = dayNumberToDateParts(rangeStartDay);
    rangeStartDay = isoDateToDayNumber(
      `${String(startParts.year).padStart(4, "0")}-${String(startParts.month).padStart(2, "0")}-01`,
    );
  }

  const minTotalDays = input.zoom === "days" ? 30 : input.zoom === "weeks" ? 56 : 120;
  if (rangeEndDay - rangeStartDay + 1 < minTotalDays) {
    rangeEndDay = rangeStartDay + minTotalDays - 1;
  }

  const totalDays = rangeEndDay - rangeStartDay + 1;
  const dayWidthPx = ZOOM_DAY_WIDTH_PX[input.zoom];
  const totalWidthPx = Math.round(totalDays * dayWidthPx);
  const todayOffsetPx = Math.round((todayDay - rangeStartDay + 0.5) * dayWidthPx);

  const monthHeaders: Array<GanttMonthHeader> = [];
  let cursor = rangeStartDay;
  while (cursor <= rangeEndDay) {
    const parts = dayNumberToDateParts(cursor);
    const nextMonthYear = parts.month === 12 ? parts.year + 1 : parts.year;
    const nextMonth = parts.month === 12 ? 1 : parts.month + 1;
    const nextMonthStart = isoDateToDayNumber(
      `${String(nextMonthYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`,
    );
    const segmentEnd = Math.min(rangeEndDay, nextMonthStart - 1);
    const spanDays = segmentEnd - cursor + 1;
    monthHeaders.push({
      key: `${parts.year}-${parts.month}`,
      label: `${MONTH_SHORT_NAMES[parts.month - 1] ?? ""} ${parts.year}`,
      leftPx: (cursor - rangeStartDay) * dayWidthPx,
      widthPx: spanDays * dayWidthPx,
    });
    cursor = segmentEnd + 1;
  }

  const tickColumns: Array<GanttTickColumn> = [];
  if (input.zoom === "days") {
    for (let day = rangeStartDay; day <= rangeEndDay; day += 1) {
      const parts = dayNumberToDateParts(day);
      const dow = dayOfWeekFromDayNumber(day);
      tickColumns.push({
        key: `day-${day}`,
        label: String(parts.day),
        sublabel: DAY_SHORT_NAMES[dow] ?? null,
        leftPx: (day - rangeStartDay) * dayWidthPx,
        widthPx: dayWidthPx,
        isWeekend: dow === 0 || dow === 6,
        isToday: day === todayDay,
      });
    }
  } else if (input.zoom === "weeks") {
    for (let day = rangeStartDay; day <= rangeEndDay; day += 7) {
      const weekEnd = Math.min(rangeEndDay, day + 6);
      const spanDays = weekEnd - day + 1;
      const parts = dayNumberToDateParts(day);
      tickColumns.push({
        key: `week-${day}`,
        label: `${MONTH_SHORT_NAMES[parts.month - 1] ?? ""} ${parts.day}`,
        sublabel: null,
        leftPx: (day - rangeStartDay) * dayWidthPx,
        widthPx: spanDays * dayWidthPx,
        isWeekend: false,
        isToday: todayDay >= day && todayDay <= weekEnd,
      });
    }
  } else {
    for (const month of monthHeaders) {
      tickColumns.push({
        key: `month-${month.key}`,
        label: month.label,
        sublabel: null,
        leftPx: month.leftPx,
        widthPx: month.widthPx,
        isWeekend: false,
        isToday: todayOffsetPx >= month.leftPx && todayOffsetPx <= month.leftPx + month.widthPx,
      });
    }
  }

  return {
    rangeStartDay,
    rangeEndDay,
    totalDays,
    dayWidthPx,
    totalWidthPx,
    todayDay,
    todayOffsetPx,
    monthHeaders,
    tickColumns,
  };
}

export function computeBarPlacement(
  geometry: GanttTimelineGeometry,
  startDate: IsoCalendarDate,
  targetDate: IsoCalendarDate,
): {
  readonly leftPx: number;
  readonly widthPx: number;
  readonly clippedStart: boolean;
  readonly clippedEnd: boolean;
} {
  const startDay = isoDateToDayNumber(startDate);
  const endDay = Math.max(startDay, isoDateToDayNumber(targetDate));
  const clippedStart = startDay < geometry.rangeStartDay;
  const clippedEnd = endDay > geometry.rangeEndDay;
  const visibleStartDay = Math.max(
    geometry.rangeStartDay,
    Math.min(geometry.rangeEndDay, startDay),
  );
  const visibleEndDay = Math.max(visibleStartDay, Math.min(geometry.rangeEndDay, endDay));
  const rawWidth = Math.round((visibleEndDay - visibleStartDay + 1) * geometry.dayWidthPx);
  const widthPx = Math.max(24, rawWidth);
  const rawLeft = Math.round((visibleStartDay - geometry.rangeStartDay) * geometry.dayWidthPx);
  const leftPx = Math.max(0, Math.min(rawLeft, Math.max(0, geometry.totalWidthPx - widthPx)));
  return {
    leftPx,
    widthPx,
    clippedStart,
    clippedEnd,
  };
}

export function computeCheckpointDotOffsets(
  checkpoints: ReadonlyArray<ProgressCheckpoint>,
  barWidthPx: number,
): ReadonlyArray<{ readonly checkpoint: ProgressCheckpoint; readonly leftPercent: number }> {
  if (checkpoints.length === 0 || barWidthPx < 36) return [];
  if (checkpoints.length === 1) {
    return [{ checkpoint: checkpoints[0]!, leftPercent: 50 }];
  }
  const marginPercent = Math.min(12, Math.max(6, (10 / barWidthPx) * 100));
  const usable = 100 - marginPercent * 2;
  return checkpoints.map((checkpoint, index) => ({
    checkpoint,
    leftPercent: marginPercent + (usable * index) / (checkpoints.length - 1),
  }));
}

export function computeSnappedDayDelta(deltaPx: number, dayWidthPx: number): number {
  if (!Number.isFinite(deltaPx) || !Number.isFinite(dayWidthPx) || dayWidthPx <= 0) return 0;
  return Math.round(deltaPx / dayWidthPx);
}

export function applyGanttDateDrag(input: {
  readonly startDate: IsoCalendarDate;
  readonly targetDate: IsoCalendarDate;
  readonly mode: GanttDragMode;
  readonly deltaDays: number;
}): GanttDateRange {
  const startDay = isoDateToDayNumber(input.startDate);
  const endDay = Math.max(startDay, isoDateToDayNumber(input.targetDate));
  if (input.deltaDays === 0) {
    return {
      startDate: dayNumberToIsoDate(startDay),
      targetDate: dayNumberToIsoDate(endDay),
    };
  }
  switch (input.mode) {
    case "move":
      return {
        startDate: dayNumberToIsoDate(startDay + input.deltaDays),
        targetDate: dayNumberToIsoDate(endDay + input.deltaDays),
      };
    case "resize-start": {
      const nextStart = Math.min(endDay, startDay + input.deltaDays);
      return {
        startDate: dayNumberToIsoDate(nextStart),
        targetDate: dayNumberToIsoDate(endDay),
      };
    }
    case "resize-end": {
      const nextEnd = Math.max(startDay, endDay + input.deltaDays);
      return {
        startDate: dayNumberToIsoDate(startDay),
        targetDate: dayNumberToIsoDate(nextEnd),
      };
    }
  }
}

export function computeAutoShiftDaysForSlip(slip: RoadmapSlipStatus | null): number {
  if (slip === null) return 0;
  let maxOverlap = 0;
  for (const cause of slip.causes) {
    if (cause.kind === "overlap" && cause.slipDays > maxOverlap) {
      maxOverlap = cause.slipDays;
    }
  }
  return maxOverlap;
}

export function computeDependencyConnectorPath(
  from: { readonly x: number; readonly y: number; readonly rowHeight: number },
  to: { readonly x: number; readonly y: number; readonly rowHeight: number },
): string {
  const x1 = from.x;
  const y1 = from.y;
  const x2 = to.x - 4;
  const y2 = to.y;

  if (y1 === y2) {
    return `M ${x1} ${y1} L ${x2} ${y2}`;
  }

  const dy = y2 - y1;
  const dirY = dy > 0 ? 1 : -1;

  if (x2 >= x1 + 18) {
    const midX = x1 + Math.min(14, Math.floor((x2 - x1) / 2));
    const radius = Math.min(6, Math.abs(dy) / 2, Math.max(0, midX - x1), Math.max(0, x2 - midX));
    return [
      `M ${x1} ${y1}`,
      `L ${midX - radius} ${y1}`,
      `Q ${midX} ${y1} ${midX} ${y1 + dirY * radius}`,
      `L ${midX} ${y2 - dirY * radius}`,
      `Q ${midX} ${y2} ${midX + radius} ${y2}`,
      `L ${x2} ${y2}`,
    ].join(" ");
  }

  const outX = x1 + 10;
  const inX = Math.max(4, x2 - 12);
  const channelY = y1 + dirY * (from.rowHeight / 2);
  const r1 = Math.min(5, Math.abs(channelY - y1) / 2, Math.max(0, outX - x1));
  const r2 = Math.min(5, Math.abs(channelY - y1) / 2, Math.abs(outX - inX) / 2);
  const r3 = Math.min(5, Math.abs(y2 - channelY) / 2, Math.abs(outX - inX) / 2);
  const r4 = Math.min(5, Math.abs(y2 - channelY) / 2, Math.max(0, x2 - inX));
  const dirBack = inX <= outX ? -1 : 1;

  return [
    `M ${x1} ${y1}`,
    `L ${outX - r1} ${y1}`,
    `Q ${outX} ${y1} ${outX} ${y1 + dirY * r1}`,
    `L ${outX} ${channelY - dirY * r2}`,
    `Q ${outX} ${channelY} ${outX + dirBack * r2} ${channelY}`,
    `L ${inX - dirBack * r3} ${channelY}`,
    `Q ${inX} ${channelY} ${inX} ${channelY + dirY * r3}`,
    `L ${inX} ${y2 - dirY * r4}`,
    `Q ${inX} ${y2} ${inX + r4} ${y2}`,
    `L ${x2} ${y2}`,
  ].join(" ");
}

interface PositionedNode {
  readonly nodeKey: string;
  readonly kind: "initiative" | "thread";
  readonly id: string;
  readonly leftPx: number;
  readonly rightPx: number;
  readonly centerY: number;
  readonly rowHeight: number;
  readonly effectiveStartDate: IsoCalendarDate | null;
  readonly effectiveTargetDate: IsoCalendarDate | null;
  readonly completed: boolean;
}

export function computeLocalThreadSlip(input: {
  readonly rollup: ThreadProgressRollup;
  readonly threadProgressById?: ReadonlyMap<ThreadId, ThreadProgressRollup> | undefined;
  readonly todayIso: IsoCalendarDate;
}): RoadmapSlipStatus | null {
  const { rollup, threadProgressById, todayIso } = input;
  if (rollup.status === "completed" || rollup.dependsOnThreadIds.length === 0) return null;

  const causeByPredecessorId = new Map<
    string,
    { readonly title: string; readonly targetDate: IsoCalendarDate }
  >();
  for (const cause of rollup.slip?.causes ?? []) {
    if (!causeByPredecessorId.has(cause.predecessorId)) {
      causeByPredecessorId.set(cause.predecessorId, {
        title: cause.predecessorTitle,
        targetDate: cause.predecessorTargetDate,
      });
    }
  }

  const predecessors: Array<RoadmapSlipPredecessorInfo> = [];
  for (const depId of rollup.dependsOnThreadIds) {
    const predRollup = threadProgressById?.get(depId);
    if (predRollup !== undefined) {
      predecessors.push({
        id: depId,
        kind: "thread",
        title: predRollup.title,
        targetDate: predRollup.targetDate,
        completed: predRollup.status === "completed",
      });
      continue;
    }
    const fallbackCause = causeByPredecessorId.get(depId);
    if (fallbackCause !== undefined) {
      predecessors.push({
        id: depId,
        kind: "thread",
        title: fallbackCause.title,
        targetDate: fallbackCause.targetDate,
        completed: false,
      });
    }
  }

  return computeRoadmapSlipStatus({
    dependentCompleted: false,
    dependentStartDate: rollup.startDate,
    predecessors,
    todayIso,
  });
}

export function recomputeInitiativesSlipForToday(input: {
  readonly initiatives: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly threadProgressById?: ReadonlyMap<ThreadId, ThreadProgressRollup> | undefined;
  readonly todayIso: IsoCalendarDate;
}): ReadonlyArray<RoadmapInitiativeSummary> {
  const { initiatives, threadProgressById, todayIso } = input;
  const initiativeById = new Map(initiatives.map((item) => [item.id, item] as const));
  const barInfoByThreadId = new Map<
    ThreadId,
    {
      readonly title: string;
      readonly scheduledTargetDate: IsoCalendarDate | null;
      readonly completed: boolean;
    }
  >();

  for (const initiative of initiatives) {
    for (const thread of initiative.threads) {
      if (!barInfoByThreadId.has(thread.threadId)) {
        barInfoByThreadId.set(thread.threadId, {
          title: thread.title,
          scheduledTargetDate:
            thread.scheduledTargetDate !== undefined
              ? thread.scheduledTargetDate
              : thread.targetDate,
          completed: thread.status === "completed",
        });
      }
    }
  }

  return initiatives.map((initiative) => {
    const initPredecessors: Array<RoadmapSlipPredecessorInfo> = [];
    for (const depId of initiative.dependsOnInitiativeIds) {
      const predInit = initiativeById.get(depId);
      if (predInit === undefined) continue;
      initPredecessors.push({
        id: predInit.id,
        kind: "initiative",
        title: predInit.title,
        targetDate: predInit.targetDate,
        completed: predInit.status === "completed",
      });
    }
    const initSlip = computeRoadmapSlipStatus({
      dependentCompleted: initiative.status === "completed",
      dependentStartDate: initiative.startDate,
      predecessors: initPredecessors,
      todayIso,
    });

    const threads = initiative.threads.map((thread) => {
      if (thread.dependsOnThreadIds.length === 0) {
        return thread.slip === null ? thread : { ...thread, slip: null };
      }
      const rollup = threadProgressById?.get(thread.threadId);
      if (rollup !== undefined) {
        const nextSlip = computeLocalThreadSlip({ rollup, threadProgressById, todayIso });
        return { ...thread, slip: nextSlip };
      }
      const fallbackCauseById = new Map<
        string,
        { readonly title: string; readonly targetDate: IsoCalendarDate }
      >();
      for (const cause of thread.slip?.causes ?? []) {
        if (!fallbackCauseById.has(cause.predecessorId)) {
          fallbackCauseById.set(cause.predecessorId, {
            title: cause.predecessorTitle,
            targetDate: cause.predecessorTargetDate,
          });
        }
      }
      const threadPredecessors: Array<RoadmapSlipPredecessorInfo> = [];
      for (const depId of thread.dependsOnThreadIds) {
        const predRollup = threadProgressById?.get(depId);
        if (predRollup !== undefined) {
          threadPredecessors.push({
            id: depId,
            kind: "thread",
            title: predRollup.title,
            targetDate: predRollup.targetDate,
            completed: predRollup.status === "completed",
          });
          continue;
        }
        const predBar = barInfoByThreadId.get(depId);
        if (predBar !== undefined) {
          threadPredecessors.push({
            id: depId,
            kind: "thread",
            title: predBar.title,
            targetDate: predBar.scheduledTargetDate,
            completed: predBar.completed,
          });
          continue;
        }
        const fallbackCause = fallbackCauseById.get(depId);
        if (fallbackCause !== undefined) {
          threadPredecessors.push({
            id: depId,
            kind: "thread",
            title: fallbackCause.title,
            targetDate: fallbackCause.targetDate,
            completed: false,
          });
        }
      }
      const dependentStartDate =
        thread.scheduledStartDate !== undefined ? thread.scheduledStartDate : thread.startDate;
      const nextSlip = computeRoadmapSlipStatus({
        dependentCompleted: thread.status === "completed",
        dependentStartDate,
        predecessors: threadPredecessors,
        todayIso,
      });
      return { ...thread, slip: nextSlip };
    });

    return {
      ...initiative,
      slip: initSlip,
      threads,
    };
  });
}

export function buildGanttDependencyLayout(input: {
  readonly initiatives: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly collapsedIds: ReadonlySet<RoadmapInitiativeId>;
  readonly geometry: GanttTimelineGeometry;
  readonly previewDates: ReadonlyMap<string, GanttDateRange>;
  readonly todayIso: IsoCalendarDate;
}): {
  readonly totalHeightPx: number;
  readonly edges: ReadonlyArray<GanttDependencyEdge>;
} {
  const initiativeNodes = new Map<string, PositionedNode>();
  const globalThreadNodes = new Map<string, PositionedNode>();
  const initiativeThreadNodes = new Map<string, Map<string, PositionedNode>>();
  let yOffset = 0;

  for (const initiative of input.initiatives) {
    const initNodeKey = `initiative:${initiative.id}`;
    const initRange = input.previewDates.get(initNodeKey) ?? {
      startDate: initiative.startDate,
      targetDate: initiative.targetDate,
    };
    const initPlacement = computeBarPlacement(
      input.geometry,
      initRange.startDate,
      initRange.targetDate,
    );
    initiativeNodes.set(initiative.id, {
      nodeKey: initNodeKey,
      kind: "initiative",
      id: initiative.id,
      leftPx: initPlacement.leftPx,
      rightPx: initPlacement.leftPx + initPlacement.widthPx,
      centerY: yOffset + GANTT_INITIATIVE_ROW_HEIGHT_PX / 2,
      rowHeight: GANTT_INITIATIVE_ROW_HEIGHT_PX,
      effectiveStartDate: initRange.startDate,
      effectiveTargetDate: initRange.targetDate,
      completed: initiative.status === "completed",
    });
    yOffset += GANTT_INITIATIVE_ROW_HEIGHT_PX;

    if (!input.collapsedIds.has(initiative.id)) {
      if (initiative.threads.length === 0) {
        yOffset += GANTT_EMPTY_THREADS_ROW_HEIGHT_PX;
      } else {
        const localMap = new Map<string, PositionedNode>();
        for (const thread of initiative.threads) {
          const threadNodeKey = `thread:${thread.threadId}`;
          const previewRange = input.previewDates.get(threadNodeKey);
          const threadRange = previewRange ?? {
            startDate: thread.startDate,
            targetDate: thread.targetDate,
          };
          const threadPlacement = computeBarPlacement(
            input.geometry,
            threadRange.startDate,
            threadRange.targetDate,
          );
          const effectiveStartDate =
            previewRange !== undefined
              ? previewRange.startDate
              : thread.scheduledStartDate !== undefined
                ? thread.scheduledStartDate
                : thread.startDate;
          const effectiveTargetDate =
            previewRange !== undefined
              ? previewRange.targetDate
              : thread.scheduledTargetDate !== undefined
                ? thread.scheduledTargetDate
                : thread.targetDate;
          const node: PositionedNode = {
            nodeKey: threadNodeKey,
            kind: "thread",
            id: thread.threadId,
            leftPx: threadPlacement.leftPx,
            rightPx: threadPlacement.leftPx + threadPlacement.widthPx,
            centerY: yOffset + GANTT_THREAD_ROW_HEIGHT_PX / 2,
            rowHeight: GANTT_THREAD_ROW_HEIGHT_PX,
            effectiveStartDate,
            effectiveTargetDate,
            completed: thread.status === "completed",
          };
          localMap.set(thread.threadId, node);
          if (!globalThreadNodes.has(thread.threadId)) {
            globalThreadNodes.set(thread.threadId, node);
          }
          yOffset += GANTT_THREAD_ROW_HEIGHT_PX;
        }
        initiativeThreadNodes.set(initiative.id, localMap);
      }
    }
  }

  const edges: Array<GanttDependencyEdge> = [];
  const seenEdges = new Set<string>();

  const computeEdgeSlip = (from: PositionedNode, to: PositionedNode): number => {
    if (from.completed || to.completed) return 0;
    const overdue =
      from.effectiveTargetDate !== null && from.effectiveTargetDate < input.todayIso
        ? calendarDayDiff(from.effectiveTargetDate, input.todayIso)
        : 0;
    const overlap =
      from.effectiveTargetDate !== null &&
      to.effectiveStartDate !== null &&
      to.effectiveStartDate < from.effectiveTargetDate
        ? calendarDayDiff(to.effectiveStartDate, from.effectiveTargetDate)
        : 0;
    return Math.max(overdue, overlap);
  };

  for (const initiative of input.initiatives) {
    const toInit = initiativeNodes.get(initiative.id);
    if (toInit !== undefined) {
      for (const depId of initiative.dependsOnInitiativeIds) {
        const fromInit = initiativeNodes.get(depId);
        if (fromInit === undefined) continue;
        const edgeKey = `init:${depId}->${initiative.id}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        const slipDays = computeEdgeSlip(fromInit, toInit);
        edges.push({
          key: edgeKey,
          kind: "initiative",
          fromId: depId,
          toId: initiative.id,
          fromNodeKey: fromInit.nodeKey,
          toNodeKey: toInit.nodeKey,
          path: computeDependencyConnectorPath(
            { x: fromInit.rightPx, y: fromInit.centerY, rowHeight: fromInit.rowHeight },
            { x: toInit.leftPx, y: toInit.centerY, rowHeight: toInit.rowHeight },
          ),
          arrowTipX: toInit.leftPx,
          arrowTipY: toInit.centerY,
          isBlocking: slipDays > 0,
          slipDays,
        });
      }
    }

    if (input.collapsedIds.has(initiative.id)) continue;
    const localMap = initiativeThreadNodes.get(initiative.id);
    if (localMap === undefined) continue;
    for (const thread of initiative.threads) {
      const toThread = localMap.get(thread.threadId);
      if (toThread === undefined) continue;
      for (const depId of thread.dependsOnThreadIds) {
        const fromThread = localMap.get(depId) ?? globalThreadNodes.get(depId);
        if (fromThread === undefined) continue;
        const edgeKey = `thread:${initiative.id}:${depId}->${thread.threadId}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        const slipDays = computeEdgeSlip(fromThread, toThread);
        edges.push({
          key: edgeKey,
          kind: "thread",
          fromId: depId,
          toId: thread.threadId,
          fromNodeKey: fromThread.nodeKey,
          toNodeKey: toThread.nodeKey,
          path: computeDependencyConnectorPath(
            { x: fromThread.rightPx, y: fromThread.centerY, rowHeight: fromThread.rowHeight },
            { x: toThread.leftPx, y: toThread.centerY, rowHeight: toThread.rowHeight },
          ),
          arrowTipX: toThread.leftPx,
          arrowTipY: toThread.centerY,
          isBlocking: slipDays > 0,
          slipDays,
        });
      }
    }
  }

  return {
    totalHeightPx: yOffset,
    edges,
  };
}

export function collectConnectedDependencyNodes(
  nodeKey: string | null,
  edges: ReadonlyArray<GanttDependencyEdge>,
): ReadonlySet<string> {
  if (nodeKey === null) return new Set();
  const connected = new Set<string>([nodeKey]);
  const forward = new Map<string, Array<string>>();
  const backward = new Map<string, Array<string>>();
  for (const edge of edges) {
    const f = forward.get(edge.fromNodeKey);
    if (f === undefined) forward.set(edge.fromNodeKey, [edge.toNodeKey]);
    else f.push(edge.toNodeKey);
    const b = backward.get(edge.toNodeKey);
    if (b === undefined) backward.set(edge.toNodeKey, [edge.fromNodeKey]);
    else b.push(edge.fromNodeKey);
  }
  const walk = (adj: ReadonlyMap<string, ReadonlyArray<string>>) => {
    const stack = [nodeKey];
    while (stack.length > 0) {
      const current = stack.pop()!;
      for (const next of adj.get(current) ?? []) {
        if (!connected.has(next)) {
          connected.add(next);
          stack.push(next);
        }
      }
    }
  };
  walk(forward);
  walk(backward);
  return connected;
}
