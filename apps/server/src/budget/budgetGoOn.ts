import {
  type ComposerAction,
  type OrchestrationV2AppThread,
  pauseOf,
  type ThreadBudget,
  type ThreadBudgetStop,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { BudgetChangeAt } from "./budgetChange.ts";
import { goOnTargetOf, standingOf } from "./budgetPolicy.ts";
import { usdText } from "./budgetText.ts";

export interface GoOnOffer {
  readonly action: ComposerAction;
  readonly to: ThreadBudgetStop;
}

export const isStoppedByOwnBudget = (
  thread: Pick<OrchestrationV2AppThread, "pause">,
  budget: Pick<ThreadBudget, "id">,
) => pauseOf(thread)?.causes.some(({ type, id }) => type === "budget" && id === budget.id) === true;

const dayAndTime = (at: DateTime.Utc, now: DateTime.Utc, zone: DateTime.TimeZone) => {
  const local = DateTime.setZone(at, zone);
  const isToday =
    DateTime.formatIsoDate(local) === DateTime.formatIsoDate(DateTime.setZone(now, zone));
  return DateTime.format(local, {
    locale: "en-GB",
    ...(!isToday && { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
};

export const goOnOfferOf = (
  budget: ThreadBudget,
  at: BudgetChangeAt,
  zone: DateTime.TimeZone,
): GoOnOffer | null => {
  const standing = standingOf(budget, at);
  if (!standing.isOutOfMoney && !standing.isOutOfTime) return null;
  const to = goOnTargetOf(budget, standing, at.now, at.settings);
  const agreed = [
    ...(to.usd === undefined ? [] : [usdText(to.usd)]),
    ...(to.at === undefined ? [] : [dayAndTime(to.at, at.now, zone)]),
  ].join(" and ");
  return {
    to,
    action: {
      id: `budget-go-on:${budget.id}:${to.usd ?? ""}:${to.at?.epochMilliseconds ?? ""}`,
      label: `Let it go on, to ${agreed}`,
    },
  };
};
