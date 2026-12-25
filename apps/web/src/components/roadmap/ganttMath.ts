import type {
  IsoCalendarDate,
  ProgressCheckpoint,
  RoadmapInitiativeSummary,
} from "@t3tools/contracts";

export type GanttZoomLevel = "days" | "weeks" | "months";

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

export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
  return Math.max(1000, nextMidnight.getTime() - now.getTime());
}

export function isoDateToDayNumber(iso: string): number {
  const parts = iso.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const adjustedYear = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(adjustedYear / 400);
  const yearOfEra = adjustedYear - era * 400;
  const monthPrime = month + (month > 2 ? -3 : 9);
  const dayOfYear = Math.floor((153 * monthPrime + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function dayNumberToDateParts(dayNumber: number): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  const z = dayNumber + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

export function dayNumberToIsoDate(dayNumber: number): IsoCalendarDate {
  const { year, month, day } = dayNumberToDateParts(dayNumber);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function addCalendarDays(iso: IsoCalendarDate, deltaDays: number): IsoCalendarDate {
  return dayNumberToIsoDate(isoDateToDayNumber(iso) + deltaDays);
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
