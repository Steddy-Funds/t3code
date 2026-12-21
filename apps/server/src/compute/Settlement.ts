import type { OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { releaseAllocation } from "./Accounting.ts";
import type { ComputeSettlement } from "./ComputeReceipt.ts";
import { written, type Store } from "./Core.ts";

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
  yield* applySettlement(store, { threadId, sequence, settledAtMs });
});

export const applySettlement = Effect.fn("ComputeController.applySettlement")(function* (
  store: Store,
  { threadId, sequence, settledAtMs }: Omit<ComputeSettlement, "pending">,
) {
  const previous = yield* store.settlements.get(threadId);
  if (previous && previous.value.sequence >= sequence) return;
  if (settledAtMs !== null) {
    for (const hold of yield* store.holds.forThread(threadId))
      yield* releaseAllocation(store, hold);
  }
  const next: ComputeSettlement = { threadId, sequence, settledAtMs, pending: false };
  yield* written(
    previous
      ? yield* store.settlements.replace(next, previous.version)
      : yield* store.settlements.insert(next),
  );
});
