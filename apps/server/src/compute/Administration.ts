import {
  ComputeGrantId,
  type ComputeAdapter,
  type ComputeBudget,
  type ComputeConfigureAdapterInput,
  type ComputeGrant,
  type ComputeGrantInput,
  type ComputeRevokeInput,
  type ComputeSetBudgetInput,
  type ComputeThreadInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { observe, reconcileHolds } from "./Accounting.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import {
  admin,
  failure,
  fingerprint,
  newAdapterId,
  newReceipt,
  publicResult,
  replay,
  required,
  written,
} from "./Core.ts";
import { requestCancel, type jobs } from "./Jobs.ts";
import { inventoryView } from "./Placement.ts";
import { idleSince } from "./Reclaim.ts";
import { refresh, transport, type ControllerPorts } from "./Routing.ts";

export function administration(
  ports: ControllerPorts,
  deliverCancel: ReturnType<typeof jobs>["deliverCancel"],
) {
  const { store, policy } = ports;
  const authenticate = Effect.fn("ComputeController.administrator")(function* (
    actor: ComputeActor,
  ) {
    const client = yield* admin(actor);
    yield* ports.verifyClient(client);
    return fingerprint(["compute-admin", client.sessionId]);
  });

  const inventory = Effect.fn("ComputeService.inventory")(function* (actor: ComputeActor) {
    const namespace = yield* authenticate(actor);
    yield* refresh(ports, { namespace, runtimeMode: "full-access", interactionMode: "default" });
    yield* authenticate(actor);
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

  const subscribeInventory = (actor: ComputeActor) =>
    Stream.fromEffect(inventory(actor)).pipe(Stream.repeat(Schedule.spaced("30 seconds")));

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
        const active = yield* store.jobs.forGrant(value.grantId);
        for (const job of active) yield* requestCancel(store, job);
        return { value, cancelled: active.map((job) => job.value.jobId) };
      }),
    );
    yield* Effect.forEach(cancelled, deliverCancel, { concurrency: 16, discard: true });
    return value;
  }, publicResult);
  return { inventory, subscribeInventory, configureAdapter, setBudget, grants, grant, revoke };
}
