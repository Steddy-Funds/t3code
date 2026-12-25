import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const RoadmapInitiativeId = TrimmedNonEmptyString.pipe(Schema.brand("RoadmapInitiativeId"));
export type RoadmapInitiativeId = typeof RoadmapInitiativeId.Type;

export const ProgressCheckpointId = TrimmedNonEmptyString.pipe(
  Schema.brand("ProgressCheckpointId"),
);
export type ProgressCheckpointId = typeof ProgressCheckpointId.Type;

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function isValidIsoCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const maxDay = month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month] ?? 0);
  return day <= maxDay;
}

export const IsoCalendarDate = Schema.String.check(
  Schema.makeFilter((value: string) => isValidIsoCalendarDate(value), {
    expected: "a valid YYYY-MM-DD calendar date",
    toJsonSchema: () => [{ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, true],
  }),
);
export type IsoCalendarDate = typeof IsoCalendarDate.Type;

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

export function dayNumberToDateParts(dayNumber: number): {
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

export function calendarDayDiff(earlierIso: IsoCalendarDate, laterIso: IsoCalendarDate): number {
  return isoDateToDayNumber(laterIso) - isoDateToDayNumber(earlierIso);
}

export function findDependencyCycle<Id extends string>(
  nodeId: Id,
  proposedDependsOn: ReadonlyArray<Id>,
  existingGraph: ReadonlyMap<Id, ReadonlyArray<Id>>,
): ReadonlyArray<Id> | null {
  for (const dep of proposedDependsOn) {
    if (dep === nodeId) {
      return [nodeId, nodeId];
    }
  }

  const visited = new Set<Id>();
  const path: Array<Id> = [nodeId];

  const dfs = (current: Id): ReadonlyArray<Id> | null => {
    if (current === nodeId) {
      return [...path, nodeId];
    }
    if (visited.has(current)) return null;
    visited.add(current);
    path.push(current);
    const deps = existingGraph.get(current) ?? [];
    for (const next of deps) {
      const cycle = dfs(next);
      if (cycle !== null) return cycle;
    }
    path.pop();
    return null;
  };

  for (const dep of proposedDependsOn) {
    const cycle = dfs(dep);
    if (cycle !== null) return cycle;
  }
  return null;
}

export const NonNegativeScore = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export type NonNegativeScore = typeof NonNegativeScore.Type;

export const ProgressPercent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
export type ProgressPercent = typeof ProgressPercent.Type;

export const ProgressStatus = Schema.Literals([
  "not_started",
  "in_progress",
  "blocked",
  "completed",
]);
export type ProgressStatus = typeof ProgressStatus.Type;

export const RoadmapInitiativeStatus = Schema.Literals([
  "planned",
  "active",
  "at_risk",
  "completed",
  "paused",
]);
export type RoadmapInitiativeStatus = typeof RoadmapInitiativeStatus.Type;

export const ProgressCheckpoint = Schema.Struct({
  id: ProgressCheckpointId,
  label: TrimmedNonEmptyString,
  points: NonNegativeScore,
  done: Schema.Boolean,
  completedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type ProgressCheckpoint = typeof ProgressCheckpoint.Type;

export const ProgressCheckpointInput = Schema.Struct({
  id: Schema.optionalKey(TrimmedNonEmptyString),
  label: TrimmedNonEmptyString,
  points: NonNegativeScore,
  done: Schema.optionalKey(Schema.Boolean),
});
export type ProgressCheckpointInput = typeof ProgressCheckpointInput.Type;

export const RoadmapSlipKind = Schema.Literals(["overlap", "overdue_prerequisite"]);
export type RoadmapSlipKind = typeof RoadmapSlipKind.Type;

export const RoadmapSlipCause = Schema.Struct({
  predecessorId: TrimmedNonEmptyString,
  predecessorKind: Schema.Literals(["thread", "initiative"]),
  predecessorTitle: Schema.String,
  kind: RoadmapSlipKind,
  slipDays: NonNegativeInt,
  predecessorTargetDate: IsoCalendarDate,
});
export type RoadmapSlipCause = typeof RoadmapSlipCause.Type;

export const RoadmapSlipStatus = Schema.Struct({
  atRisk: Schema.Boolean,
  maxSlipDays: NonNegativeInt,
  blockingPredecessorIds: Schema.Array(TrimmedNonEmptyString),
  causes: Schema.Array(RoadmapSlipCause),
});
export type RoadmapSlipStatus = typeof RoadmapSlipStatus.Type;

export interface RoadmapSlipPredecessorInfo {
  readonly id: string;
  readonly kind: "thread" | "initiative";
  readonly title: string;
  readonly targetDate: IsoCalendarDate | null;
  readonly completed: boolean;
}

export function computeRoadmapSlipStatus(input: {
  readonly dependentCompleted: boolean;
  readonly dependentStartDate: IsoCalendarDate | null;
  readonly predecessors: ReadonlyArray<RoadmapSlipPredecessorInfo>;
  readonly todayIso: IsoCalendarDate;
}): RoadmapSlipStatus | null {
  if (input.dependentCompleted || input.predecessors.length === 0) return null;
  const causes: Array<RoadmapSlipCause> = [];
  for (const predecessor of input.predecessors) {
    if (predecessor.completed || predecessor.targetDate === null) continue;
    if (predecessor.targetDate < input.todayIso) {
      causes.push({
        predecessorId: predecessor.id,
        predecessorKind: predecessor.kind,
        predecessorTitle: predecessor.title,
        kind: "overdue_prerequisite",
        slipDays: calendarDayDiff(predecessor.targetDate, input.todayIso),
        predecessorTargetDate: predecessor.targetDate,
      });
    }
    if (input.dependentStartDate !== null && input.dependentStartDate < predecessor.targetDate) {
      causes.push({
        predecessorId: predecessor.id,
        predecessorKind: predecessor.kind,
        predecessorTitle: predecessor.title,
        kind: "overlap",
        slipDays: calendarDayDiff(input.dependentStartDate, predecessor.targetDate),
        predecessorTargetDate: predecessor.targetDate,
      });
    }
  }
  if (causes.length === 0) return null;
  let maxSlipDays = 0;
  const blockingPredecessorIds = new Set<string>();
  for (const cause of causes) {
    if (cause.slipDays > maxSlipDays) maxSlipDays = cause.slipDays;
    blockingPredecessorIds.add(cause.predecessorId);
  }
  return {
    atRisk: true,
    maxSlipDays,
    blockingPredecessorIds: [...blockingPredecessorIds],
    causes,
  };
}

export const ThreadProgressRecord = Schema.Struct({
  threadId: ThreadId,
  managed: Schema.Boolean,
  pointsTotal: NonNegativeScore,
  pointsCompleted: NonNegativeScore,
  scoreLabel: Schema.NullOr(TrimmedNonEmptyString),
  status: ProgressStatus,
  checkpoints: Schema.Array(ProgressCheckpoint),
  startDate: Schema.NullOr(IsoCalendarDate),
  targetDate: Schema.NullOr(IsoCalendarDate),
  dependsOnThreadIds: Schema.Array(ThreadId),
  updatedAt: IsoDateTime,
});
export type ThreadProgressRecord = typeof ThreadProgressRecord.Type;

export const ThreadProgressChildContribution = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: ProgressStatus,
  managed: Schema.Boolean,
  ownPointsTotal: NonNegativeScore,
  ownPointsCompleted: NonNegativeScore,
  pointsTotal: NonNegativeScore,
  pointsCompleted: NonNegativeScore,
  percent: ProgressPercent,
  scoreLabel: Schema.NullOr(TrimmedNonEmptyString),
  checkpointsTotal: NonNegativeInt,
  checkpointsCompleted: NonNegativeInt,
  descendantCount: NonNegativeInt,
});
export type ThreadProgressChildContribution = typeof ThreadProgressChildContribution.Type;

export const ThreadProgressRollup = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  parentThreadId: Schema.NullOr(ThreadId),
  managed: Schema.Boolean,
  hasScore: Schema.Boolean,
  status: ProgressStatus,
  scoreLabel: Schema.NullOr(TrimmedNonEmptyString),
  ownPointsTotal: NonNegativeScore,
  ownPointsCompleted: NonNegativeScore,
  pointsTotal: NonNegativeScore,
  pointsCompleted: NonNegativeScore,
  percent: ProgressPercent,
  checkpoints: Schema.Array(ProgressCheckpoint),
  checkpointsTotal: NonNegativeInt,
  checkpointsCompleted: NonNegativeInt,
  startDate: Schema.NullOr(IsoCalendarDate),
  targetDate: Schema.NullOr(IsoCalendarDate),
  dependsOnThreadIds: Schema.Array(ThreadId),
  slip: Schema.NullOr(RoadmapSlipStatus),
  updatedAt: IsoDateTime,
  childContributions: Schema.Array(ThreadProgressChildContribution),
  initiativeIds: Schema.Array(RoadmapInitiativeId),
});
export type ThreadProgressRollup = typeof ThreadProgressRollup.Type;

export const RoadmapInitiativeRecord = Schema.Struct({
  id: RoadmapInitiativeId,
  title: TrimmedNonEmptyString,
  description: Schema.NullOr(Schema.String),
  startDate: IsoCalendarDate,
  targetDate: IsoCalendarDate,
  status: RoadmapInitiativeStatus,
  scoreLabel: Schema.NullOr(TrimmedNonEmptyString),
  registeredThreadIds: Schema.Array(ThreadId),
  dependsOnInitiativeIds: Schema.Array(RoadmapInitiativeId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RoadmapInitiativeRecord = typeof RoadmapInitiativeRecord.Type;

export const RoadmapInitiativeThreadBar = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  parentThreadId: Schema.NullOr(ThreadId),
  registeredDirectly: Schema.Boolean,
  depth: NonNegativeInt,
  status: ProgressStatus,
  scoreLabel: Schema.NullOr(TrimmedNonEmptyString),
  pointsTotal: NonNegativeScore,
  pointsCompleted: NonNegativeScore,
  percent: ProgressPercent,
  startDate: IsoCalendarDate,
  targetDate: IsoCalendarDate,
  scheduledStartDate: Schema.optionalKey(Schema.NullOr(IsoCalendarDate)),
  scheduledTargetDate: Schema.optionalKey(Schema.NullOr(IsoCalendarDate)),
  checkpoints: Schema.Array(ProgressCheckpoint),
  checkpointsTotal: NonNegativeInt,
  checkpointsCompleted: NonNegativeInt,
  dependsOnThreadIds: Schema.Array(ThreadId),
  slip: Schema.NullOr(RoadmapSlipStatus),
});
export type RoadmapInitiativeThreadBar = typeof RoadmapInitiativeThreadBar.Type;

export const RoadmapInitiativeSummary = Schema.Struct({
  id: RoadmapInitiativeId,
  title: TrimmedNonEmptyString,
  description: Schema.NullOr(Schema.String),
  startDate: IsoCalendarDate,
  targetDate: IsoCalendarDate,
  status: RoadmapInitiativeStatus,
  scoreLabel: Schema.NullOr(TrimmedNonEmptyString),
  registeredThreadIds: Schema.Array(ThreadId),
  dependsOnInitiativeIds: Schema.Array(RoadmapInitiativeId),
  slip: Schema.NullOr(RoadmapSlipStatus),
  pointsTotal: NonNegativeScore,
  pointsCompleted: NonNegativeScore,
  percent: ProgressPercent,
  checkpointsTotal: NonNegativeInt,
  checkpointsCompleted: NonNegativeInt,
  contributingThreadCount: NonNegativeInt,
  threads: Schema.Array(RoadmapInitiativeThreadBar),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RoadmapInitiativeSummary = typeof RoadmapInitiativeSummary.Type;

export const RoadmapScoreUnitTotal = Schema.Struct({
  unit: TrimmedNonEmptyString,
  pointsTotal: NonNegativeScore,
  pointsCompleted: NonNegativeScore,
  percent: ProgressPercent,
});
export type RoadmapScoreUnitTotal = typeof RoadmapScoreUnitTotal.Type;

export const RoadmapSnapshot = Schema.Struct({
  threadProgress: Schema.Array(ThreadProgressRollup),
  initiatives: Schema.Array(RoadmapInitiativeSummary),
  summaryTotals: Schema.Array(RoadmapScoreUnitTotal),
  generatedAt: IsoDateTime,
});
export type RoadmapSnapshot = typeof RoadmapSnapshot.Type;

export const RoadmapGetThreadProgressInput = Schema.Struct({
  threadId: ThreadId,
});
export type RoadmapGetThreadProgressInput = typeof RoadmapGetThreadProgressInput.Type;

export const RoadmapUpdateThreadProgressInput = Schema.Struct({
  threadId: ThreadId,
  managed: Schema.optionalKey(Schema.Boolean),
  pointsTotal: Schema.optionalKey(NonNegativeScore),
  pointsCompleted: Schema.optionalKey(NonNegativeScore),
  scoreLabel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  status: Schema.optionalKey(ProgressStatus),
  checkpoints: Schema.optionalKey(Schema.Array(ProgressCheckpointInput)),
  startDate: Schema.optionalKey(Schema.NullOr(IsoCalendarDate)),
  targetDate: Schema.optionalKey(Schema.NullOr(IsoCalendarDate)),
  dependsOnThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
});
export type RoadmapUpdateThreadProgressInput = typeof RoadmapUpdateThreadProgressInput.Type;

export const RoadmapAddCheckpointInput = Schema.Struct({
  threadId: ThreadId,
  label: TrimmedNonEmptyString,
  points: NonNegativeScore,
  done: Schema.optionalKey(Schema.Boolean),
});
export type RoadmapAddCheckpointInput = typeof RoadmapAddCheckpointInput.Type;

export const RoadmapToggleCheckpointInput = Schema.Struct({
  threadId: ThreadId,
  checkpointId: ProgressCheckpointId,
  done: Schema.Boolean,
});
export type RoadmapToggleCheckpointInput = typeof RoadmapToggleCheckpointInput.Type;

export const RoadmapDeleteCheckpointInput = Schema.Struct({
  threadId: ThreadId,
  checkpointId: ProgressCheckpointId,
});
export type RoadmapDeleteCheckpointInput = typeof RoadmapDeleteCheckpointInput.Type;

export const RoadmapUpsertInitiativeInput = Schema.Struct({
  id: Schema.optionalKey(RoadmapInitiativeId),
  title: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  startDate: IsoCalendarDate,
  targetDate: IsoCalendarDate,
  status: Schema.optionalKey(RoadmapInitiativeStatus),
  scoreLabel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  registeredThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  dependsOnInitiativeIds: Schema.optionalKey(Schema.Array(RoadmapInitiativeId)),
});
export type RoadmapUpsertInitiativeInput = typeof RoadmapUpsertInitiativeInput.Type;

export const RoadmapDeleteInitiativeInput = Schema.Struct({
  initiativeId: RoadmapInitiativeId,
});
export type RoadmapDeleteInitiativeInput = typeof RoadmapDeleteInitiativeInput.Type;

export const RoadmapSetInitiativeThreadsInput = Schema.Struct({
  initiativeId: RoadmapInitiativeId,
  threadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  addThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  removeThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
});
export type RoadmapSetInitiativeThreadsInput = typeof RoadmapSetInitiativeThreadsInput.Type;

export class RoadmapError extends Schema.TaggedError<RoadmapError>()("RoadmapError", {
  reason: Schema.Literals(["not-found", "invalid", "unavailable"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export function formatScoreUnit(scoreLabel: string | null | undefined): string {
  const trimmed = scoreLabel?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "pts";
}

export function formatScoreNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}
