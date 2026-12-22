import {
  type ComputeCreateInput,
  type ComputeFailure,
  type ComputeGrant,
  ComputeGrantId,
  type ComputeHold,
  ComputeHoldId,
  type ComputeLeaseInput,
  type ComputeListInput,
  type ComputeOperationId,
  type ComputePlaceInput,
  type ComputeReleaseInput,
  type ComputeSandboxPermission,
  type ComputeStopInput,
  type ComputeTargetRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { charge, observe, reconcileHolds, releaseAllocation, reserve } from "./Accounting.ts";
import type { ComputeActor, ComputeAuthority, ComputeRoute } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  failure,
  isFailure,
  lineage,
  newReceipt,
  openThread,
  publicResult,
  readBinding,
  ref,
  refused,
  replay,
  required,
  sameTarget,
  sandboxScope,
  type Store,
  unknownOutcome,
  updateReceipt,
  written,
} from "./Core.ts";
import { closeTarget, type jobs } from "./Jobs.ts";
import { budgetQuote, placements } from "./Placement.ts";
import {
  getAdapter,
  getTarget,
  recordTarget,
  refresh,
  route,
  transport,
  type ControllerPorts,
} from "./Routing.ts";

/** What a thread may do in a sandbox it created. Reservations stay the administrator's. */
const CREATED_ROOT = "/home/t3-job/project";
const CREATED_OPERATIONS: ReadonlyArray<ComputeSandboxPermission> = [
  "bind",
  "read",
  "write",
  "git",
  "exec",
  "terminal",
  "service",
  "preview",
  "capture",
  "offload",
  "replace",
  "stop",
];

/** Keeps a provider's refusal and undoes what was reserved for it. Anything else may have run. */
const providerFailed =
  <E, R>(store: Store, id: ComputeOperationId, undo: Effect.Effect<void, E, R>) =>
  (error: ComputeFailure) =>
    refused(error)
      ? store
          .transaction(
            undo.pipe(
              Effect.andThen(updateReceipt(store, id, { state: "failed", failure: error })),
            ),
          )
          .pipe(Effect.andThen(Effect.fail(error)))
      : unknownOutcome(store, id);

/** Ends a stop that failed or whose answer was lost. The next listing says what became of it. */
export const notStopping = Effect.fn("ComputeController.notStopping")(function* (
  store: Store,
  target: ComputeTargetRef,
  status: "running" | "unknown",
) {
  const row = yield* store.targets.get(target.targetId);
  if (row?.value.status === "stopping" && sameTarget(row.value, target))
    yield* written(yield* store.targets.replace({ ...row.value, status }, row.version));
});

/** Asks the provider to stop a sandbox already marked `stopping`, and closes what ran in it. */
export const stopTarget = Effect.fn("ComputeController.stopTarget")(function* (
  ports: ControllerPorts,
  route: ComputeRoute,
  target: ComputeTargetRef,
) {
  const { store } = ports;
  const { adapter, operationId } = route;
  const ended = (status: "running" | "unknown") =>
    store.transaction(notStopping(store, target, status)).pipe(publicResult);
  yield* transport(ports, adapter.environmentId)
    .stop(route, target)
    .pipe(
      Effect.tapError((error) => ended(refused(error) ? "running" : "unknown")),
      Effect.catch(providerFailed(store, operationId, Effect.void)),
      Effect.onInterrupt(() =>
        ended("unknown").pipe(Effect.andThen(unknownOutcome(store, operationId)), Effect.ignore),
      ),
    );
  yield* store.transaction(
    Effect.gen(function* () {
      yield* closeTarget(store, target);
      yield* updateReceipt(store, operationId, { state: "succeeded" });
    }),
  );
});

export function capacity(
  ports: ControllerPorts,
  notRunning: ReturnType<typeof jobs>["notRunning"],
) {
  const { store, policy } = ports;
  const readHold = Effect.fn("ComputeController.readHold")(function* (
    authority: ComputeAuthority,
    holdId: ComputeHoldId,
  ) {
    const hold = yield* required(yield* store.holds.get(holdId), "lease");
    if (hold.value.threadId !== authority.threadId) return yield* failure("denied", "lease");
    return hold;
  });

  const list = Effect.fn("ComputeService.list")(function* (
    actor: ComputeActor,
    input: ComputeListInput,
  ) {
    const { threadId } = input;
    yield* refresh(ports, yield* policy.resolve(actor, threadId));
    return yield* store.transaction(
      Effect.gen(function* () {
        const authority = yield* policy.resolve(actor, threadId);
        yield* reconcileHolds(store);
        const current = (yield* readBinding(store, threadId)).status.binding?.target ?? null;
        return placements(yield* observe(store), {
          authority,
          holders: yield* lineage(store, threadId),
          current,
          exclusive: false,
          listing: true,
          ttlSeconds: input.ttlSeconds ?? 1,
          ...(input.resources ? { resources: input.resources } : {}),
        }).candidates.map((c) => c.eligibility);
      }),
    );
  }, publicResult);

  const allocate = Effect.fn("ComputeController.allocate")(function* (
    actor: ComputeActor,
    input: ComputePlaceInput | ComputeLeaseInput,
  ) {
    const { threadId, ttlSeconds, target } = input;
    const initial = yield* policy.resolve(actor, threadId);
    const exclusive = "maxCostMicros" in input;
    const receipt = yield* newReceipt(initial.namespace, exclusive ? "lease" : "place", input);
    if (!(yield* replay(store, receipt))) yield* refresh(ports, initial);
    return yield* store.transaction(
      Effect.gen(function* () {
        const authority = yield* policy.resolve(actor, threadId);
        const old = yield* replay(store, receipt);
        if (old?.holdId) {
          const { value } = yield* readHold(authority, old.holdId);
          if (
            !authority.grants.some(
              ({ scope }) =>
                scope.kind === "sandbox" &&
                scope.target.targetId === value.target.targetId &&
                scope.target.generation === value.target.generation &&
                (!exclusive || scope.operations.includes("lease")),
            )
          )
            return yield* failure("denied", "grant");
          return value;
        }
        const current = (yield* readBinding(store, threadId)).status.binding?.target ?? null;
        const { hold, quote } = yield* reserve(
          store,
          {
            authority,
            current,
            ttlSeconds,
            exclusive,
            ...(target ? { requested: target } : {}),
            ...(exclusive
              ? { maxCostMicros: input.maxCostMicros }
              : { resources: input.resources }),
          },
          receipt,
        );
        yield* written(
          yield* store.operations.insert({
            ...receipt,
            state: "succeeded",
            holdId: hold.holdId,
            target: hold.target,
            quote,
          }),
        );
        return hold;
      }),
    );
  }, publicResult);

  const release = Effect.fn("ComputeService.release")(function* (
    actor: ComputeActor,
    input: ComputeReleaseInput,
  ) {
    const authority = yield* policy.resolve(actor, input.threadId);
    const receipt = yield* newReceipt(authority.namespace, "release", input);
    return yield* store.transaction(
      Effect.gen(function* () {
        const row = yield* readHold(authority, input.holdId);
        if (yield* replay(store, receipt)) return row.value;
        const hold = yield* releaseAllocation(store, row);
        yield* written(
          yield* store.operations.insert({ ...receipt, state: "succeeded", holdId: input.holdId }),
        );
        return hold;
      }),
    );
  }, publicResult);

  const create = Effect.fn("ComputeService.create")(function* (
    actor: ComputeActor,
    input: ComputeCreateInput,
  ) {
    const { threadId, adapterId, product, ttlSeconds, resources } = input;
    const state = yield* store.transaction(
      Effect.gen(function* () {
        const authority = yield* policy.resolve(actor, threadId);
        const grant = authority.grants.find(
          ({ scope }) =>
            scope.kind === "create" &&
            scope.adapterId === adapterId &&
            scope.products.includes(product),
        );
        if (!grant) return yield* failure("denied", "grant");
        const receipt = yield* newReceipt(authority.namespace, "create", input);
        const old = yield* replay(store, receipt);
        if (old?.target) return { existing: yield* getTarget(store, old.target) } as const;
        yield* openThread(store, threadId);
        const adapter = yield* getAdapter(store, adapterId, "create");
        const budget = (yield* store.budget.get(1))?.value ?? null;
        const quote = budgetQuote(budget, input, receipt.createdAtMs);
        if (isFailure(quote)) return yield* quote;
        if (quote.hourlyMicros === 0 && adapter.provider !== "sbx")
          return yield* failure("budget_exceeded", "rate");
        const outstanding: ComputeReceipt[] = [];
        for (const { value } of yield* store.operations.provisions(receipt.createdAtMs)) {
          const made = value.target && (yield* store.targets.get(value.target.targetId))?.value;
          if (!made || !["stopping", "stopped", "deleted"].includes(made.status))
            outstanding.push(value);
        }
        for (const key of ["cpuMillicores", "memoryBytes", "diskBytes"] as const) {
          const needed = outstanding.reduce(
            (sum, { quote }) => sum + (quote?.resources[key] ?? Number.POSITIVE_INFINITY),
            resources[key],
          );
          if (!budget || !Number.isSafeInteger(needed) || needed > budget.policy.quota[key])
            return yield* failure("budget_exceeded", "quota");
        }
        yield* charge(store, quote.reservedMicros, "reserve");
        yield* written(
          yield* store.operations.insert({ ...receipt, state: "dispatched", adapterId, quote }),
        );
        return { receipt, quote, adapter, authority, grant } as const;
      }),
    );
    if (state.existing) return state.existing;
    const {
      receipt: { operationId },
      quote,
      adapter,
      authority,
      grant,
    } = state;
    const creating = transport(ports, adapter.environmentId)
      .create(route(adapter, authority, operationId), {
        operationId,
        adapterId,
        product,
        resources,
        ttlSeconds,
        maxCostMicros: quote.reservedMicros,
        validUntilMs: quote.validUntilMs,
        policyRevision: quote.policyRevision,
      })
      .pipe(
        Effect.catch(
          providerFailed(store, operationId, charge(store, quote.reservedMicros, "release")),
        ),
      );
    const [target, skills] = yield* Effect.all(
      [creating, ports.workspaces.approvedSkills(threadId)],
      { concurrency: "unbounded" },
    );
    if (
      target.product !== product ||
      target.adapterId !== adapterId ||
      !target.managed ||
      target.expiresAtMs === null ||
      target.expiresAtMs > quote.validUntilMs
    )
      return yield* unknownOutcome(store, operationId);
    const created: ComputeGrant = {
      grantId: ComputeGrantId.make(operationId),
      threadId,
      issuer: grant.issuer,
      revision: 1,
      scope: {
        kind: "sandbox",
        target: ref(target),
        roots: [CREATED_ROOT],
        operations: skills ? [...CREATED_OPERATIONS, "skills"] : CREATED_OPERATIONS,
        ...(skills && { skills }),
      },
      expiresAtMs: Math.min(grant.expiresAtMs, target.expiresAtMs),
      revokedAtMs: null,
    };
    // The create paid for the whole sandbox until its end, so its reservation costs nothing more.
    const paid: ComputeHold = {
      holdId: ComputeHoldId.make(operationId),
      threadId,
      target: ref(target),
      kind: "exclusive",
      state: "held",
      resources,
      reservedMicros: 0,
      operationId,
      createdAtMs: yield* Clock.currentTimeMillis,
      expiresAtMs: target.expiresAtMs,
    };
    yield* store
      .transaction(
        Effect.gen(function* () {
          // A listing during the create may have recorded it already. Another create must not have.
          const now = yield* Clock.currentTimeMillis;
          const others = yield* store.operations.provisions(now);
          if (others.some(({ value }) => value.target && sameTarget(value.target, target)))
            return yield* failure("request_conflict", "generation");
          yield* recordTarget(store, adapter, target, now);
          yield* getTarget(store, target);
          yield* charge(store, quote.reservedMicros, "commit");
          // Revoked or switched off while the provider was creating: nothing more comes from it.
          const stillAllowed = yield* policy.resolve(actor, threadId).pipe(
            Effect.map(({ grants }) => grants.some(({ grantId }) => grantId === grant.grantId)),
            Effect.orElseSucceed(() => false),
          );
          if (stillAllowed) {
            yield* written(yield* store.grants.insert(created));
            if (target.cost.kind === "metered") yield* written(yield* store.holds.insert(paid));
          }
          yield* updateReceipt(store, operationId, { state: "succeeded", target: ref(target) });
        }),
      )
      .pipe(Effect.catch(() => unknownOutcome(store, operationId)));
    return target;
  }, publicResult);

  const stop = Effect.fn("ComputeService.stop")(function* (
    actor: ComputeActor,
    input: ComputeStopInput,
  ) {
    const { threadId, target } = input;
    const allowed = Effect.gen(function* () {
      const authority = yield* policy.resolve(actor, threadId);
      if (!sandboxScope(authority, target, "stop")) return yield* failure("denied", "grant");
      return authority;
    });
    yield* allowed;
    const over = yield* notRunning(yield* store.jobs.forTarget(target.targetId));
    const state = yield* store.transaction(
      Effect.gen(function* () {
        const authority = yield* allowed;
        const receipt = yield* newReceipt(authority.namespace, "stop", input);
        if (yield* replay(store, receipt)) return null;
        const { value, version } = yield* required(
          yield* store.targets.get(target.targetId),
          "provider",
        );
        if (value.generation !== target.generation || !value.managed || value.status !== "running")
          return yield* failure("unavailable", "generation");
        const adapter = yield* getAdapter(store, value.adapterId, "stop");
        const bound: ThreadId[] = [];
        for (const { value: row } of yield* store.bindings.forTarget(target.targetId)) {
          const child =
            row.threadId !== threadId &&
            (yield* lineage(store, row.threadId, "fork")).has(threadId);
          // A child that has finished keeps its binding, but uses the sandbox no longer.
          if (!child || (yield* store.runs.active(row.threadId))) bound.push(row.threadId);
        }
        if (
          (yield* store.holds.forTarget(target.targetId)).some(
            ({ value: hold }) => hold.threadId !== threadId,
          ) ||
          (yield* store.jobs.forTarget(target.targetId)).some(
            ({ value: job }) => !over.has(job.jobId),
          ) ||
          bound.length
        )
          return yield* failure("busy", "lease");
        const stopping = { ...value, status: "stopping" as const, channelReady: false };
        yield* written(yield* store.targets.replace(stopping, version));
        yield* written(yield* store.operations.insert({ ...receipt, state: "dispatched", target }));
        return route(adapter, authority, receipt.operationId);
      }),
    );
    if (state) yield* stopTarget(ports, state, target);
  }, publicResult);

  return { list, place: allocate, lease: allocate, release, create, stop };
}
