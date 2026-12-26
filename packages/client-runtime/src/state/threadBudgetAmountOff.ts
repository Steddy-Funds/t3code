import type {
  OrchestrationV2ThreadShell,
  ThreadBudget,
  ThreadBudgetSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { threadBudgetStops } from "./threadBudgetStop.ts";

export const isTopThread = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "delegatedFrom" | "linkOrigin" | "budgetsAbove"
  >,
): boolean =>
  thread.lineage.parentThreadId == null &&
  thread.delegatedFrom == null &&
  thread.linkOrigin == null &&
  (thread.budgetsAbove ?? []).length === 0;

export function stopsWithoutAmount(
  budget: Pick<ThreadBudget, "usd" | "dueAt" | "hard" | "wentOnTo">,
  input: Pick<ThreadBudgetSettings, "overPercent"> & {
    readonly isTopThread: boolean;
    readonly nowMs: number;
  },
): boolean {
  const isPastStop = (usd: number | null) => {
    const { at } = threadBudgetStops({ ...budget, usd }, input);
    return at !== null && DateTime.toEpochMillis(at) <= input.nowMs;
  };
  return !isPastStop(budget.usd) && isPastStop(null);
}
