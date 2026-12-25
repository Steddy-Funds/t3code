import type {
  NodeId,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import type { ProjectionRecordFilter } from "./ProjectionStore.ts";
import { awaitsWakeEnd } from "./QueuedRunOrder.ts";

export interface QueueBehindFailure {
  readonly failedRun: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messageCount: number;
  readonly unreadTaskIds: ReadonlySet<NodeId>;
}

export const readQueueBehindFailure = Effect.fnUntraced(function* <E, R>(
  runs: ReadonlyArray<OrchestrationV2Run>,
  read: (
    filter: ProjectionRecordFilter,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">, E, R>,
): Effect.fn.Return<QueueBehindFailure | undefined, E, R> {
  const failedRun = latestExecutedRun(runs);
  const queued = runs.filter((run) => run.status === "queued");
  if (failedRun?.status !== "failed" || queued.length === 0) return undefined;
  const { messages, turnItems } = yield* read({
    messageRoles: ["user"],
    messageRunIds: queued.map((run) => run.id),
    turnItemTypes: ["error"],
    turnItemRunIds: [failedRun.id],
  });
  const limitHoldsQueue = latestRootProviderFailure(failedRun, turnItems)?.class === "usage_limit";
  const waiting = queued.filter(
    (run) =>
      run.queueHeld === true ||
      (limitHoldsQueue &&
        run.providerInstanceId === failedRun.providerInstanceId &&
        !awaitsWakeEnd(run)),
  );
  if (waiting.length === 0) return undefined;
  const waitingIds = new Set<string | null>(waiting.map((run) => run.id));
  const waitingMessages = messages.filter((message) => waitingIds.has(message.runId));
  return {
    failedRun,
    runs: waiting,
    messageCount: waitingMessages.filter(
      (message) => message.delegatedCompletion === undefined && message.notification === undefined,
    ).length,
    unreadTaskIds: new Set(
      waitingMessages.flatMap((message) => message.delegatedCompletion?.taskIds ?? []),
    ),
  };
});

export function withoutQueueBehindFailure<
  A extends {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  },
>(records: A, behindFailure: QueueBehindFailure | undefined): A {
  if (behindFailure === undefined) return records;
  const waitingIds = new Set(behindFailure.runs.map((run) => run.id));
  return {
    ...records,
    runs: records.runs.filter((run) => !waitingIds.has(run.id)),
    subagents: records.subagents.filter((task) => !behindFailure.unreadTaskIds.has(task.id)),
  };
}

export function failureHoldingTask(
  behindFailure: QueueBehindFailure | undefined,
  taskId: NodeId,
): OrchestrationV2Run | undefined {
  return behindFailure?.runs.some((run) => run.delegatedTaskId === taskId)
    ? behindFailure.failedRun
    : undefined;
}

const counted = (count: number, one: string, more: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : more}`];

export function withQueueNote(text: string, behindFailure: QueueBehindFailure): string {
  const waiting = [
    ...counted(behindFailure.messageCount, "message", "messages"),
    ...counted(
      behindFailure.unreadTaskIds.size,
      "result of its own tasks",
      "results of its own tasks",
    ),
  ];
  return waiting.length === 0
    ? text
    : `${text}\n\nThe thread stopped before it read ${waiting.join(" and ")}, still in its queue (t3_queue, action list).`;
}
