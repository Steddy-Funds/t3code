import type { OrchestrationV2ThreadShell, ThreadBudget } from "@t3tools/contracts";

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

export type ThreadBudgetStopReason = "outOfBudget" | "pastDue";

export function stopReason(
  budget: Pick<ThreadBudget, "usd" | "dueAt" | "hard" | "usedUsd" | "wentOnTo">,
): ThreadBudgetStopReason {
  if (budget.usd === null) return "pastDue";
  const hasMoneyLeft = budget.usedUsd < (budget.wentOnTo.usd ?? budget.usd);
  return budget.hard && budget.dueAt !== null && hasMoneyLeft ? "pastDue" : "outOfBudget";
}
