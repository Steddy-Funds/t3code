import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type BudgetStop =
  | { readonly state: "checking" }
  | { readonly state: "paused"; readonly until: string }
  | { readonly state: "stopped" };

type StoppedThread = Pick<
  OrchestrationV2AppThread,
  | "archivedAt"
  | "deletedAt"
  | "limitRecovery"
  | "modelSelection"
  | "providerInstanceId"
  | "settledOverride"
>;

export const hasMovedModel = (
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
): BudgetStop | undefined {
  if (latestRun?.status !== "failed" || failure?.class !== "usage_limit") return undefined;
  if (failure.outage !== "key_budget" && failure.causeUnread !== true) return undefined;
  const { limitRecovery: recovery } = thread;
  const isDecided = recovery?.runId === latestRun.id && recovery.resetAt === failure.resetAt;
  const isLeftAlone =
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    hasMovedModel(thread, latestRun) ||
    (isDecided && !recovery.autoResume);
  if (failure.causeUnread === true) return isLeftAlone ? undefined : { state: "checking" };
  const { resetAt } = failure;
  const isDated =
    resetAt != null &&
    Date.parse(resetAt) > DateTime.toEpochMillis(latestRun.completedAt ?? latestRun.requestedAt);
  return isLeftAlone || !isDated ? { state: "stopped" } : { state: "paused", until: resetAt };
}

export const goesOnByItself = (stop: BudgetStop | undefined) =>
  stop?.state === "paused" || stop?.state === "checking";
