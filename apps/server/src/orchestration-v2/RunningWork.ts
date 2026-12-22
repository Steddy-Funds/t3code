import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import {
  isPullRequestWatchTask,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { cancelledRosterTaskWork, cancelledTurnItemWork } from "./RestartBackgroundNote.ts";

const ITEM_TYPES = ["command_execution", "subagent"] as const satisfies ReadonlyArray<
  OrchestrationV2TurnItem["type"]
>;

/**
 * What a thread's agent has running in its own session: it ends when the thread changes places.
 * Threads it started aren't in it.
 */
export const runningWork = Effect.fn("runningWork")(function* <E>(
  threads: {
    readonly getThreadRecords: (
      threadId: ThreadId,
      fields: ReadonlyArray<"providerThreads" | "turnItems">,
      filter: Parameters<ProjectionStoreV2["Service"]["getThreadRecords"]>[2],
    ) => Effect.Effect<
      Pick<
        Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getThreadProjection"]>>,
        "providerThreads" | "turnItems"
      >,
      E
    >;
  },
  threadId: ThreadId,
) {
  const { providerThreads, turnItems } = yield* threads.getThreadRecords(
    threadId,
    ["providerThreads", "turnItems"],
    { turnItemTypes: ITEM_TYPES, turnItemStatuses: ["pending", "running", "waiting"] },
  );
  const tasks = providerThreads
    .filter(({ ownerNodeId }) => ownerNodeId === null)
    .flatMap(({ pendingBackgroundTasks }) => pendingBackgroundTasks ?? [])
    .filter((task) => !isPullRequestWatchTask(task));
  const listed = new Set(tasks.flatMap(({ taskId, nativeItemId }) => [taskId, nativeItemId]));
  const items = pendingBackgroundTurnItems({ turnItems }).filter(
    (item) =>
      (item.type !== "subagent" || item.origin === "provider_native") &&
      !listed.has(item.nativeItemRef?.nativeId ?? item.id),
  );
  return [
    ...tasks.map(cancelledRosterTaskWork),
    // Its native ID is only of use to the session that ends.
    ...items.flatMap((item) => cancelledTurnItemWork({ ...item, nativeItemRef: null }) ?? []),
  ];
});
