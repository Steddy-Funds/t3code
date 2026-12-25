import type { OrchestrationV2AppThread, OrchestrationV2ThreadShell } from "@t3tools/contracts";

export const threadBudgetForShell = ({
  budget,
  budgetsAbove,
}: Pick<OrchestrationV2AppThread, "budget" | "budgetsAbove">): Pick<
  OrchestrationV2ThreadShell,
  "budget" | "budgetsAbove"
> => ({
  ...(budget && { budget }),
  ...(budgetsAbove?.length && { budgetsAbove }),
});
