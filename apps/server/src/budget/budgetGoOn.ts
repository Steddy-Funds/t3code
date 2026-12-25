import {
  type ComposerAction,
  type OrchestrationV2AppThread,
  pauseOf,
  type ThreadBudget,
  type ThreadBudgetStop,
} from "@t3tools/contracts";
import { momentText } from "@t3tools/shared/quickActions";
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

export const goOnOfferOf = (budget: ThreadBudget, at: BudgetChangeAt): GoOnOffer | null => {
  const standing = standingOf(budget, at);
  if (!standing.isOutOfMoney && !standing.isOutOfTime) return null;
  const to = goOnTargetOf(budget, standing, at.now, at.settings);
  const moment = to.at && {
    at: DateTime.formatIso(to.at),
    writtenInLabel: momentText(to.at.epochMilliseconds, at.now.epochMilliseconds, {
      isNamed: true,
    }),
  };
  const agreed = [
    ...(to.usd === undefined ? [] : [usdText(to.usd)]),
    ...(moment === undefined ? [] : [moment.writtenInLabel]),
  ].join(" and ");
  return {
    to,
    action: {
      id: `budget-go-on:${budget.id}:${to.usd ?? ""}:${to.at?.epochMilliseconds ?? ""}`,
      label: `Let it go on, to ${agreed}`,
      ...(moment && { moment }),
    },
  };
};
