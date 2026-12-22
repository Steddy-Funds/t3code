import {
  type ComputeAdapterId,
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
import type { ComputeAuthority } from "./ComputePorts.ts";
import {
  admits,
  failure,
  lineage,
  openThread,
  required,
  sameTarget,
  written,
  type Store,
} from "./Core.ts";
import {
  costMicros,
  dimensions,
  isOverOwnCap,
  placements,
  providerBudgets,
  type Observation,
  type Placement,
} from "./Placement.ts";

const values = <A>(rows: readonly Stored<A>[]) => rows.map((row) => row.value);

/** How long the provider of a sandbox past its time may be silent before its place is free. */
export const SILENT_MS = 15 * 60_000;

/** What counts against the quota: a create without an answer too, and nothing that has stopped. */
export const quotaUse = Effect.fn("ComputeController.quotaUse")(function* (
  store: Store,
  now: number,
) {
  const inUse = { cpuMillicores: 0, memoryBytes: 0, diskBytes: 0 };
  let sandboxes = 0;
  for (const { value } of yield* store.operations.provisions(now)) {
    const made = value.target && (yield* store.targets.get(value.target.targetId))?.value;
    if (!value.quote || (made && ["stopping", "stopped", "deleted"].includes(made.status)))
      continue;
    if (value.quote.validUntilMs <= now && now - (made?.listedAtMs ?? 0) >= SILENT_MS) continue;
    sandboxes++;
    for (const key of dimensions) inUse[key] += value.quote.resources[key];
  }
  return { inUse, sandboxes };
});

export const observe = Effect.fn("ComputeController.observe")(function* (store: Store) {
  const now = yield* Clock.currentTimeMillis;
  const observation: Observation = {
    now,
    adapters: values(yield* store.adapters.all()),
    targets: values(yield* store.targets.all()),
    bindings: values(yield* store.bindings.active()),
    holds: values(yield* store.holds.active()),
    jobs: values(yield* store.jobs.active()),
    budget: (yield* store.budget.get(1))?.value ?? null,
    quotaUse: (yield* quotaUse(store, now)).inUse,
  };
  return observation;
});

export const charge = Effect.fn("ComputeController.charge")(function* (
  store: Store,
  adapterId: ComputeAdapterId,
  amount: number,
  action: "reserve" | "overrun" | "release" | "commit",
) {
  if (amount === 0) return;
  const { value, version } = yield* required(yield* store.budget.get(1), "cap");
  const change = { reserve: amount, overrun: amount, release: -amount, commit: 0 }[action];
  const reservedMicros = value.reservedMicros + (action === "commit" ? -amount : change);
  const committedMicros = value.committedMicros + (action === "commit" ? amount : 0);
  if (
    reservedMicros < 0 ||
    !Number.isSafeInteger(reservedMicros + committedMicros) ||
    (action === "reserve" &&
      (reservedMicros + committedMicros > value.policy.capMicros ||
        isOverOwnCap(value, adapterId, amount)))
  )
    return yield* failure("budget_exceeded", "cap");
  const providers = providerBudgets(value, values(yield* store.adapters.all())).map((one) =>
    one.adapterId === adapterId
      ? { ...one, usedMicros: Math.max(0, one.usedMicros + change) }
      : one,
  );
  yield* written(
    yield* store.budget.replace({ ...value, reservedMicros, committedMicros, providers }, version),
  );
});

/** A reservation's money comes from the provider of its sandbox. */
const providerOf = Effect.fnUntraced(function* (store: Store, target: ComputeTargetRef) {
  return (yield* required(yield* store.targets.get(target.targetId), "provider")).value.adapterId;
});

/**
 * Counts the time from a request to its end, at most what was reserved for it, and gives back the
 * rest. Providers bill by the second, and a part of one counts as a whole one here.
 */
const settle = Effect.fn("ComputeController.settle")(function* (
  store: Store,
  { operationId }: Pick<ComputeReceipt, "operationId">,
  endedAtMs: number,
) {
  const { value, version } = yield* required(yield* store.operations.get(operationId), "lease");
  const { unsettled, ...settled } = value;
  const { quote, target, createdAtMs } = settled;
  if (!unsettled || !quote || !target) return;
  const { reservedMicros, hourlyMicros } = quote;
  const seconds = Math.ceil(Math.max(0, endedAtMs - createdAtMs) / 1000);
  const spent = Math.min(reservedMicros, costMicros(hourlyMicros, seconds));
  const adapterId = settled.adapterId ?? (yield* providerOf(store, target));
  yield* charge(store, adapterId, spent, "commit");
  yield* charge(store, adapterId, reservedMicros - spent, "release");
  // Not `updateReceipt`: when it was last updated tells a create from the stop that came after it.
  yield* written(yield* store.operations.replace(settled, version));
});

/** How a sandbox is known that may still cost money. */
const COSTS = new Set<string>(["starting", "running", "stopping", "unknown"]);
/** Reserved ahead for one that runs past its time. The next look comes within it. */
const NEXT_LOOK_MS = 60_000;

/**
 * Reserves more for what a listing just showed past its time, over its provider's own limit too, but
 * never over the total, which the table refuses. Nothing new starts by then. Only a listing does so,
 * as one that no longer comes says nothing about how long it ran.
 */
export const reserveOverrun = Effect.fn("ComputeController.reserveOverrun")(function* (
  store: Store,
  adapterId: ComputeAdapterId,
  now: number,
) {
  for (const { value, version } of yield* store.operations.unsettled()) {
    const { verb, quote, target, createdAtMs } = value;
    if (verb !== "create" || !quote || !target || quote.validUntilMs > now) continue;
    const made = (yield* store.targets.get(target.targetId))?.value;
    if (made?.adapterId !== adapterId || !COSTS.has(made.status)) continue;
    const seconds = Math.ceil((now + NEXT_LOOK_MS - createdAtMs) / 1000);
    const { value: budget } = yield* required(yield* store.budget.get(1), "cap");
    const more = Math.min(
      costMicros(quote.hourlyMicros, seconds) - quote.reservedMicros,
      budget.policy.capMicros - budget.reservedMicros - budget.committedMicros,
    );
    if (more <= 0) continue;
    yield* charge(store, adapterId, more, "overrun");
    const next = { ...value, quote: { ...quote, reservedMicros: quote.reservedMicros + more } };
    yield* written(yield* store.operations.replace(next, version));
  }
});

/** Whether a sandbox was not seen to stop, by a provider that is still asked. */
const mayStillRun = Effect.fnUntraced(function* (store: Store, { verb, target }: ComputeReceipt) {
  const made = verb === "create" && target && (yield* store.targets.get(target.targetId))?.value;
  if (!made || !COSTS.has(made.status)) return false;
  return (yield* store.adapters.get(made.adapterId))?.value.enabled === true;
});

/**
 * Settles what has verifiably ended. Only a listing that shows a sandbox as stopped proves that. The
 * answer to a stop and a lost line don't, nor does one that is missing: the provider's command may be
 * signed in to another account by now. Without that proof all of it counts once its time is up,
 * unless it may still run.
 */
export const settleEnded = Effect.fn("ComputeController.settleEnded")(function* (store: Store) {
  const now = yield* Clock.currentTimeMillis;
  for (const { value } of yield* store.operations.unsettled()) {
    const made = value.target && (yield* store.targets.get(value.target.targetId))?.value;
    const stopped = made?.status === "stopped";
    const released =
      value.verb !== "create" &&
      made?.status === "running" &&
      made.connection !== "lost" &&
      (yield* store.holds.get(ComputeHoldId.make(value.operationId)))?.value.state === "released";
    const hasTime = value.quote && value.quote.validUntilMs > now;
    if (!stopped && !released && (hasTime || (yield* mayStillRun(store, value)))) continue;
    yield* store
      .transaction(settle(store, value, now))
      .pipe(Effect.catch((error) => Effect.logWarning("Could not count what was used", { error })));
  }
});

/** Gives back the money of a reservation that was never used. That of a used one is settled. */
const endHold = Effect.fnUntraced(function* (
  store: Store,
  { target, operationId, reservedMicros }: ComputeHold,
  used: boolean,
) {
  if (reservedMicros === 0) return;
  if (!used)
    return yield* charge(store, yield* providerOf(store, target), reservedMicros, "release");
  const { value, version } = yield* required(yield* store.operations.get(operationId), "lease");
  yield* written(yield* store.operations.replace({ ...value, unsettled: true }, version));
});

export const releaseAllocation = Effect.fn("ComputeController.releaseAllocation")(function* (
  store: Store,
  row: Stored<ComputeHold>,
) {
  const { value: hold, version } = row;
  if (hold.state === "released" || hold.state === "draining") return hold;
  const busy = (yield* store.jobs.forHold(hold.holdId)).length > 0;
  if (!busy) yield* endHold(store, hold, hold.state !== "held");
  const next: ComputeHold = { ...hold, state: busy ? "draining" : "released" };
  yield* written(yield* store.holds.replace(next, version));
  return next;
});

/** Whether a reservation came with the sandbox itself, whose create pays for it. */
const cameWithSandbox = (store: Store, { operationId }: ComputeHold) =>
  Effect.map(store.operations.get(operationId), (row) => row?.value.verb === "create");

/** Whether other threads work in a sandbox through the reservation that came with it. */
export const letsOthersIn = Effect.fn("ComputeController.letsOthersIn")(function* (
  store: Store,
  hold: ComputeHold,
) {
  if (!(yield* cameWithSandbox(store, hold))) return false;
  const bound = yield* store.bindings.forTarget(hold.target.targetId);
  return bound.some(
    ({ value: { threadId, binding } }) =>
      threadId !== hold.threadId && binding && sameTarget(binding.target, hold.target),
  );
});

/** Keeps what came with a sandbox, unless its thread is deleted and nobody else works there. */
export const releaseThread = Effect.fn("ComputeController.releaseThread")(function* (
  store: Store,
  threadId: ThreadId,
  deleted = false,
) {
  for (const hold of yield* store.holds.forThread(threadId)) {
    const kept = deleted ? letsOthersIn : cameWithSandbox;
    if (!(yield* kept(store, hold.value))) yield* releaseAllocation(store, hold);
  }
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
  if (job.exit !== null || !keep) yield* endHold(store, hold, job.exit !== null);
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
  for (const row of yield* store.holds.expired(yield* Clock.currentTimeMillis))
    yield* releaseAllocation(store, row);
});

export const reserve = Effect.fn("ComputeController.reserve")(function* (
  store: Store,
  request: Omit<Placement, "holders">,
  receipt: ComputeReceipt,
) {
  yield* openThread(store, request.authority.threadId);
  yield* reconcileHolds(store);
  const observation = yield* observe(store);
  const { candidates, rejection } = placements(observation, {
    ...request,
    holders: yield* lineage(store, request.authority.threadId),
  });
  const choice = candidates[0];
  if (!choice) return yield* rejection;
  const { targetId, generation, adapterId } = choice.eligibility.target;
  const { quote } = choice;
  yield* charge(store, adapterId, quote.reservedMicros, "reserve");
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
  { threadId, grants }: Pick<ComputeAuthority, "threadId" | "grants">,
  target: ComputeTargetRef,
  holdId?: ComputeHoldId,
) {
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* store.holds.forTarget(target.targetId);
  const holders = yield* lineage(store, threadId);
  let selected: Stored<ComputeHold> | null = null;
  for (const row of rows) {
    const h = row.value;
    if (!sameTarget(h.target, target)) continue;
    if (h.kind === "exclusive" && (!admits(h, holders, grants) || h.state === "draining"))
      return yield* failure("denied", "lease");
    if (
      (h.threadId === threadId || h.kind === "exclusive") &&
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
