import type {
  OrchestrationV2Run,
  OrchestrationV2AppThread,
  ThreadQuickActions,
} from "@t3tools/contracts";
import { storedQuickActions } from "@t3tools/shared/quickActions";

export interface QuickActionThread {
  readonly thread: Pick<OrchestrationV2AppThread, "quickActions">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
}

export const offeredQuickActions = (
  projection: QuickActionThread | null | undefined,
): ThreadQuickActions | null =>
  projection ? storedQuickActions(projection.thread, projection.runs) : null;
