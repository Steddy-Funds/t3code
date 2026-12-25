import type {
  ThreadBudget,
  ThreadBudgetErrorReason,
  ThreadBudgetSettings,
  ThreadBudgetStop,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const FIRST_WARNING_PERCENT = 90;
const GO_ON_PERCENT = 25;
const SHORTEST_SPAN_MS = 60_000;
const GO_ON_ROUNDING_MS = 5 * 60_000;
const USD_PER_CENT = 0.01;

export interface BudgetStops {
  readonly stopUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
}

const later = (a: DateTime.Utc, b: DateTime.Utc | undefined) =>
  b !== undefined && DateTime.isGreaterThan(b, a) ? b : a;

export const stopsOf = (
  { usd, dueAt, hard, wentOnTo }: Pick<ThreadBudget, "usd" | "dueAt" | "hard" | "wentOnTo">,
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

const spanMs = (startedAt: DateTime.Utc, dueAt: DateTime.Utc) =>
  Math.max(SHORTEST_SPAN_MS, dueAt.epochMilliseconds - startedAt.epochMilliseconds);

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
  const { usd, dueAt, startedAt } = budget;
  const stops = stopsOf(budget, at.isTop, at.settings);
  const goneMs = at.now.epochMilliseconds - startedAt.epochMilliseconds;
  return {
    ...stops,
    usedUsd: at.usedUsd,
    usdPercent: usd === null ? 0 : (at.usedUsd * 100) / usd,
    duePercent: dueAt === null ? 0 : (goneMs * 100) / spanMs(startedAt, dueAt),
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

export interface BudgetWarning {
  readonly warnedPercent: ThreadBudget["warnedPercent"];
  readonly isMoney: boolean;
  readonly isDue: boolean;
  readonly reachesWhole: boolean;
}

export const warningOf = (
  { warnedPercent }: Pick<ThreadBudget, "warnedPercent">,
  { usdPercent, duePercent, stopAt }: BudgetStanding,
  { warnEveryPercent, overPercent }: ThreadBudgetSettings,
): BudgetWarning | null => {
  const usd = stepReached(usdPercent, warnEveryPercent);
  const due = stepReached(
    stopAt === null ? Math.min(duePercent, 100 + overPercent) : duePercent,
    warnEveryPercent,
  );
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

export interface BudgetUserEvent {
  readonly kind: "over" | "late" | "stopped";
  readonly key: string;
}

export const userEventsOf = (
  budget: Pick<ThreadBudget, "id" | "usd" | "dueAt">,
  standing: BudgetStanding,
  settings: ThreadBudgetSettings,
): ReadonlyArray<BudgetUserEvent> => {
  const { id, usd, dueAt } = budget;
  const { stopUsd, stopAt, usdPercent, duePercent, isOutOfMoney, isOutOfTime } = standing;
  if (isOutOfMoney || isOutOfTime)
    return [
      {
        kind: "stopped",
        key: `${id}:stopped:${isOutOfMoney ? stopUsd : ""}:${isOutOfTime ? stopAt?.epochMilliseconds : ""}`,
      },
    ];
  return [
    ...(usd !== null && usdPercent >= 100 + settings.tellUserOverPercent
      ? [{ kind: "over", key: `${id}:over:${usd}` } as const]
      : []),
    ...(dueAt !== null && duePercent >= 100 + settings.tellUserLatePercent
      ? [{ kind: "late", key: `${id}:late:${dueAt.epochMilliseconds}` } as const]
      : []),
  ];
};

export const managerWakeOf = (
  { id, dueAt }: Pick<ThreadBudget, "id" | "dueAt">,
  { duePercent }: Pick<BudgetStanding, "duePercent">,
) => {
  if (dueAt === null || duePercent < 100) return null;
  const isSecond = duePercent >= 125;
  return { isSecond, key: `${id}:manager:${dueAt.epochMilliseconds}:${isSecond ? 2 : 1}` };
};

export const goOnTargetOf = (
  budget: ThreadBudget,
  { stopUsd, stopAt, usedUsd, isOutOfMoney, isOutOfTime }: BudgetStanding,
  now: DateTime.Utc,
  { overPercent }: ThreadBudgetSettings,
): ThreadBudgetStop => {
  const share = (overPercent || GO_ON_PERCENT) / 100;
  const { usd, dueAt, startedAt } = budget;
  const usdStep = usd === null ? 0 : usd * share;
  const steps = stopUsd === null ? 0 : Math.max(1, Math.floor((usedUsd - stopUsd) / usdStep) + 1);
  const from = stopAt === null ? 0 : stopAt.epochMilliseconds;
  const onTime = dueAt === null ? 0 : from + spanMs(startedAt, dueAt) * share;
  const isStillAhead = onTime > now.epochMilliseconds;
  const afterNow = dueAt === null ? 0 : now.epochMilliseconds + spanMs(startedAt, dueAt) * share;
  return {
    ...(isOutOfMoney && stopUsd !== null && { usd: stopUsd + steps * usdStep }),
    ...(isOutOfTime && {
      at: DateTime.makeUnsafe(
        isStillAhead ? onTime : Math.ceil(afterNow / GO_ON_ROUNDING_MS) * GO_ON_ROUNDING_MS,
      ),
    }),
  };
};

export interface BudgetFigures {
  readonly usd: number | null;
  readonly dueAt: DateTime.Utc | null;
  readonly hard: boolean;
}

const sameTime = (a: DateTime.Utc | null, b: DateTime.Utc | null) =>
  a?.epochMilliseconds === b?.epochMilliseconds;

export const figuresAfter = (
  current: BudgetFigures | null,
  input: {
    readonly usd?: number | null | undefined;
    readonly dueAt?: DateTime.Utc | null | undefined;
    readonly hard?: boolean | undefined;
  },
): BudgetFigures | null => {
  const next = {
    usd: input.usd === undefined ? (current?.usd ?? null) : input.usd,
    dueAt: input.dueAt === undefined ? (current?.dueAt ?? null) : input.dueAt,
    hard: input.hard ?? current?.hard ?? false,
  };
  return next.usd === null && next.dueAt === null ? null : next;
};

export const isSameFigures = (a: BudgetFigures, b: BudgetFigures) =>
  a.usd === b.usd && sameTime(a.dueAt, b.dueAt) && a.hard === b.hard;

export const wentOnAfter = (
  current: Pick<ThreadBudget, "usd" | "dueAt" | "wentOnTo">,
  next: BudgetFigures,
): ThreadBudgetStop => ({
  ...(current.wentOnTo.usd !== undefined &&
    current.usd === next.usd && { usd: current.wentOnTo.usd }),
  ...(current.wentOnTo.at !== undefined &&
    sameTime(current.dueAt, next.dueAt) && { at: current.wentOnTo.at }),
});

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
  const after = stopsOf({ ...next, wentOnTo: wentOnAfter(current, next) }, isTop, settings);
  return (
    isLooserNumber(current.usd, next.usd) ||
    isLooserTime(current.dueAt, next.dueAt) ||
    isLooserNumber(before.stopUsd, after.stopUsd) ||
    isLooserTime(before.stopAt, after.stopAt)
  );
};

export type BudgetActor = "user" | "self" | "above" | "other";

export const mayChange = (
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

export const earliestDue = (above: ReadonlyArray<BudgetAbove>) =>
  above.reduce<{ readonly title: string; readonly dueAt: DateTime.Utc } | null>(
    (first, { title, dueAt }) =>
      dueAt !== null && (first === null || DateTime.isLessThan(dueAt, first.dueAt))
        ? { title, dueAt }
        : first,
    null,
  );

export const roomAbove = (above: ReadonlyArray<BudgetAbove>) =>
  above.reduce(
    (room, { stopUsd, usedUsd }) =>
      stopUsd === null || usedUsd === null ? room : Math.min(room, Math.max(0, stopUsd - usedUsd)),
    Infinity,
  );

export const refusalOf = (input: {
  readonly actor: BudgetActor;
  readonly isMore: boolean;
  readonly place: { readonly isTop: boolean; readonly userWroteSinceChange: boolean };
  readonly above: ReadonlyArray<BudgetAbove>;
  readonly usedUsd: number;
  readonly nextUsd: number | null;
  readonly nextDueAt: DateTime.Utc | null;
}): { readonly reason: ThreadBudgetErrorReason; readonly detail: string } | null => {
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
    return {
      reason: "dueAfterManager",
      detail: `"${limit.title}" above it is due at ${DateTime.formatIso(limit.dueAt)}, so this can't be due later.`,
    };
  const room = roomAbove(above);
  if (actor === "above" && isMore && nextUsd !== null && nextUsd - usedUsd > room + USD_PER_CENT)
    return {
      reason: "noRoomAbove",
      detail: `The budget above has $${room.toFixed(2)} left, so this can go up to $${(usedUsd + room).toFixed(2)}.`,
    };
  return null;
};
