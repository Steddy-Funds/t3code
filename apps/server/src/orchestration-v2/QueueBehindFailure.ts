import type { NodeId, OrchestrationV2Run } from "@t3tools/contracts";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import { nextQueuedRun, queuedRunModelSelection } from "./Orchestrator.ts";
import type { ProjectionRecordFilter, ProjectionRecords } from "./ProjectionStore.ts";
import { awaitsWakeEnd } from "./QueuedRunOrder.ts";
import { delegatedTaskRuns } from "./RestartBackgroundNote.ts";

type ReadQueue<E, R> = (
  filter: ProjectionRecordFilter,
) => Effect.Effect<ProjectionRecords<"messages" | "turnItems">, E, R>;

export interface QueueBehindFailure {
  readonly failedRun: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messageCount: number;
  readonly unreadTaskIds: ReadonlySet<NodeId>;
}

export interface StoppedChild extends QueueBehindFailure {
  readonly holdsTask: (taskId: NodeId) => boolean;
}

const readQueueBehindFailure = Effect.fnUntraced(function* <E, R>(
  runs: ReadonlyArray<OrchestrationV2Run>,
  read: ReadQueue<E, R>,
): Effect.fn.Return<QueueBehindFailure | undefined, E, R> {
  const failedRun = latestExecutedRun(runs);
  const queued = runs.filter((run) => run.status === "queued");
  if (failedRun?.status !== "failed" || queued.length === 0) return undefined;
  const { thread, messages, turnItems } = yield* read({
    messageRoles: ["user"],
    messageRunIds: queued.map((run) => run.id),
    turnItemTypes: ["error"],
    turnItemRunIds: [failedRun.id],
  });
  const queue = { thread, runs: queued, messages };
  const next = nextQueuedRun(queue);
  const limitHoldsQueue =
    latestRootProviderFailure(failedRun, turnItems)?.class === "usage_limit" &&
    next !== undefined &&
    !awaitsWakeEnd(next) &&
    queuedRunModelSelection(queue, next).instanceId === failedRun.providerInstanceId;
  const waiting = queued.filter((run) => run.queueHeld === true || limitHoldsQueue);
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

export const readChildAtFailure = Effect.fnUntraced(function* <
  A extends ProjectionRecords<"runs" | "messages" | "subagents" | "providerThreads">,
  E,
  R,
>(
  records: A,
  read: ReadQueue<E, R>,
): Effect.fn.Return<{ readonly child: A; readonly stopped: StoppedChild | undefined }, E, R> {
  const behindFailure = yield* readQueueBehindFailure(records.runs, read);
  if (behindFailure === undefined) return { child: records, stopped: undefined };
  const waitingIds = new Set(behindFailure.runs.map((run) => run.id));
  const child: A = {
    ...records,
    runs: records.runs.filter((run) => !waitingIds.has(run.id)),
    subagents: records.subagents.filter((task) => !behindFailure.unreadTaskIds.has(task.id)),
  };
  if (delegatedTaskProgress(child).state !== "result_available")
    return { child: records, stopped: undefined };
  const holdsTask = (taskId: NodeId) =>
    delegatedTaskRuns(records, taskId).some((run) => waitingIds.has(run.id));
  return { child, stopped: { ...behindFailure, holdsTask } };
});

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
