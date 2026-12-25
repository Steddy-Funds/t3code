import type {
  OrchestrationV2Run,
  OrchestrationV2AppThread,
  ThreadQuickActions,
} from "@t3tools/contracts";
import { storedQuickActions } from "@t3tools/shared/quickActions";
import { budgetGoOnActions } from "@t3tools/shared/threadBudgetGoOn";

export interface QuickActionThread {
  readonly thread: Pick<OrchestrationV2AppThread, "quickActions" | "budget" | "pause">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
}

export const offeredQuickActions = (
  projection: QuickActionThread | null | undefined,
): ThreadQuickActions | null =>
  projection
    ? (budgetGoOnActions(projection.thread, projection.runs) ??
      storedQuickActions(projection.thread, projection.runs))
    : null;
