import type {
  OrchestrationV2Run,
  OrchestrationV2AppThread,
  ThreadQuickActions,
} from "@t3tools/contracts";
import { storedQuickActions } from "@t3tools/shared/quickActions";
import * as DateTime from "effect/DateTime";

export interface QuickActionThread {
  readonly thread: Pick<OrchestrationV2AppThread, "quickActions">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
}

export const offeredQuickActions = (
  projection: QuickActionThread | null | undefined,
): ThreadQuickActions | null =>
  projection ? storedQuickActions(projection.thread, projection.runs) : null;

export interface QuickActionReading {
  readonly readAt: string;
  readonly timeZone: string;
}

export const quickActionReading = (): QuickActionReading => ({
  readAt: DateTime.formatIso(DateTime.nowUnsafe()),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});
