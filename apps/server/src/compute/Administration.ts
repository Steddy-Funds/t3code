import {
  ComputeFailure,
  ComputeGrantId,
  type ComputeAdapter,
  type ComputeBudget,
  type ComputeConfigureAdapterInput,
  type ComputeGrant,
  type ComputeGrantInput,
  type ComputeRevokeInput,
  type ComputeSetBudgetInput,
  type ComputeStopSandboxInput,
  type ComputeTargetRef,
  type ComputeThreadInput,
  type ComputeUnsaved,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { currentBudget, monthAt, observe, reconcileHolds, reservedSince } from "./Accounting.ts";
import { productSize } from "./Allowance.ts";
import { isSaved, lastSave } from "./Bindings.ts";
import { stopTarget } from "./Capacity.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import {
  admin,
  failure,
  fingerprint,
  newAdapterId,
  newReceipt,
  publicResult,
  readBinding,
  replay,
  required,
  sharedGrantId,
  written,
  type Store,
} from "./Core.ts";
import type { hub } from "./Hub.ts";
import { requestCancel, type jobs } from "./Jobs.ts";
import type { jobFiles } from "./OffloadWork.ts";
import { inventoryView, sandboxesView } from "./Placement.ts";
import { idleSince } from "./Reclaim.ts";
import {
  afterLink,
  getAdapter,
  refresh,
  route,
  transport,
  type ControllerPorts,
} from "./Routing.ts";
import { saveAll } from "./workspace/AutoCapture.ts";

/** What a thread still does while a save takes longer than this gets one more. */
const quickSave = 30_000;

/** Names the administrator's own requests. */
export const administrator = Effect.fn("ComputeController.administrator")(function* (
  ports: ControllerPorts,
  actor: ComputeActor,
) {
  const client = yield* admin(actor);
  yield* ports.verifyClient(client);
  return fingerprint(["compute-admin", client.sessionId]);
});

/** Whether limits can count at all, now. */
const checkPolicy = Effect.fn("ComputeController.checkPolicy")(function* (
  policy: ComputeBudget["policy"],
) {
  if (
    policy.endsAtMs <= policy.startsAtMs ||
    policy.endsAtMs <= (yield* Clock.currentTimeMillis) ||
    ![
      policy.capMicros,
      policy.endsAtMs,
      policy.maxTtlSeconds,
      ...Object.values(policy.quota),
      ...policy.rates.map((rate) => rate.hourlyMicros),
    ].every(Number.isSafeInteger) ||
    new Set(policy.rates.map((r) => fingerprint([r.adapterId, r.product]))).size !==
      policy.rates.length
  )
    return yield* failure("invalid_request", "policy");
});

/** The clock of who asks may be up to an hour ahead of this one, and then means now. */
const orNow = (atMs: number, now: number) => (atMs > now && atMs <= now + 3_600_000 ? now : atMs);

/** From when spending starts again every month. An older day than this month's would skip months. */
export const monthStart = Effect.fn("ComputeController.monthStart")(function* (
  asked: number | undefined,
  before: number | undefined,
) {
  if (asked === undefined || asked === before) return asked;
  const now = yield* Clock.currentTimeMillis;
  const from = orNow(asked, now);
  if (from > now || monthAt(from, now).startsAtMs !== from)
    return yield* failure("invalid_request", "policy");
  return from;
});

/**
 * The budget with another policy, and with or without a new start every month. Of a period that is
 * over only what is reserved for the time since then still counts. A start that lies ahead comes from
 * a clock that was wrong once, and is none.
 */
export const withPolicy = Effect.fn("ComputeController.withPolicy")(function* (
  store: Store,
  budget: ComputeBudget | undefined,
  asked: ComputeBudget["policy"],
  month?: ComputeSetBudgetInput["monthlyFromMs"],
) {
  const now = yield* Clock.currentTimeMillis;
  const before: Partial<ComputeBudget> = budget ?? {};
  const { providers, moved, monthlyFromMs: had, ...rest } = before;
  const isAhead = ({ countsFromMs = 0 }: Pick<ComputeBudget, "countsFromMs">) => countsFromMs > now;
  const monthlyFromMs = yield* monthStart(month === undefined ? had : (month ?? undefined), had);
  const from = isAhead(rest) ? Math.min(asked.startsAtMs, now) : orNow(asked.startsAtMs, now);
  const { startsAtMs, endsAtMs } =
    monthlyFromMs === undefined ? { ...asked, startsAtMs: from } : monthAt(monthlyFromMs, now);
  const policy = { ...asked, startsAtMs: Math.max(from, startsAtMs), endsAtMs };
  yield* checkPolicy(policy);
  const endedAtMs = budget?.policy.endsAtMs ?? Infinity;
  const isOver = now >= endedAtMs && policy.startsAtMs >= endedAtMs;
  const reservedFrom = yield* reservedSince(store);
  const counts = isOver || isAhead(rest);
  const countsFrom = isOver ? { countsFromMs: endedAtMs } : {};
  const reservedMicros = counts
    ? reservedFrom(countsFrom.countsFromMs)
    : (rest.reservedMicros ?? 0);
  const committedMicros = isOver ? 0 : (rest.committedMicros ?? 0);
  if (policy.capMicros < reservedMicros + committedMicros)
    return yield* failure("budget_exceeded", "cap");
  const movedStart = budget !== undefined && policy.startsAtMs !== budget.policy.startsAtMs;
  const next: ComputeBudget = {
    ...(counts ? { ...Struct.omit(rest, ["countsFromMs"]), ...countsFrom } : rest),
    // What linked machines had spent counts in its own period only.
    ...(moved && !isOver && { moved }),
    policy,
    reservedMicros,
    committedMicros,
    ...(monthlyFromMs !== undefined && { monthlyFromMs }),
    ...(providers && {
      providers: providers.map((one) => {
        const follows = isOver && one.monthlyFromMs === undefined;
        if (!follows && !isAhead(one))
          // Another start with the same spending isn't another period.
          return movedStart ? { countsFromMs: budget.policy.startsAtMs, ...one } : one;
        const own = follows ? { countsFromMs: endedAtMs } : {};
        const usedMicros = reservedFrom(own.countsFromMs, one.adapterId);
        return { ...Struct.omit(one, ["countsFromMs"]), ...own, usedMicros };
      }),
    }),
  };
  return next;
});

/**
 * Saves what the threads of a sandbox did, and names those whose work can't be saved. Those in
 * `withoutSaving` are named again, as the next answer has to cover them too.
 */
export const unsavedWork = Effect.fn("ComputeController.unsavedWork")(function* (
  store: Store,
  capture: ComputeService["Service"]["capture"],
  keepAll: ReturnType<typeof jobFiles>["keepAll"],
  target: ComputeTargetRef,
  id: string,
  withoutSaving: readonly ThreadId[],
) {
  const from = yield* Clock.currentTimeMillis;
  const saves = (id: string) => saveAll(store, capture, target, id, withoutSaving);
  let left = yield* saves(`stop:${id}`);
  if (
    left.every(({ threadId }) => withoutSaving.includes(threadId)) &&
    (yield* Clock.currentTimeMillis) - from > quickSave
  )
    left = yield* saves(`stop-again:${id}`);
  const unsaved: ComputeUnsaved[] = [];
  for (const binding of left) {
    const { threadId } = binding;
    const { status } = yield* readBinding(store, threadId);
    if (yield* isSaved(store, status)) continue;
    const last = yield* lastSave(store, status);
    unsaved.push({
      threadId,
      ...(last && { savedAtMs: last.atMs }),
      ...(last?.leftOut && { leftOut: last.leftOut }),
    });
  }
  const lost = yield* keepAll(target);
  // One that was sent there still changes files, and its thread works elsewhere.
  for (const { value: job } of yield* store.jobs.forTarget(target.targetId))
    if (job.sourceSnapshotDigest) lost.push(job.threadId);
  for (const threadId of lost)
    if (!unsaved.some((one) => one.threadId === threadId)) unsaved.push({ threadId });
  return unsaved;
});

export function administration(
  ports: ControllerPorts,
  deliverCancel: ReturnType<typeof jobs>["deliverCancel"],
  capture: ComputeService["Service"]["capture"],
  keepAll: ReturnType<typeof jobFiles>["keepAll"],
  { waitsFor, borrowerOf }: Pick<ReturnType<typeof hub>, "waitsFor" | "borrowerOf">,
) {
  const { store, policy } = ports;
  const authenticate = (actor: ComputeActor) => administrator(ports, actor);

  const askProviders = refresh(ports, {
    namespace: fingerprint(["compute-pages", ports.environmentId]),
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  // All open pages share it, so that ten of them don't ask every provider ten times.
  const [askTogether, askAnew] = Effect.runSync(
    Effect.cachedInvalidateWithTTL(askProviders, (exit) =>
      Exit.isSuccess(exit) ? "30 seconds" : 0,
    ),
  );

  const look = Effect.fn("ComputeController.look")(function* (
    allowed: Effect.Effect<unknown, ComputeFailure>,
    asked: typeof askProviders,
  ) {
    yield* allowed;
    yield* asked;
    yield* allowed;
    const view = yield* store.transaction(
      Effect.gen(function* () {
        yield* reconcileHolds(store);
        const view = inventoryView(yield* observe(store));
        const items = yield* Effect.forEach(view.items, (item) =>
          Effect.map(idleSince(store, item.target), (idleSinceMs) => ({
            ...item,
            ...(idleSinceMs && { idleSinceMs }),
          })),
        );
        const { adapters, budget } = view;
        const sizes = (budget?.policy.rates ?? []).flatMap(({ adapterId, product }) => {
          const adapter = adapters.find((one) => one.adapterId === adapterId);
          const fixed = adapter && productSize(adapter.provider, product);
          return fixed ? [{ adapterId, product, ...fixed }] : [];
        });
        return { ...view, items, sizes };
      }),
    );
    const items = yield* Effect.forEach(view.items, (item) =>
      item.target.status === "deleted"
        ? Effect.succeed(item)
        : Effect.map(borrowerOf(item.target), (usedBy) => ({ ...item, ...(usedBy && { usedBy }) })),
    );
    return { ...view, items };
  }, publicResult);

  const inventory = (actor: ComputeActor) => look(authenticate(actor), askProviders);
  const subscribeInventory = (actor: ComputeActor) =>
    Stream.fromEffect(look(authenticate(actor), askTogether)).pipe(
      Stream.repeat(Schedule.spaced("30 seconds")),
    );
  const subscribeSandboxes = (actor: ComputeActor) =>
    Stream.fromEffect(
      look(
        actor.kind === "client"
          ? ports.verifyClient(actor)
          : Effect.fail(failure("denied", "permission")),
        askTogether,
      ),
    ).pipe(Stream.map(sandboxesView), Stream.repeat(Schedule.spaced("30 seconds")));

  const configureAdapter = Effect.fn("ComputeService.configureAdapter")(function* (
    actor: ComputeActor,
    input: ComputeConfigureAdapterInput,
  ) {
    const namespace = yield* authenticate(actor);
    const receipt = yield* newReceipt(namespace, "configureAdapter", input);
    const id = newAdapterId(input.instanceId, input.environmentId);
    const old = yield* replay(store, receipt);
    if (old) return (yield* required(yield* store.adapters.get(id), "provider")).value;
    // A machine that is to be emptied may hardly answer any more.
    const enrolled =
      input.enabled && !input.draining
        ? yield* transport(ports, input.environmentId).enrolled(input.environmentId, id)
        : null;
    yield* authenticate(actor);
    return yield* store.transaction(
      Effect.gen(function* () {
        const previous = yield* store.adapters.get(id);
        if (yield* replay(store, receipt)) return (yield* required(previous, "provider")).value;
        if ((previous?.value.revision ?? 0) !== input.expectedRevision)
          return yield* failure("request_conflict", "policy");
        // Only adding it again looks at which account that takes.
        if (previous?.value.removed && previous.value.environmentId === ports.environmentId)
          return yield* failure("not_found", "provider");
        const source = enrolled ?? previous?.value;
        if (
          !source ||
          source.adapterId !== id ||
          source.provider !== input.provider ||
          source.instanceId !== input.instanceId ||
          source.environmentId !== input.environmentId ||
          (source.linkId === null) !== (input.environmentId === ports.environmentId)
        )
          return yield* failure("denied", "link");
        if (input.draining && !(input.enabled && previous?.value.enabled))
          return yield* failure("invalid_request", "provider");
        const { draining: _, off: _off, removed, ...known } = source;
        const kept = previous?.value.removed ? undefined : previous?.value;
        // Nobody signs in again by turning on what was removed.
        if (removed && !input.enabled) return yield* failure("not_found", "provider");
        const next: ComputeAdapter = {
          ...known,
          ...(kept && { name: kept.name, ...(kept.account && { account: kept.account }) }),
          revision: input.expectedRevision + 1,
          enabled: input.enabled,
          ...(input.draining && { draining: true }),
        };
        yield* written(
          previous
            ? yield* store.adapters.replace(next, previous.version)
            : yield* store.adapters.insert(next),
        );
        const relinked = previous?.value.linkId !== source.linkId;
        // The work there goes on when only `draining` changes.
        const same = previous?.value.enabled && input.enabled && !relinked;
        for (const row of same ? [] : yield* store.targets.forAdapter(id)) {
          yield* written(
            yield* store.targets.replace(
              {
                ...(relinked ? afterLink(next.provider, row.value) : row.value),
                channelReady: false,
                ...(row.value.connection !== "lost" && { connection: "unreachable" }),
              },
              row.version,
            ),
          );
        }
        yield* written(
          yield* store.operations.insert({ ...receipt, state: "succeeded", adapterId: id }),
        );
        return next;
      }),
    );
  }, publicResult);

  const setBudget = Effect.fn("ComputeService.setBudget")(function* (
    actor: ComputeActor,
    input: ComputeSetBudgetInput,
  ) {
    const namespace = yield* authenticate(actor);
    const receipt = yield* newReceipt(namespace, "setBudget", input);
    return yield* store.transaction(
      Effect.gen(function* () {
        const row = yield* currentBudget(store);
        if (yield* replay(store, receipt)) return (yield* required(row, "policy")).value;
        const { policy: next } = input;
        if (
          (row?.value.policy.revision ?? 0) !== input.expectedRevision ||
          next.revision !== input.expectedRevision + 1
        )
          return yield* failure("request_conflict", "policy");
        const budget = yield* withPolicy(store, row?.value, next, input.monthlyFromMs);
        yield* written(
          row
            ? yield* store.budget.replace(budget, row.version)
            : yield* store.budget.insert(budget),
        );
        yield* written(yield* store.operations.insert({ ...receipt, state: "succeeded" }));
        return budget;
      }),
    );
  }, publicResult);

  const grants = Effect.fn("ComputeService.grants")(function* (
    actor: ComputeActor,
    input: ComputeThreadInput,
  ) {
    yield* authenticate(actor);
    yield* policy.resolve(actor, input.threadId);
    return (yield* store.grants.forThread(input.threadId)).map((row) => row.value);
  }, publicResult);

  const grant = Effect.fn("ComputeService.grant")(function* (
    actor: ComputeActor,
    input: ComputeGrantInput,
  ) {
    const issuer = yield* authenticate(actor);
    const receipt = yield* newReceipt(issuer, "grant", input);
    const scope = yield* policy.grantScope(actor, input);
    return yield* store.transaction(
      Effect.gen(function* () {
        yield* policy.resolve(actor, input.threadId);
        const old = yield* replay(store, receipt);
        if (old?.grantId)
          return (yield* required(yield* store.grants.get(old.grantId), "grant")).value;
        if (input.expiresAtMs <= (yield* Clock.currentTimeMillis))
          return yield* failure("denied", "expired");
        const grantId = ComputeGrantId.make(receipt.operationId);
        const value: ComputeGrant = {
          grantId,
          scope,
          issuer,
          threadId: input.threadId,
          revision: 1,
          expiresAtMs: input.expiresAtMs,
          revokedAtMs: null,
        };
        yield* written(yield* store.grants.insert(value));
        yield* written(yield* store.operations.insert({ ...receipt, state: "succeeded", grantId }));
        return value;
      }),
    );
  }, publicResult);

  const revoke = Effect.fn("ComputeService.revoke")(function* (
    actor: ComputeActor,
    input: ComputeRevokeInput,
  ) {
    const issuer = yield* authenticate(actor);
    const receipt = yield* newReceipt(issuer, "revoke", input);
    const { value, cancelled } = yield* store.transaction(
      Effect.gen(function* () {
        const row = yield* required(yield* store.grants.get(input.grantId), "grant");
        if (row.value.threadId !== input.threadId) return yield* failure("denied", "grant");
        if (yield* replay(store, receipt)) return { value: row.value, cancelled: [] };
        if (row.value.revision !== input.expectedRevision)
          return yield* failure("request_conflict", "grant");
        const value: ComputeGrant = {
          ...row.value,
          revision: input.expectedRevision + 1,
          revokedAtMs: row.value.revokedAtMs ?? (yield* Clock.currentTimeMillis),
        };
        yield* written(yield* store.grants.replace(value, row.version));
        yield* written(
          yield* store.operations.insert({
            ...receipt,
            state: "succeeded",
            grantId: value.grantId,
          }),
        );
        // Other threads that use the sandbox do so by this right.
        const active = [
          ...(yield* store.jobs.forGrant(value.grantId)),
          ...(yield* store.jobs.forGrant(sharedGrantId(value.grantId))),
        ];
        for (const job of active) yield* requestCancel(store, job);
        return { value, cancelled: active.map((job) => job.value.jobId) };
      }),
    );
    yield* Effect.forEach(cancelled, deliverCancel, { concurrency: 16, discard: true });
    return value;
  }, publicResult);

  const stopSandbox = Effect.fn("ComputeService.stopSandbox")(function* (
    actor: ComputeActor,
    input: ComputeStopSandboxInput,
  ) {
    const { target, clientRequestId, withoutSaving = [] } = input;
    const namespace = yield* authenticate(actor);
    const receipt = yield* newReceipt(namespace, "stop", input);
    /** Null once it is stopped or stopping, by this request or another. */
    const running = Effect.gen(function* () {
      if (yield* replay(store, receipt)) return null;
      const row = yield* required(yield* store.targets.get(target.targetId), "provider");
      if (row.value.generation !== target.generation)
        return yield* failure("unavailable", "generation");
      return ["starting", "running", "unknown"].includes(row.value.status) ? row : null;
    });
    const save = Effect.gen(function* () {
      const machine = input.withoutSaving ? null : yield* waitsFor(target);
      if (machine !== null) {
        const { name } = (yield* required(yield* store.targets.get(target.targetId), "provider"))
          .value;
        return yield* new ComputeFailure({
          code: "approval_required",
          reason: "unsaved",
          unsaved: [],
          linked: [{ machine, name }],
        });
      }
      const unsaved = yield* unsavedWork(
        store,
        capture,
        keepAll,
        target,
        clientRequestId,
        withoutSaving,
      );
      if (!unsaved.every(({ threadId }) => withoutSaving.includes(threadId)))
        return yield* new ComputeFailure({ code: "approval_required", reason: "unsaved", unsaved });
    });
    const stopping = store.transaction(
      Effect.gen(function* () {
        const row = yield* running;
        if (!row) return null;
        const adapter = yield* getAdapter(store, row.value.adapterId, "stop");
        const next = { ...row.value, status: "stopping" as const, channelReady: false };
        yield* written(yield* store.targets.replace(next, row.version));
        yield* written(yield* store.operations.insert({ ...receipt, state: "dispatched", target }));
        const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
        return route(adapter, { namespace, ...modes }, receipt.operationId);
      }),
    );
    const row = yield* running;
    if (!row) return;
    yield* getAdapter(store, row.value.adapterId, "stop");
    // Confirmed by a person, so a window closed meanwhile does not keep it running.
    const fiber = yield* save.pipe(
      Effect.andThen(stopping),
      Effect.flatMap((sent) => (sent ? stopTarget(ports, sent, target) : Effect.void)),
      Effect.forkDetach,
    );
    yield* Fiber.join(fiber);
  }, publicResult);

  return {
    inventory,
    subscribeInventory,
    subscribeSandboxes,
    configureAdapter: (actor: ComputeActor, input: ComputeConfigureAdapterInput) =>
      Effect.ensuring(configureAdapter(actor, input), askAnew),
    setBudget,
    grants,
    grant,
    revoke,
    stopSandbox,
  };
}
