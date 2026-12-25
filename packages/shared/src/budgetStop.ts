import type { OrchestrationV2BudgetStop } from "@t3tools/contracts";

export const goesOnByItself = (stop: OrchestrationV2BudgetStop | undefined) =>
  stop?.state === "paused" || stop?.state === "checking";
