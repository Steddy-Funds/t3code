import {
  type ComputeAdapterId,
  type ComputeBudget,
  ComputeHoldId,
  type ComputeHold,
  type ComputeJob,
  type ComputeTargetRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";

import type { ComputeQuote, ComputeReceipt } from "./ComputeReceipt.ts";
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
    // What a linked machine lends takes its room there.
    if (
      value.quote?.source !== "budget" ||
      (made && ["stopping", "stopped", "deleted"].includes(made.status))
    )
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
    budget: (yield* currentBudget(store))?.value ?? null,
    quotaUse: (yield* quotaUse(store, now)).inUse,
  };
  return observation;
});

/** The month that a moment is in, for spending that starts again every month from then. */
export const monthAt = (fromMs: number, atMs: number) => {
  const from = DateTime.makeUnsafe(fromMs);
  // Always from the first day, so that the 31st comes back after a shorter month.
  const start = (months: number) => DateTime.toEpochMillis(DateTime.add(from, { months }));
  const [first, at] = [from, DateTime.makeUnsafe(atMs)].map(DateTime.toPartsUtc);
  let months = first && at ? (at.year - first.year) * 12 + at.month - first.month : 0;
  if (start(months) > atMs) months--;
  return { startsAtMs: start(months), endsAtMs: start(months + 1) };
};

type Monthly = Pick<ComputeBudget, "monthlyFromMs" | "countsFromMs">;

/** When the month began that has yet to start for this spending, or null. */
const monthDue = ({ monthlyFromMs, countsFromMs = 0 }: Monthly, now: number) => {
  if (monthlyFromMs === undefined) return null;
  const { startsAtMs } = monthAt(monthlyFromMs, now);
  return startsAtMs > Math.max(monthlyFromMs, countsFromMs) ? startsAtMs : null;
};

/** What a request costs from when it was sent until then. The price of its start is due at once. */
const costBy = ({ quote, createdAtMs }: ComputeReceipt, atMs: number) => {
  if (!quote) return 0;
  const { hourlyMicros, start } = quote;
  const time = costMicros(hourlyMicros, Math.ceil(Math.max(0, atMs - createdAtMs) / 1000));
  return start && atMs > start.atMs ? time + start.micros : time;
};

/** The same, at most what was reserved. */
const costUntil = (receipt: ComputeReceipt, atMs: number) =>
  Math.min(receipt.quote?.reservedMicros ?? 0, costBy(receipt, atMs));

/** The part that counted in an earlier month. */
const countedBefore = (receipt: ComputeReceipt, { countsFromMs }: Monthly) =>
  countsFromMs === undefined ? 0 : costUntil(receipt, countsFromMs);

/** A reservation's money comes from the provider of its sandbox. */
const providerOf = Effect.fnUntraced(function* (
  store: Store,
  { adapterId, target }: ComputeReceipt,
) {
  if (adapterId) return adapterId;
  const row = target ? yield* store.targets.get(target.targetId) : null;
  return (yield* required(row, "provider")).value.adapterId;
});

/** Every request whose money is still reserved. */
const reservations = Effect.fnUntraced(function* (store: Store) {
  const open = new Map<string, ComputeReceipt>();
  for (const { value } of yield* store.operations.pending())
    if (value.verb === "create" && !value.peerSession) open.set(value.operationId, value);
  for (const { value } of yield* store.operations.unsettled()) open.set(value.operationId, value);
  for (const { value: hold } of yield* store.holds.active()) {
    if (hold.reservedMicros === 0) continue;
    const { value } = yield* required(yield* store.operations.get(hold.operationId), "lease");
    open.set(value.operationId, value);
  }
  return yield* Effect.forEach(open.values(), (receipt) =>
    Effect.map(providerOf(store, receipt), (adapterId) => ({ receipt, adapterId })),
  );
});

/** How much of the reserved money is for the time from then on, or all of it. */
export const reservedSince = Effect.fnUntraced(function* (store: Store) {
  const open = yield* reservations(store);
  return (countsFromMs?: number, adapterId?: ComputeAdapterId) =>
    open
      .filter((one) => adapterId === undefined || one.adapterId === adapterId)
      .reduce(
        (sum, { receipt }) =>
          sum +
          (receipt.quote?.reservedMicros ?? 0) -
          (countsFromMs === undefined ? 0 : costUntil(receipt, countsFromMs)),
        0,
      );
});

/**
 * The budget now, and the only way to read what is spent. The first look in a new month starts it,
 * however long T3 was off: what was spent is gone, and of what is reserved only the time from then on
 * counts. So a sandbox that runs across the change counts in each month for its time there.
 */
export const currentBudget = Effect.fn("ComputeController.currentBudget")(function* (store: Store) {
  const now = yield* Clock.currentTimeMillis;
  const isDue = ({ value }: Stored<ComputeBudget>) =>
    [value, ...(value.providers ?? [])].some((one) => monthDue(one, now) !== null);
  const found = yield* store.budget.get(1);
  if (!found || !isDue(found)) return found;
  return yield* store.transaction(
    Effect.gen(function* () {
      const row = yield* required(yield* store.budget.get(1), "cap");
      if (!isDue(row)) return row;
      const { value, version } = row;
      const reservedFrom = yield* reservedSince(store);
      const start = monthDue(value, now);
      const next: ComputeBudget = {
        // What linked machines had spent before they switched counts in its own month only.
        ...(start === null ? value : Struct.omit(value, ["moved"])),
        ...(start !== null &&
          value.monthlyFromMs !== undefined && {
            policy: { ...value.policy, ...monthAt(value.monthlyFromMs, now) },
            reservedMicros: reservedFrom(start),
            committedMicros: 0,
            countsFromMs: start,
          }),
        providers: providerBudgets(value, values(yield* store.adapters.all())).map((one) => {
          const own = one.monthlyFromMs === undefined ? start : monthDue(one, now);
          return own === null
            ? one
            : { ...one, usedMicros: reservedFrom(own, one.adapterId), countsFromMs: own };
        }),
      };
      yield* written(yield* store.budget.replace(next, version));
      return { value: next, version: version + 1 };
    }),
  );
});

/** Adds to what is reserved, in the total and at a provider, whose months may differ. */
const addReserved = Effect.fnUntraced(function* (
  store: Store,
  { value, version }: Stored<ComputeBudget>,
  adapterId: ComputeAdapterId,
  amountIn: (one: Monthly) => number,
) {
  const reservedMicros = value.reservedMicros + amountIn(value);
  const providers = providerBudgets(value, values(yield* store.adapters.all())).map((one) =>
    one.adapterId === adapterId ? { ...one, usedMicros: one.usedMicros + amountIn(one) } : one,
  );
  yield* written(yield* store.budget.replace({ ...value, reservedMicros, providers }, version));
});

/** Changes what a request reserves, also where part of it counted in an earlier month. */
export const requote = Effect.fnUntraced(function* (
  store: Store,
  { value, version }: Stored<ComputeReceipt>,
  quote: ComputeQuote,
) {
  const next = { ...value, quote };
  const budget = yield* required(yield* currentBudget(store), "cap");
  const here = (receipt: ComputeReceipt, one: Monthly) =>
    (receipt.quote?.reservedMicros ?? 0) - countedBefore(receipt, one);
  if (quote.reservedMicros !== value.quote?.reservedMicros)
    yield* addReserved(
      store,
      budget,
      yield* providerOf(store, value),
      (one) => here(next, one) - here(value, one),
    );
  yield* written(yield* store.operations.replace(next, version));
});

/** Reserves what a request may cost at most. */
export const charge = Effect.fn("ComputeController.charge")(function* (
  store: Store,
  adapterId: ComputeAdapterId,
  amount: number,
) {
  if (amount === 0) return;
  const row = yield* required(yield* currentBudget(store), "cap");
  const used = row.value.reservedMicros + row.value.committedMicros + amount;
  if (
    !Number.isSafeInteger(used) ||
    used > row.value.policy.capMicros ||
    isOverOwnCap(row.value, adapterId, amount)
  )
    return yield* failure("budget_exceeded", "cap");
  yield* addReserved(store, row, adapterId, () => amount);
});

/** Ends what a request reserved: what it spent stays counted, and the rest is given back. */
export const conclude = Effect.fn("ComputeController.conclude")(function* (
  store: Store,
  receipt: ComputeReceipt,
  spentMicros: number,
) {
  const reserved = receipt.quote?.reservedMicros ?? 0;
  if (reserved === 0) return;
  const adapterId = yield* providerOf(store, receipt);
  const { value, version } = yield* required(yield* currentBudget(store), "cap");
  // The total and the provider's own limit may be in different months.
  const change = (one: Monthly) => {
    const before = countedBefore(receipt, one);
    return { reserved: reserved - before, spent: Math.max(0, spentMicros - before) };
  };
  const total = change(value);
  const reservedMicros = value.reservedMicros - total.reserved;
  if (reservedMicros < 0) return yield* failure("budget_exceeded", "cap");
  const committedMicros = value.committedMicros + total.spent;
  const providers = providerBudgets(value, values(yield* store.adapters.all())).map((one) => {
    if (one.adapterId !== adapterId) return one;
    const own = change(one);
    return { ...one, usedMicros: Math.max(0, one.usedMicros - own.reserved + own.spent) };
  });
  yield* written(
    yield* store.budget.replace({ ...value, reservedMicros, committedMicros, providers }, version),
  );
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
  if (!unsettled) return;
  yield* conclude(store, settled, costUntil(settled, endedAtMs));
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
    const { verb, quote, target } = value;
    if (verb !== "create" || !quote || !target || quote.validUntilMs > now) continue;
    const made = (yield* store.targets.get(target.targetId))?.value;
    if (made?.adapterId !== adapterId || !COSTS.has(made.status)) continue;
    const budget = yield* required(yield* currentBudget(store), "cap");
    const { policy, reservedMicros, committedMicros, countsFromMs = 0 } = budget.value;
    // What an earlier month has to bear takes nothing from this one, and is not given back in it.
    const most =
      Math.max(quote.reservedMicros, costBy(value, countsFromMs)) +
      (policy.capMicros - reservedMicros - committedMicros);
    const micros = Math.min(costBy(value, now + NEXT_LOOK_MS), most);
    if (micros <= quote.reservedMicros) continue;
    yield* requote(store, { value, version }, { ...quote, reservedMicros: micros });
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
  { operationId, reservedMicros }: ComputeHold,
  used: boolean,
) {
  if (reservedMicros === 0) return;
  const { value, version } = yield* required(yield* store.operations.get(operationId), "lease");
  if (!used) return yield* conclude(store, value, 0);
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
export const cameWithSandbox = (store: Store, { operationId }: ComputeHold) =>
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
  yield* charge(store, adapterId, quote.reservedMicros);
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
