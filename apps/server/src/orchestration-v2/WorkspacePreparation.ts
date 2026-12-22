import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";

export const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

interface PreparationItemInput {
  readonly driver: Parameters<typeof derive.turnItemFromProviderItem>[0]["driver"];
  readonly run: Pick<OrchestrationV2Run, "id" | "threadId" | "rootNodeId" | "providerThreadId">;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}

const itemOf = (name: string, { driver, run, ordinal, now }: PreparationItemInput) => ({
  id: derive.turnItemFromProviderItem({ driver, nativeItemId: `${name}:${run.id}` }),
  threadId: run.threadId,
  runId: run.id,
  nodeId: run.rootNodeId,
  providerThreadId: run.providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  startedAt: now,
  updatedAt: now,
});

/** The row that shows a run waiting for its worktree or its sandbox. */
export const workspacePreparationItem = (input: PreparationItemInput): OrchestrationV2TurnItem => ({
  ...itemOf("workspace-preparation", input),
  status: "running",
  title: WORKSPACE_PREPARATION_INPUT,
  completedAt: null,
  type: "command_execution",
  input: WORKSPACE_PREPARATION_INPUT,
});

export const workspacePreparationFailureItem = ({
  failure,
  ...input
}: PreparationItemInput & {
  readonly failure: OrchestrationV2ProviderFailure;
}): OrchestrationV2TurnItem => ({
  ...itemOf("workspace-preparation-failure", input),
  status: "failed",
  title: "Workspace preparation failed",
  completedAt: input.now,
  type: "error",
  failure: { ...failure, code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE },
});
