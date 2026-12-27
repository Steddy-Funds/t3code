import type { ComposerAction, ThreadBudget, ThreadBudgetStop } from "@t3tools/contracts";
import { isSameQuickAction } from "@t3tools/shared/quickActions";
import { BUDGET_GO_ON_ACTION, usdText } from "@t3tools/shared/threadBudgetGoOn";
import * as DateTime from "effect/DateTime";

import type { BudgetChangeAt } from "./budgetChange.ts";
import { goOnToOf, standingOf } from "./budgetPolicy.ts";

const MINUTE = 60_000;

export const durationText = (minutes: number, extra = false) => {
  const more = extra ? " more" : "";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [
    hours && `${hours}${more} hour${hours === 1 ? "" : "s"}`,
    rest && `${rest}${hours ? "" : more} minute${rest === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" and ");
};

export const mailStopKey = (budget: ThreadBudget) =>
  `${budget.id}:${budget.changedAt.epochMilliseconds.toString(36)}:${budget.goOnTo?.usd ?? ""}:${budget.goOnTo?.at ? "time" : ""}`;

const offer = (budget: ThreadBudget, minutes: number) => {
  const usd = budget.goOnTo?.usd;
  const money = usd === undefined ? "" : usdText(usd);
  const time = minutes ? durationText(minutes, true) : "";
  const both = money && time ? " and" : "";
  return {
    action: {
      id: `${BUDGET_GO_ON_ACTION}m:${mailStopKey(budget)}:${minutes}`,
      label: `Let it go on${money ? `, to ${money}` : ""}${both}${time ? ` for ${time}` : ""}`,
    },
    explanation: `“Let it go on”${money ? ` raises its stop to ${money}` : ""}${both}${time ? ` gives it ${time}` : ""}.`,
  };
};

export const mailOffer = (budget: ThreadBudget, now: DateTime.Utc) => {
  const until = budget.goOnTo?.at;
  return offer(
    budget,
    until ? Math.max(1, Math.round((until.epochMilliseconds - now.epochMilliseconds) / MINUTE)) : 0,
  );
};

export const mailStopAfterClick = (
  budget: ThreadBudget,
  action: ComposerAction,
  at: BudgetChangeAt,
): ThreadBudgetStop | null => {
  const minutes = Number(action.id.split(":").at(-1));
  if (
    !Number.isSafeInteger(minutes) ||
    minutes < 0 ||
    !isSameQuickAction(offer(budget, minutes).action, action)
  )
    return null;
  const current = goOnToOf(budget, standingOf(budget, at), at.now, at.settings, null);
  if (!current || current.usd !== budget.goOnTo?.usd || (current.at !== undefined) !== minutes > 0)
    return null;
  return {
    ...(current.usd !== undefined && { usd: current.usd }),
    ...(minutes && { at: DateTime.add(at.now, { minutes }) }),
  };
};
