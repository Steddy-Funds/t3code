import {
  ComputeHoldId,
  type ComputeHold,
  type ComputeJob,
  type ComputeTargetRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { Stored } from "./ComputeStore.ts";
import { failure, openThread, required, sameTarget, written, type Store } from "./Core.ts";
import { placements, type Observation, type Placement } from "./Placement.ts";

const values = <A>(rows: readonly Stored<A>[]) => rows.map((row) => row.value);

export const observe = Effect.fn("ComputeController.observe")(function* (store: Store) {
  const observation: Observation = {
    now: yield* Clock.currentTimeMillis,
    adapters: values(yield* store.adapters.all()),
    targets: values(yield* store.targets.all()),
    bindings: values(yield* store.bindings.active()),
    holds: values(yield* store.holds.active()),
    jobs: values(yield* store.jobs.active()),
    budget: (yield* store.budget.get(1))?.value ?? null,
  };
  return observation;
});

export const charge = Effect.fn("ComputeController.charge")(function* (
  store: Store,
  amount: number,
  action: "reserve" | "release" | "commit",
) {
  if (amount === 0) return;
  const { value, version } = yield* required(yield* store.budget.get(1), "cap");
  const reservedMicros = value.reservedMicros + (action === "reserve" ? amount : -amount);
  const committedMicros = value.committedMicros + (action === "commit" ? amount : 0);
  if (
    reservedMicros < 0 ||
    !Number.isSafeInteger(reservedMicros + committedMicros) ||
    reservedMicros + committedMicros > value.policy.capMicros
  )
    return yield* failure("budget_exceeded", "cap");
  yield* written(
    yield* store.budget.replace({ ...value, reservedMicros, committedMicros }, version),
  );
});

export const releaseAllocation = Effect.fn("ComputeController.releaseAllocation")(function* (
  store: Store,
  row: Stored<ComputeHold>,
) {
  const { value: hold, version } = row;
  if (hold.state === "released" || hold.state === "draining") return hold;
  const busy = (yield* store.jobs.forHold(hold.holdId)).length > 0;
  if (!busy)
    yield* charge(store, hold.reservedMicros, hold.state === "held" ? "release" : "commit");
  const next: ComputeHold = { ...hold, state: busy ? "draining" : "released" };
  yield* written(yield* store.holds.replace(next, version));
  return next;
});

export const finishAllocation = Effect.fn("ComputeController.finishAllocation")(function* (
  store: Store,
  job: ComputeJob,
) {
  if (job.holdId === null || (job.exit === null && job.state !== "not_started")) return;
  const row = yield* required(yield* store.holds.get(job.holdId), "lease");
  const { value: hold, version } = row;
  if (hold.state === "released" || (yield* store.jobs.forHold(hold.holdId)).length > 0) return;
  const now = yield* Clock.currentTimeMillis;
  const keep = hold.kind === "exclusive" && hold.state !== "draining" && hold.expiresAtMs > now;
  if (job.exit !== null || !keep)
    yield* charge(store, hold.reservedMicros, job.exit !== null ? "commit" : "release");
  yield* written(
    yield* store.holds.replace(
      {
        ...hold,
        state: keep ? "held" : "released",
        reservedMicros: keep && job.exit !== null ? 0 : hold.reservedMicros,
      },
      version,
    ),
  );
});

export const reconcileHolds = Effect.fn("ComputeController.reconcileHolds")(function* (
  store: Store,
) {
  for (const row of yield* store.settlements.pending()) {
    if (row.value.settledAtMs !== null) {
      for (const hold of yield* store.holds.forThread(row.value.threadId))
        yield* releaseAllocation(store, hold);
    }
    yield* written(yield* store.settlements.replace({ ...row.value, pending: false }, row.version));
  }
  for (const row of yield* store.holds.expired(yield* Clock.currentTimeMillis))
    yield* releaseAllocation(store, row);
});

export const reserve = Effect.fn("ComputeController.reserve")(function* (
  store: Store,
  request: Placement,
  receipt: ComputeReceipt,
) {
  yield* openThread(store, request.authority.threadId);
  yield* reconcileHolds(store);
  const observation = yield* observe(store);
  const { candidates, rejection } = placements(observation, request);
  const choice = candidates[0];
  if (!choice) return yield* rejection;
  const { targetId, generation } = choice.eligibility.target;
  const { quote } = choice;
  yield* charge(store, quote.reservedMicros, "reserve");
  const hold: ComputeHold = {
    holdId: ComputeHoldId.make(receipt.operationId),
    threadId: request.authority.threadId,
    target: { targetId, generation },
    kind: request.exclusive ? "exclusive" : "shared",
    state: "held",
    resources: quote.resources,
    reservedMicros: quote.reservedMicros,
    operationId: receipt.operationId,
    createdAtMs: observation.now,
    expiresAtMs: quote.validUntilMs,
  };
  yield* written(yield* store.holds.insert(hold));
  return { hold, quote };
});

export const ownedHold = Effect.fn("ComputeController.ownedHold")(function* (
  store: Store,
  threadId: ThreadId,
  target: ComputeTargetRef,
  holdId?: ComputeHoldId,
) {
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* store.holds.forTarget(target.targetId);
  let selected: Stored<ComputeHold> | null = null;
  for (const row of rows) {
    const h = row.value;
    if (!sameTarget(h.target, target)) continue;
    if (h.kind === "exclusive" && (h.threadId !== threadId || h.state === "draining"))
      return yield* failure("denied", "lease");
    if (
      h.threadId === threadId &&
      (holdId === undefined || h.holdId === holdId) &&
      // One job at a time spends a shared place. A thread's own whole sandbox runs several.
      (h.state === "held" || (h.kind === "exclusive" && h.state === "consumed")) &&
      h.expiresAtMs > now &&
      (!selected || h.kind === "exclusive")
    )
      selected = row;
  }
  if (holdId !== undefined && !selected) return yield* failure("denied", "lease");
  return selected;
});
