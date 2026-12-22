import {
  ComputeFailure,
  ComputeGrantId,
  type ComputeAdapter,
  type ComputeBinding,
  type ComputeBudget,
  type ComputeConfigureAdapterInput,
  type ComputeGrant,
  type ComputeGrantInput,
  type ComputeRevokeInput,
  type ComputeSetBudgetInput,
  type ComputeStopSandboxInput,
  type ComputeThreadInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { observe, reconcileHolds } from "./Accounting.ts";
import { hasChanged, lastSave } from "./Bindings.ts";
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
} from "./Core.ts";
import { requestCancel, type jobs } from "./Jobs.ts";
import { inventoryView, sandboxesView } from "./Placement.ts";
import { idleSince, ownJobs } from "./Reclaim.ts";
import { getAdapter, refresh, route, transport, type ControllerPorts } from "./Routing.ts";
import { saveAll } from "./workspace/AutoCapture.ts";

/** What a thread still does while a save takes longer than this gets one more. */
const quickSave = 30_000;

export function administration(
  ports: ControllerPorts,
  deliverCancel: ReturnType<typeof jobs>["deliverCancel"],
  capture: ComputeService["Service"]["capture"],
) {
  const { store, policy } = ports;
  const authenticate = Effect.fn("ComputeController.administrator")(function* (
    actor: ComputeActor,
  ) {
    const client = yield* admin(actor);
    yield* ports.verifyClient(client);
    return fingerprint(["compute-admin", client.sessionId]);
  });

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
    return yield* store.transaction(
      Effect.gen(function* () {
        yield* reconcileHolds(store);
        const view = inventoryView(yield* observe(store));
        const items = yield* Effect.forEach(view.items, (item) =>
          Effect.map(idleSince(store, item.target), (idleSinceMs) => ({
            ...item,
            ...(idleSinceMs && { idleSinceMs }),
          })),
        );
        return { ...view, items };
      }),
    );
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
        const { draining: _, ...known } = source;
        const next: ComputeAdapter = {
          ...known,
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
                ...row.value,
                channelReady: false,
                ...(row.value.connection !== "lost" && { connection: "unreachable" }),
                generation: row.value.generation + (relinked ? 1 : 0),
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
        const row = yield* store.budget.get(1);
        if (yield* replay(store, receipt)) return (yield* required(row, "policy")).value;
        const { policy: next } = input;
        if (
          (row?.value.policy.revision ?? 0) !== input.expectedRevision ||
          next.revision !== input.expectedRevision + 1
        )
          return yield* failure("request_conflict", "policy");
        if (
          next.endsAtMs <= next.startsAtMs ||
          next.endsAtMs <= (yield* Clock.currentTimeMillis) ||
          ![
            next.capMicros,
            next.endsAtMs,
            next.maxTtlSeconds,
            ...Object.values(next.quota),
            ...next.rates.map((rate) => rate.hourlyMicros),
          ].every(Number.isSafeInteger) ||
          new Set(next.rates.map((r) => fingerprint([r.adapterId, r.product]))).size !==
            next.rates.length
        )
          return yield* failure("invalid_request", "policy");
        const reservedMicros = row?.value.reservedMicros ?? 0;
        const rollover =
          row &&
          next.startsAtMs >= row.value.policy.endsAtMs &&
          (yield* Clock.currentTimeMillis) >= row.value.policy.endsAtMs &&
          reservedMicros === 0;
        const committedMicros = rollover ? 0 : (row?.value.committedMicros ?? 0);
        if (next.capMicros < reservedMicros + committedMicros)
          return yield* failure("budget_exceeded", "cap");
        const budget: ComputeBudget = { policy: next, reservedMicros, committedMicros };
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
      const from = yield* Clock.currentTimeMillis;
      const given = ({ threadId }: Pick<ComputeBinding, "threadId">) =>
        withoutSaving.includes(threadId);
      const saves = (id: string) => saveAll(store, capture, target, id, withoutSaving);
      let left = yield* saves(`stop:${clientRequestId}`);
      if (left.every(given) && (yield* Clock.currentTimeMillis) - from > quickSave)
        left = yield* saves(`stop-again:${clientRequestId}`);
      const unsaved = [];
      for (const binding of left) {
        const { threadId } = binding;
        const last = yield* lastSave(store, (yield* readBinding(store, threadId)).status);
        const busy = (yield* ownJobs(store, binding)).length > 0;
        if (last && !busy && !(yield* hasChanged(store, binding, last))) continue;
        unsaved.push({
          threadId,
          ...(last && { savedAtMs: last.atMs }),
          ...(last?.leftOut && { leftOut: last.leftOut }),
        });
      }
      // Names the given ones again, as the next answer has to cover them too.
      if (!unsaved.every(given))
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
