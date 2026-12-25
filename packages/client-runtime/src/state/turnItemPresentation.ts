import {
  BUDGET_PAUSE_INTERRUPT_REASON,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  // The setup card tells how a sandbox start went.
  if (item.type === "error" && item.failure.sandbox !== undefined) return true;
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

export const turnItemIsBudgetInterrupt = (item: OrchestrationV2TurnItem): boolean =>
  (item.type === "run_interrupt_request" || item.type === "run_interrupt_result") &&
  item.message === BUDGET_PAUSE_INTERRUPT_REASON;

export const turnItemIsBudgetStopLine = (item: OrchestrationV2TurnItem | undefined): boolean =>
  item?.type === "system_notice" && item.budget?.kind === "stopped";

export const turnItemRepeatsBudgetStop = (
  item: OrchestrationV2TurnItem,
  budgetStopLineRunIds: ReadonlySet<OrchestrationV2TurnItem["runId"]>,
): boolean =>
  item.type === "run_interrupt_result" &&
  turnItemIsBudgetInterrupt(item) &&
  budgetStopLineRunIds.has(item.runId);

/** A reply the provider withdrew after a retry replaced it; it has nothing to show. */
export function turnItemIsWithdrawnReply(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation" | "place">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    // The setup card of a sandbox start has its own way to try again.
    if (run.workspacePreparation === undefined || run.place === "sandbox") continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}
