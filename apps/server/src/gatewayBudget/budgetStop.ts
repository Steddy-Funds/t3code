import type {
  OrchestrationV2AppThread,
  OrchestrationV2BudgetStop,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type StoppedThread = Pick<
  OrchestrationV2AppThread,
  | "archivedAt"
  | "deletedAt"
  | "limitRecovery"
  | "modelSelection"
  | "providerInstanceId"
  | "settledOverride"
>;

const hasMovedModel = (
  thread: Pick<OrchestrationV2AppThread, "modelSelection" | "providerInstanceId">,
  run: Pick<OrchestrationV2Run, "modelSelection" | "providerInstanceId">,
) =>
  thread.providerInstanceId !== run.providerInstanceId ||
  thread.modelSelection.instanceId !== run.modelSelection.instanceId ||
  thread.modelSelection.model !== run.modelSelection.model;

export function budgetStopOf(
  thread: StoppedThread,
  latestRun: OrchestrationV2Run | null,
  failure: OrchestrationV2ProviderFailure | null,
): OrchestrationV2BudgetStop | undefined {
  if (latestRun?.status === "starting" && latestRun.limitedByBudget && latestRun.limitedUntil)
    return { state: "paused", until: DateTime.formatIso(latestRun.limitedUntil) };
  if (latestRun?.status !== "failed" || failure?.class !== "usage_limit") return undefined;
  if (failure.outage !== "key_budget" && failure.causeUnread !== true) return undefined;
  const { resetAt } = failure;
  const { limitRecovery: recovery } = thread;
  const decided =
    recovery?.runId === latestRun.id &&
    (recovery.resetAt === resetAt || (!recovery.autoResume && recovery.expired !== true))
      ? recovery
      : undefined;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    hasMovedModel(thread, latestRun)
  )
    return undefined;
  if (decided?.autoResume === false)
    return decided.expired === true ? { state: "stopped" } : undefined;
  if (failure.causeUnread === true) return { state: "checking" };
  const isDated =
    resetAt != null &&
    Date.parse(resetAt) > DateTime.toEpochMillis(latestRun.completedAt ?? latestRun.requestedAt);
  return isDated ? { state: "paused", until: resetAt } : { state: "stopped" };
}

export const goesOnByItself = (stop: OrchestrationV2BudgetStop | undefined) =>
  stop?.state === "paused" || stop?.state === "checking";
