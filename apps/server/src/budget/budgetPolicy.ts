import { explicitThreadPriority } from "@t3tools/contracts";
import type {
  ThreadBudget,
  ThreadBudgetAlerts,
  ThreadBudgetDueAbove,
  ThreadBudgetErrorReason,
  ThreadBudgetSettings,
  ThreadBudgetStop,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const FIRST_WARNING_PERCENT = 90;
const GO_ON_PERCENT = 25;
const SHORTEST_SPAN_MS = 60_000;
const GO_ON_ROUNDING_MS = 5 * 60_000;
const USD_PER_CENT = 0.01;
const MINUTE_MS = 60_000;
const LONGEST_LATE_MS = 24 * 60 * MINUTE_MS;

const roundUp = (value: number, to: number) => {
  const perUnit = 1 / to;
  return to < 1
    ? Math.ceil(Number((value * perUnit).toFixed(6))) / Math.round(perUnit)
    : Math.ceil(value / to) * to;
};

export interface BudgetStops {
  readonly stopUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
}

const later = (a: DateTime.Utc, b: DateTime.Utc | undefined) =>
  b !== undefined && DateTime.isGreaterThan(b, a) ? b : a;

export const stopsOf = (
  { usd, dueAt, hard, wentOnTo }: BudgetFigures,
  isTop: boolean,
  { overPercent }: ThreadBudgetSettings,
): BudgetStops => ({
  stopUsd:
    usd === null
      ? null
      : Math.max(hard ? usd : (usd * (100 + overPercent)) / 100, wentOnTo.usd ?? 0),
  stopAt: dueAt !== null && (hard || (isTop && usd === null)) ? later(dueAt, wentOnTo.at) : null,
});

export const dueOf = ({ dueAt, wentOnTo }: Pick<ThreadBudget, "dueAt" | "wentOnTo">) =>
  dueAt === null ? null : later(dueAt, wentOnTo.at);

export const budgetResumeOrder = (thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly budget?: Pick<ThreadBudget, "dueAt" | "wentOnTo"> | null | undefined;
}) => ({
  tier: { high: 0, normal: 1, low: 2 }[explicitThreadPriority(thread)],
  due: (thread.budget && dueOf(thread.budget))?.epochMilliseconds ?? Number.POSITIVE_INFINITY,
});

export type BudgetResumeOrder = ReturnType<typeof budgetResumeOrder>;

export const compareBudgetResumes = (a: BudgetResumeOrder, b: BudgetResumeOrder) =>
  a.tier - b.tier || (a.due === b.due ? 0 : a.due - b.due);

export function inBudgetOrder<T>(
  items: ReadonlyArray<T>,
  orderOf: (item: T) => BudgetResumeOrder | undefined,
) {
  const held = items.filter((item) => orderOf(item) !== undefined);
  if (held.length < 2) return items;
  held.sort((a, b) => compareBudgetResumes(orderOf(a)!, orderOf(b)!));
  let next = 0;
  return items.map((item) => (orderOf(item) === undefined ? item : held[next++]!));
}

export const isAhead = (at: DateTime.Utc | null, now: DateTime.Utc): at is DateTime.Utc =>
  at !== null && DateTime.isGreaterThan(at, now);

export const figuresDueBy = (
  { usd, dueAt, hard, wentOnTo }: BudgetFigures,
  limit: DateTime.Utc | null,
  now: DateTime.Utc,
): BudgetFigures | null => {
  if (limit === null || dueAt === null) return null;
  const figures = { usd, dueAt, hard, wentOnTo };
  const endsAtLimit = figuresNamedIn(figures, { dueAt: limit });
  if (DateTime.isGreaterThan(dueAt, limit)) return endsAtLimit;
  const goesPast = wentOnTo.at !== undefined && DateTime.isGreaterThan(wentOnTo.at, limit);
  if (!goesPast || !isAhead(limit, now)) return null;
  return sameTime(dueAt, limit)
    ? endsAtLimit
    : { ...figures, wentOnTo: { ...wentOnTo, at: limit } };
};

const spanStartOf = ({ startedAt, dueFrom }: Pick<ThreadBudget, "startedAt" | "dueFrom">) =>
  dueFrom ?? startedAt;

const spanMs = (budget: Pick<ThreadBudget, "startedAt" | "dueFrom">, dueAt: DateTime.Utc) =>
  Math.max(SHORTEST_SPAN_MS, dueAt.epochMilliseconds - spanStartOf(budget).epochMilliseconds);

export interface BudgetStanding extends BudgetStops {
  readonly usedUsd: number;
  readonly usdPercent: number;
  readonly duePercent: number;
  readonly isOutOfMoney: boolean;
  readonly isOutOfTime: boolean;
}

export const standingOf = (
  budget: ThreadBudget,
  at: {
    readonly usedUsd: number;
    readonly now: DateTime.Utc;
    readonly isTop: boolean;
    readonly settings: ThreadBudgetSettings;
  },
): BudgetStanding => {
  const { usd } = budget;
  const dueAt = dueOf(budget);
  const stops = stopsOf(budget, at.isTop, at.settings);
  const goneMs = at.now.epochMilliseconds - spanStartOf(budget).epochMilliseconds;
  return {
    ...stops,
    usedUsd: at.usedUsd,
    usdPercent: usd === null ? 0 : (at.usedUsd * 100) / usd,
    duePercent: dueAt === null ? 0 : (goneMs * 100) / spanMs(budget, dueAt),
    isOutOfMoney: stops.stopUsd !== null && at.usedUsd >= stops.stopUsd,
    isOutOfTime: stops.stopAt !== null && DateTime.isGreaterThanOrEqualTo(at.now, stops.stopAt),
  };
};

const stepReached = (percent: number, every: number) => {
  if (percent < FIRST_WARNING_PERCENT) return 0;
  const onGrid =
    FIRST_WARNING_PERCENT + Math.floor((percent - FIRST_WARNING_PERCENT) / every) * every;
  return percent >= 100 ? Math.max(100, onGrid) : onGrid;
};

export const stepsReached = (
  { usdPercent, duePercent, stopAt }: BudgetStanding,
  { warnEveryPercent, overPercent }: ThreadBudgetSettings,
): ThreadBudget["warnedPercent"] => ({
  usd: stepReached(usdPercent, warnEveryPercent),
  due: stepReached(
    stopAt === null ? Math.min(duePercent, 100 + overPercent) : duePercent,
    warnEveryPercent,
  ),
});

export interface BudgetWarning {
  readonly warnedPercent: ThreadBudget["warnedPercent"];
  readonly isMoney: boolean;
  readonly isDue: boolean;
  readonly reachesWhole: boolean;
}

export const warningOf = (
  { warnedPercent }: Pick<ThreadBudget, "warnedPercent">,
  standing: BudgetStanding,
  settings: ThreadBudgetSettings,
): BudgetWarning | null => {
  const { usd, due } = stepsReached(standing, settings);
  const isMoney = usd > warnedPercent.usd;
  const isDue = due > warnedPercent.due;
  if (!isMoney && !isDue) return null;
  return {
    warnedPercent: {
      usd: Math.max(usd, warnedPercent.usd),
      due: Math.max(due, warnedPercent.due),
    },
    isMoney,
    isDue,
    reachesWhole:
      (isMoney && usd >= 100 && warnedPercent.usd < 100) ||
      (isDue && due >= 100 && warnedPercent.due < 100),
  };
};

type AlertKind = keyof ThreadBudgetAlerts;

const kindsReached = (
  { usd, dueAt }: Pick<ThreadBudget, "usd" | "dueAt">,
  { usdPercent, duePercent, isOutOfMoney, isOutOfTime }: BudgetStanding,
  { tellUserOverPercent, tellUserLatePercent }: ThreadBudgetSettings,
): Readonly<Record<AlertKind, boolean>> => ({
  over: usd !== null && usdPercent >= 100 + tellUserOverPercent,
  late: dueAt !== null && duePercent >= 100 + tellUserLatePercent,
  stopped: isOutOfMoney || isOutOfTime,
});

export interface BudgetUserEvent {
  readonly kinds: ReadonlyArray<AlertKind>;
  readonly key: string;
}

export const userEventsOf = (
  budget: Pick<ThreadBudget, "id" | "usd" | "dueAt" | "changedAt" | "alerts">,
  standing: BudgetStanding,
  settings: ThreadBudgetSettings,
): ReadonlyArray<BudgetUserEvent> => {
  const reached = kindsReached(budget, standing, settings);
  const isNew = (kind: AlertKind) => reached[kind] && budget.alerts?.[kind] === undefined;
  const keyOf = (kind: AlertKind) => `${budget.id}:${kind}:${budget.changedAt.epochMilliseconds}`;
  const saidByStop = (["over", "late"] as const).filter(isNew);
  if (isNew("stopped")) return [{ kinds: ["stopped", ...saidByStop], key: keyOf("stopped") }];
  if (reached.stopped) return [];
  return saidByStop.map((kind) => ({ kinds: [kind], key: keyOf(kind) }));
};

export const alertsStillOn = (
  alerts: ThreadBudgetAlerts | undefined,
  budget: Pick<ThreadBudget, "usd" | "dueAt">,
  standing: BudgetStanding,
  settings: ThreadBudgetSettings,
): ThreadBudgetAlerts | undefined => {
  if (alerts === undefined) return undefined;
  const reached = kindsReached(budget, standing, settings);
  const { over, late, stopped } = alerts;
  const on = {
    ...(over && reached.over && { over }),
    ...(late && reached.late && { late }),
    ...(stopped && reached.stopped && { stopped }),
  };
  return Object.keys(on).length === 0 ? undefined : on;
};

export const managerWakeOf = (
  budget: Pick<ThreadBudget, "id" | "dueAt" | "wentOnTo">,
  { duePercent }: Pick<BudgetStanding, "duePercent">,
) => {
  const dueAt = dueOf(budget);
  if (dueAt === null || duePercent < 100) return null;
  const isSecond = duePercent >= 125;
  return { isSecond, key: `${budget.id}:manager:${dueAt.epochMilliseconds}:${isSecond ? 2 : 1}` };
};

export const goOnTargetOf = (
  budget: ThreadBudget,
  { stopUsd, stopAt, usedUsd, isOutOfMoney, isOutOfTime }: BudgetStanding,
  now: DateTime.Utc,
  { overPercent }: ThreadBudgetSettings,
  dueAbove: DateTime.Utc | null,
): ThreadBudgetStop => {
  const share = (overPercent || GO_ON_PERCENT) / 100;
  const { usd, dueAt } = budget;
  const usdStep = usd === null ? 0 : usd * share;
  const steps = stopUsd === null ? 0 : Math.max(1, Math.floor((usedUsd - stopUsd) / usdStep) + 1);
  const usdAfter = (count: number) => roundUp((stopUsd ?? 0) + count * usdStep, USD_PER_CENT);
  const nextUsd = usdAfter(steps) > usedUsd ? usdAfter(steps) : usdAfter(steps + 1);
  const from = stopAt === null ? 0 : stopAt.epochMilliseconds;
  const onTime = dueAt === null ? 0 : from + spanMs(budget, dueAt) * share;
  const isStillAhead = onTime > now.epochMilliseconds;
  const lateMs = Math.min(now.epochMilliseconds - from, LONGEST_LATE_MS);
  const afterNow =
    dueAt === null ? 0 : now.epochMilliseconds + Math.max(spanMs(budget, dueAt), lateMs) * share;
  const nextAt = DateTime.makeUnsafe(
    isStillAhead ? roundUp(onTime, MINUTE_MS) : roundUp(afterNow, GO_ON_ROUNDING_MS),
  );
  return {
    ...(isOutOfMoney && { usd: nextUsd }),
    ...(isOutOfTime && {
      at: isAhead(dueAbove, now) ? DateTime.min(nextAt, dueAbove) : nextAt,
    }),
  };
};

const steadyTarget = (
  offered: ThreadBudgetStop | undefined,
  fresh: ThreadBudgetStop,
  now: DateTime.Utc,
): ThreadBudgetStop => {
  if (offered?.at === undefined || fresh.at === undefined || offered.usd !== fresh.usd)
    return fresh;
  const leftMs = offered.at.epochMilliseconds - now.epochMilliseconds;
  const freshMs = fresh.at.epochMilliseconds - now.epochMilliseconds;
  return leftMs <= freshMs && leftMs * 2 >= freshMs ? offered : fresh;
};

export const goOnToOf = (
  budget: ThreadBudget,
  standing: BudgetStanding,
  now: DateTime.Utc,
  settings: ThreadBudgetSettings,
  dueAbove: DateTime.Utc | null,
): ThreadBudgetStop | undefined =>
  standing.isOutOfMoney || standing.isOutOfTime
    ? steadyTarget(budget.goOnTo, goOnTargetOf(budget, standing, now, settings, dueAbove), now)
    : undefined;

export const isSameStop = (a: ThreadBudgetStop | undefined, b: ThreadBudgetStop | undefined) =>
  (a === undefined) === (b === undefined) && a?.usd === b?.usd && sameTime(a?.at, b?.at);

export type BudgetFigures = Pick<ThreadBudget, "usd" | "dueAt" | "hard" | "wentOnTo">;

export type BudgetFiguresInput = {
  readonly [Figure in "usd" | "dueAt" | "hard"]?: ThreadBudget[Figure] | undefined;
};

export const sameTime = (a: DateTime.Utc | null | undefined, b: DateTime.Utc | null | undefined) =>
  a?.epochMilliseconds === b?.epochMilliseconds;

const NO_FIGURES: BudgetFigures = { usd: null, dueAt: null, hard: false, wentOnTo: {} };

const figuresNamedIn = (
  { usd, dueAt, hard, wentOnTo }: BudgetFigures,
  named: BudgetFiguresInput,
): BudgetFigures => ({
  usd: named.usd === undefined ? usd : named.usd,
  dueAt: named.dueAt === undefined ? dueAt : named.dueAt,
  hard: named.hard ?? hard,
  wentOnTo: {
    ...(named.usd === undefined && wentOnTo.usd !== undefined && { usd: wentOnTo.usd }),
    ...(named.dueAt === undefined && wentOnTo.at !== undefined && { at: wentOnTo.at }),
  },
});

export const figuresAfter = (
  current: BudgetFigures | null,
  named: BudgetFiguresInput,
): BudgetFigures | null => {
  const next = figuresNamedIn(current ?? NO_FIGURES, named);
  return next.usd === null && next.dueAt === null ? null : next;
};

export const isSameFigures = (a: BudgetFigures, b: BudgetFigures) =>
  a.usd === b.usd &&
  sameTime(a.dueAt, b.dueAt) &&
  a.hard === b.hard &&
  isSameStop(a.wentOnTo, b.wentOnTo);

const isLooserNumber = (before: number | null, after: number | null) =>
  before !== null && (after === null || after > before);

const isLooserTime = (before: DateTime.Utc | null, after: DateTime.Utc | null) =>
  isLooserNumber(before?.epochMilliseconds ?? null, after?.epochMilliseconds ?? null);

export const isRaise = (
  current: ThreadBudget,
  next: BudgetFigures | null,
  isTop: boolean,
  settings: ThreadBudgetSettings,
) => {
  if (next === null) return true;
  const before = stopsOf(current, isTop, settings);
  const after = stopsOf(next, isTop, settings);
  return (
    isLooserNumber(current.usd, next.usd) ||
    isLooserTime(current.dueAt, next.dueAt) ||
    isLooserNumber(before.stopUsd, after.stopUsd) ||
    isLooserTime(before.stopAt, after.stopAt)
  );
};

export type BudgetActor = "user" | "self" | "above" | "other";

const mayChange = (
  actor: BudgetActor,
  isMore: boolean,
  {
    isTop,
    userWroteSinceChange,
  }: { readonly isTop: boolean; readonly userWroteSinceChange: boolean },
) => {
  switch (actor) {
    case "user":
    case "above":
      return true;
    case "self":
      return !isMore || (isTop && userWroteSinceChange);
    case "other":
      return false;
  }
};

export interface BudgetAbove extends BudgetStops {
  readonly title: string;
  readonly dueAt: DateTime.Utc | null;
  readonly usedUsd: number | null;
}

const earliestDue = (above: ReadonlyArray<BudgetAbove>) =>
  above.reduce<ThreadBudgetDueAbove | null>(
    (first, { title, dueAt }) =>
      dueAt !== null && (first === null || DateTime.isLessThan(dueAt, first.dueAt))
        ? { title, dueAt }
        : first,
    null,
  );

const roomAbove = (above: ReadonlyArray<BudgetAbove>) =>
  above.reduce(
    (room, { stopUsd, usedUsd }) =>
      stopUsd === null || usedUsd === null ? room : Math.min(room, Math.max(0, stopUsd - usedUsd)),
    Infinity,
  );

export type BudgetRefusal =
  | { readonly reason: "dueAfterManager"; readonly dueAbove: ThreadBudgetDueAbove }
  | {
      readonly reason: Exclude<ThreadBudgetErrorReason, "dueAfterManager">;
      readonly detail: string;
    };

export const refusalOf = (input: {
  readonly actor: BudgetActor;
  readonly isMore: boolean;
  readonly place: { readonly isTop: boolean; readonly userWroteSinceChange: boolean };
  readonly above: ReadonlyArray<BudgetAbove>;
  readonly usedUsd: number;
  readonly nextUsd: number | null;
  readonly nextDueAt: DateTime.Utc | null;
}): BudgetRefusal | null => {
  const { actor, isMore, place, above, usedUsd, nextUsd, nextDueAt } = input;
  if (!mayChange(actor, isMore, place))
    return {
      reason: "notAllowed",
      detail:
        actor === "other"
          ? "Only the user, the thread's own agent or an agent above it may change this budget."
          : place.isTop
            ? "Only the user may raise this budget or let the thread go on. Ask, and do it once they have answered in this thread."
            : "An agent does not raise its own budget. Ask the agent above you, or the user.",
    };
  const limit = earliestDue(above);
  if (nextDueAt !== null && limit !== null && DateTime.isGreaterThan(nextDueAt, limit.dueAt))
    return { reason: "dueAfterManager", dueAbove: limit };
  const room = roomAbove(above);
  if (actor === "above" && isMore && nextUsd !== null && nextUsd - usedUsd > room + USD_PER_CENT)
    return {
      reason: "noRoomAbove",
      detail: `The budget above has $${room.toFixed(2)} left, so this can go up to $${(usedUsd + room).toFixed(2)}.`,
    };
  return null;
};
