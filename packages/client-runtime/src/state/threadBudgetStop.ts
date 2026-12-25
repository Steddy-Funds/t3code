import type {
  OrchestrationV2ThreadShell,
  ThreadBudget,
  ThreadBudgetSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type BudgetedThread = Pick<OrchestrationV2ThreadShell, "budget" | "budgetsAbove"> & {
  readonly pause?:
    | {
        readonly causes: ReadonlyArray<{ readonly type: string; readonly id: string }>;
      }
    | null
    | undefined;
};

export function budgetStopCause(
  thread: BudgetedThread,
): { readonly by: "own" | "above"; readonly id: string } | null {
  const causes = (thread.pause?.causes ?? []).filter((cause) => cause.type === "budget");
  const above = causes.find((cause) => cause.id !== thread.budget?.id);
  if (above !== undefined) return { by: "above", id: above.id };
  const own = causes[0];
  return own === undefined ? null : { by: "own", id: own.id };
}

export function threadBudgetDueAt({
  dueAt,
  wentOnTo,
}: Pick<ThreadBudget, "dueAt" | "wentOnTo">): DateTime.Utc | null {
  return dueAt !== null && wentOnTo.at !== undefined && DateTime.isGreaterThan(wentOnTo.at, dueAt)
    ? wentOnTo.at
    : dueAt;
}

export function threadBudgetStops(
  budget: Pick<ThreadBudget, "usd" | "dueAt" | "hard" | "wentOnTo">,
  input: Pick<ThreadBudgetSettings, "overPercent"> & { readonly isTopThread: boolean },
): { readonly usd: number | null; readonly at: DateTime.Utc | null } {
  const { usd, hard, wentOnTo } = budget;
  return {
    usd:
      usd === null
        ? null
        : Math.max(hard ? usd : (usd * (100 + input.overPercent)) / 100, wentOnTo.usd ?? 0),
    at: hard || (input.isTopThread && usd === null) ? threadBudgetDueAt(budget) : null,
  };
}

export type ThreadBudgetStopReason = "outOfBudget" | "pastDue";

export function stopReason(
  budget: Pick<ThreadBudget, "usd" | "dueAt" | "hard" | "usedUsd" | "wentOnTo">,
): ThreadBudgetStopReason {
  if (budget.usd === null) return "pastDue";
  const hasMoneyLeft = budget.usedUsd < (budget.wentOnTo.usd ?? budget.usd);
  return budget.hard && budget.dueAt !== null && hasMoneyLeft ? "pastDue" : "outOfBudget";
}
