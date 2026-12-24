import type { OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { releaseThread } from "./Accounting.ts";
import type { ComputeSettlement } from "./ComputeReceipt.ts";
import { readBinding, written, type Store } from "./Core.ts";
import { requestCancel } from "./Jobs.ts";

// Runs inside the event transaction. Reopen and a late duplicate settlement must never free newer work.
export const recordSettlement = Effect.fn("ComputeController.recordSettlement")(function* (
  store: Store,
  { event, sequence }: OrchestrationV2StoredEvent,
) {
  if (
    event.type !== "thread.settled" &&
    event.type !== "thread.deleted" &&
    event.type !== "thread.unsettled"
  )
    return;
  const { threadId } = event;
  const settledAtMs =
    event.type === "thread.unsettled"
      ? null
      : DateTime.toEpochMillis(event.payload.settledAt ?? event.occurredAt);
  yield* applySettlement(
    store,
    { threadId, sequence, settledAtMs },
    event.type === "thread.deleted",
  );
});

export const applySettlement = Effect.fn("ComputeController.applySettlement")(function* (
  store: Store,
  { threadId, sequence, settledAtMs }: ComputeSettlement,
  deleted = false,
) {
  const previous = yield* store.settlements.get(threadId);
  if (previous && previous.value.sequence >= sequence) return;
  if (deleted) {
    // Nobody can stop its jobs or return it any more, and both would keep the sandbox occupied.
    for (const job of yield* store.jobs.forThread(threadId)) yield* requestCancel(store, job);
    const { row, status } = yield* readBinding(store, threadId);
    if (row && (status.binding || status.onMachine || status.keptIn))
      yield* written(
        yield* store.bindings.replace(
          { threadId, revision: status.revision + 1, binding: null },
          row.version,
        ),
      );
  }
  if (settledAtMs !== null) yield* releaseThread(store, threadId, deleted);
  const next: ComputeSettlement = { threadId, sequence, settledAtMs };
  yield* written(
    previous
      ? yield* store.settlements.replace(next, previous.version)
      : yield* store.settlements.insert(next),
  );
});
