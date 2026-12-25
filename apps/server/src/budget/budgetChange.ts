import type {
  ThreadBudget,
  ThreadBudgetAlerts,
  ThreadBudgetId,
  ThreadBudgetSettings,
  ThreadBudgetStop,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { BudgetCount } from "./BudgetCounting.ts";
import { highestCosts, linkedWithCosts, mergedLinked } from "./budgetMachines.ts";
import {
  alertsStillOn,
  type BudgetFigures,
  sameTime,
  standingOf,
  stepsReached,
} from "./budgetPolicy.ts";

export interface BudgetBasis {
  readonly id: ThreadBudgetId;
  readonly changedAt: DateTime.Utc;
}

export const basisOf = (budget: ThreadBudget | null): BudgetBasis | null =>
  budget === null ? null : { id: budget.id, changedAt: budget.changedAt };

const isBasedOn = (current: ThreadBudget | null, basis: BudgetBasis | null) =>
  current === null || basis === null
    ? current === basis
    : current.id === basis.id && DateTime.Equivalence(current.changedAt, basis.changedAt);

const mergedAlerts = (
  current: ThreadBudgetAlerts | undefined,
  next: ThreadBudgetAlerts | undefined,
) => (current === undefined && next === undefined ? {} : { alerts: { ...next, ...current } });

const isUnchanged = (current: ThreadBudget, next: ThreadBudget) =>
  DateTime.Equivalence(current.changedAt, next.changedAt);

export const budgetAfterWrite = (
  current: ThreadBudget | null,
  write: { readonly basedOn: BudgetBasis | null; readonly budget: ThreadBudget | null },
): { readonly isRefused: boolean; readonly budget: ThreadBudget | null } => {
  if (!isBasedOn(current, write.basedOn)) return { isRefused: true, budget: current };
  const next = write.budget;
  if (current === null || next === null || current.id !== next.id)
    return { isRefused: false, budget: next };
  const usedUsd = Math.max(current.usedUsd, next.usedUsd);
  const linked = mergedLinked(current.linked, next.linked);
  if (!isUnchanged(current, next))
    return { isRefused: false, budget: { ...next, usedUsd, linked } };
  return {
    isRefused: false,
    budget: {
      ...next,
      usedUsd,
      linked,
      warnedPercent: {
        usd: Math.max(current.warnedPercent.usd, next.warnedPercent.usd),
        due: Math.max(current.warnedPercent.due, next.warnedPercent.due),
      },
      ...mergedAlerts(current.alerts, next.alerts),
    },
  };
};

export const firstBudget = (
  id: ThreadBudgetId,
  figures: BudgetFigures,
  now: DateTime.Utc,
  counted: Pick<BudgetCount, "usedUsd" | "machines">,
): ThreadBudget => ({
  id,
  startedAt: now,
  changedAt: now,
  offsetUsd: -counted.usedUsd,
  ...figures,
  usedUsd: 0,
  warnedPercent: { usd: 0, due: 0 },
  linked: linkedWithCosts([], highestCosts(counted.machines)),
});

export interface BudgetChangeAt {
  readonly now: DateTime.Utc;
  readonly usedUsd: number;
  readonly isTop: boolean;
  readonly settings: ThreadBudgetSettings;
}

const afterChange = (
  { alerts, goOnTo: _goOnTo, ...changed }: ThreadBudget,
  { now, usedUsd, isTop, settings }: BudgetChangeAt,
): ThreadBudget => {
  const justAfter = DateTime.add(changed.changedAt, { milliseconds: 1 });
  const changedAt = DateTime.max(now, justAfter);
  const next = { ...changed, changedAt, usedUsd: Math.max(changed.usedUsd, usedUsd) };
  const standing = standingOf(next, { usedUsd: next.usedUsd, now, isTop, settings });
  const reached = stepsReached(standing, settings);
  const stillOn = alertsStillOn(alerts, next, standing, settings);
  return {
    ...next,
    warnedPercent: {
      usd: Math.min(next.warnedPercent.usd, reached.usd),
      due: Math.min(next.warnedPercent.due, reached.due),
    },
    ...(stillOn && { alerts: stillOn }),
  };
};

export const withFigures = (
  { dueFrom, ...current }: ThreadBudget,
  figures: BudgetFigures,
  at: BudgetChangeAt,
): ThreadBudget => {
  const spanStart = sameTime(current.dueAt, figures.dueAt) ? dueFrom : at.now;
  return afterChange(
    {
      ...current,
      ...figures,
      ...(figures.dueAt !== null && spanStart !== undefined && { dueFrom: spanStart }),
    },
    at,
  );
};

export const withStopMoved = (
  current: ThreadBudget,
  to: ThreadBudgetStop,
  at: BudgetChangeAt,
): ThreadBudget => afterChange({ ...current, wentOnTo: { ...current.wentOnTo, ...to } }, at);
