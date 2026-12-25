import {
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  pauseOf,
  type ThreadBudget,
  type ThreadQuickActions,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { latestExecutedRun } from "./orchestrationV2ThreadError.ts";

export const BUDGET_GO_ON_ACTION = "budget-go-on:";

export const usdText = (usd: number) => {
  const [whole = "", cents] = usd.toFixed(Number.isInteger(usd) ? 0 : 2).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return `$${grouped}${cents === undefined ? "" : `.${cents}`}`;
};

export const utcMinuteText = (at: DateTime.Utc) =>
  `${DateTime.formatIso(at).slice(0, 16).replace("T", " ")} UTC`;

const isStoppedByOwnBudget = (
  thread: Pick<OrchestrationV2AppThread, "pause">,
  budget: Pick<ThreadBudget, "id">,
) => {
  const stops = pauseOf(thread)?.causes.filter(({ type }) => type === "budget") ?? [];
  return stops.length > 0 && stops.every(({ id }) => id === budget.id);
};

export const budgetGoOnActions = (
  thread: Pick<OrchestrationV2AppThread, "budget" | "pause">,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ThreadQuickActions | null => {
  const { budget } = thread;
  const run = latestExecutedRun(runs);
  if (run === null || budget?.goOnTo === undefined || !isStoppedByOwnBudget(thread, budget))
    return null;
  const { usd, at } = budget.goOnTo;
  const moment = at && { at: DateTime.formatIso(at), writtenInLabel: utcMinuteText(at) };
  const agreed = [
    ...(usd === undefined ? [] : [usdText(usd)]),
    ...(moment === undefined ? [] : [moment.writtenInLabel]),
  ];
  if (agreed.length === 0) return null;
  return {
    runId: run.id,
    actions: [
      {
        id: `${BUDGET_GO_ON_ACTION}${budget.id}:${usd ?? ""}:${at?.epochMilliseconds ?? ""}`,
        label: `Let it go on, to ${agreed.join(" and ")}`,
        ...(moment && { moment }),
      },
    ],
  };
};
