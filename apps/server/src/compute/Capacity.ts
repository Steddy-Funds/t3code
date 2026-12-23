import {
  COMPUTE_MACHINE,
  type ComputeAdapter,
  type ComputeCreateInput,
  type ComputeCreateRequest,
  ComputeFailure,
  ComputeGrantId,
  ComputeHoldId,
  type ComputeLeaseInput,
  type ComputeListInput,
  ComputeOperationId,
  type ComputePlaceInput,
  type ComputeProvision,
  type ComputeReleaseInput,
  type ComputeResources,
  type ComputeSandboxPermission,
  type ComputeSandboxTarget,
  type ComputeStopInput,
  type ComputeTargetRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";

import {
  charge,
  conclude,
  currentBudget,
  letsOthersIn,
  observe,
  quotaUse,
  reconcileHolds,
  releaseAllocation,
  reserve,
} from "./Accounting.ts";
import { keptStarts, limitExtraStart, productSize, wantedFor } from "./Allowance.ts";
import type { ComputeActor, ComputeAuthority, ComputeRoute } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  askedForDocker,
  failure,
  fingerprint,
  isFailure,
  isUnasked,
  lineage,
  linkOfIssuer,
  newReceipt,
  openThread,
  operationId,
  pickedProvider,
  pickProvider,
  publicResult,
  readBinding,
  ref,
  refused,
  replay,
  required,
  sameTarget,
  sandboxScope,
  START,
  type Store,
  threadRoot,
  unknownOutcome,
  updateReceipt,
  written,
} from "./Core.ts";
import { latestEnd } from "./Extension.ts";
import { closeTarget, type jobs } from "./Jobs.ts";
import type { jobFiles } from "./OffloadWork.ts";
import {
  budgetQuote,
  connectionOf,
  dimensions,
  includedQuote,
  mapResources,
  placements,
} from "./Placement.ts";
import {
  getAdapter,
  getTarget,
  recordTarget,
  refresh,
  route,
  transport,
  type ControllerPorts,
} from "./Routing.ts";
import type { KeptStarts, PayStart } from "./SandboxProvider.ts";
import { isExpecting, type Arrivals } from "./Sharing.ts";
import { isGone } from "./WorkspaceAccess.ts";

/** What a thread may do in a sandbox it created. */
const CREATED_OPERATIONS: ReadonlyArray<ComputeSandboxPermission> = [
  "bind",
  "read",
  "write",
  "git",
  "exec",
  "terminal",
  "service",
  "preview",
  "lease",
  "capture",
  "offload",
  "replace",
  "stop",
];

type CreateRequest = typeof ComputeCreateRequest.Type &
  Pick<ComputeProvision, keyof KeptStarts | "whole">;

interface CreateOwner {
  readonly actor: ComputeActor;
  readonly threadId: ThreadId;
}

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
      Effect.catch((error) =>
        refused(error)
          ? updateReceipt(store, operationId, { state: "failed", failure: error }).pipe(
              Effect.andThen(Effect.fail(error)),
            )
          : unknownOutcome(store, operationId),
      ),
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
  keepAll: ReturnType<typeof jobFiles>["keepAll"],
  arrivals: Arrivals = new Map(),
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
        if (yield* letsOthersIn(store, row.value)) return yield* failure("busy", "lease");
        const hold = yield* releaseAllocation(store, row);
        yield* written(
          yield* store.operations.insert({ ...receipt, state: "succeeded", holdId: input.holdId }),
        );
        return hold;
      }),
    );
  }, publicResult);

  const createGrant = (
    { grants }: ComputeAuthority,
    { adapterId, product }: Pick<ComputeProvision, "adapterId" | "product">,
  ) =>
    grants.find(
      ({ scope }) =>
        scope.kind === "create" &&
        scope.adapterId === adapterId &&
        scope.products.includes(product),
    );

  /** Null once the create has ended, which another look for the same sandbox may have done. */
  const waiting = Effect.fn("ComputeController.waiting")(function* (id: ComputeOperationId) {
    const { value } = yield* required(yield* store.operations.get(id), "idempotency");
    return value.state === "dispatched" || value.state === "unknown" ? value : null;
  });

  /**
   * Gives the thread what the provider made for it. Its money stays reserved until it has stopped.
   * Without a thread it is a linked machine's, whose own server gives it to one.
   */
  const recordCreated = Effect.fn("ComputeController.recordCreated")(function* (
    owner: CreateOwner | null,
    adapter: ComputeAdapter,
    { operationId, product, resources, maxCostMicros, validUntilMs }: ComputeProvision,
    target: ComputeSandboxTarget,
  ) {
    const { expiresAtMs } = target;
    if (
      target.product !== product ||
      target.adapterId !== adapter.adapterId ||
      expiresAtMs === null ||
      expiresAtMs > validUntilMs
    )
      return yield* unknownOutcome(store, operationId);
    const skills = owner && (yield* ports.workspaces.approvedSkills(owner.threadId));
    yield* store
      .transaction(
        Effect.gen(function* () {
          const receipt = yield* waiting(operationId);
          if (!receipt) return;
          // A listing during the create may have recorded it already. Another create must not have.
          const now = yield* Clock.currentTimeMillis;
          const others = yield* store.operations.provisions(now);
          if (others.some(({ value }) => value.target && sameTarget(value.target, target)))
            return yield* failure("request_conflict", "generation");
          yield* recordTarget(store, adapter, target, now);
          yield* getTarget(store, target);
          // Revoked or switched off while the provider was creating: nothing more comes from it.
          const grant =
            owner &&
            (yield* policy.resolve(owner.actor, owner.threadId).pipe(
              Effect.map((authority) =>
                createGrant(authority, { adapterId: adapter.adapterId, product }),
              ),
              Effect.orElseSucceed(() => undefined),
            ));
          if (grant) {
            const { threadId } = owner;
            const latest = latestEnd((yield* store.budget.get(1))?.value, receipt);
            yield* written(
              yield* store.grants.insert({
                grantId: ComputeGrantId.make(operationId),
                threadId,
                issuer: grant.issuer,
                revision: 1,
                scope: {
                  kind: "sandbox",
                  target: ref(target),
                  roots: [threadRoot(threadId)],
                  operations: skills ? [...CREATED_OPERATIONS, "skills"] : CREATED_OPERATIONS,
                  ...(skills && { skills }),
                },
                expiresAtMs: Math.min(grant.expiresAtMs, Math.max(expiresAtMs, latest ?? 0)),
                revokedAtMs: null,
              }),
            );
            // The create pays for the whole sandbox until its end, so its reservation costs nothing more.
            if (target.cost.kind === "metered")
              yield* written(
                yield* store.holds.insert({
                  holdId: ComputeHoldId.make(operationId),
                  threadId,
                  target: ref(target),
                  kind: "exclusive",
                  state: "held",
                  resources,
                  reservedMicros: 0,
                  operationId,
                  createdAtMs: now,
                  expiresAtMs,
                }),
              );
          }
          yield* updateReceipt(store, operationId, {
            state: "succeeded",
            target: ref(target),
            ...(maxCostMicros > 0 && { unsettled: true }),
          });
        }),
      )
      .pipe(Effect.catch(() => unknownOutcome(store, operationId)));
    return target;
  });

  /**
   * Reserves the price of a start beyond the plan, at most `most`, as part of its request. The price
   * was read a moment ago, and in one transaction no two starts take the same money.
   */
  const payStart = (id: ComputeOperationId, most: number): PayStart =>
    Effect.fn("ComputeController.payStart")(function* (none, reserve) {
      yield* store.transaction(
        Effect.gen(function* () {
          const { value, version } = yield* required(
            yield* store.operations.get(id),
            "idempotency",
          );
          const { quote, adapterId } = value;
          const over = value.state !== "dispatched" || value.givenUp;
          if (over || !quote || quote.start || !adapterId) return yield* failure("busy", "storage");
          const asked = yield* limitExtraStart(store, adapterId, none);
          const { micros = 0, limit } = asked.extraStart ?? {};
          if (micros === 0 || limit || micros > most)
            return yield* new ComputeFailure({ code: "busy", reason: "rate", ...asked });
          if (!reserve) return;
          yield* charge(store, adapterId, micros);
          const start = { micros, atMs: yield* Clock.currentTimeMillis };
          const reservedMicros = quote.reservedMicros + micros;
          const paid = { ...value, quote: { ...quote, reservedMicros, start } };
          yield* written(yield* store.operations.replace(paid, version));
        }),
      );
    }, publicResult);

  /**
   * Frees the quota and the money of a create that made nothing. One that has ended counts in full.
   * One that is only not listed can still turn up, and then its start was paid.
   */
  const createFailed = Effect.fn("ComputeController.createFailed")(function* (
    { operationId }: ComputeProvision,
    error: ComputeFailure,
  ) {
    if (!refused(error)) return yield* unknownOutcome(store, operationId);
    yield* store.transaction(
      Effect.gen(function* () {
        const receipt = yield* waiting(operationId);
        if (!receipt) return;
        const { reservedMicros = 0, start } = receipt.quote ?? {};
        const spent =
          error.code !== "not_found" || error.reason === "storage"
            ? 0
            : error.reason === "expired"
              ? reservedMicros
              : (start?.micros ?? 0);
        yield* conclude(store, receipt, spent);
        yield* updateReceipt(store, operationId, {
          state: "failed",
          failure: error,
          // Only those that were paid count for the month.
          ...(receipt.quote?.start &&
            spent === 0 && { quote: Struct.omit(receipt.quote, ["start"]) }),
        });
      }),
    );
    return yield* error;
  });

  /** Looks for the sandbox of a create without an answer. Only `not_found` says there is none. */
  const lookUp = Effect.fn("ComputeController.lookUp")(function* (
    route: ComputeRoute,
    provision: ComputeProvision,
  ) {
    return yield* transport(ports, route.adapter.environmentId)
      .recover(route, provision)
      .pipe(
        Effect.timeoutOrElse({
          duration: "20 seconds",
          orElse: () => Effect.fail(failure("outcome_unknown", "provider")),
        }),
        Effect.mapError((error) =>
          error.code === "not_found" ? error : failure("outcome_unknown", "provider"),
        ),
      );
  });

  const provide = Effect.fn("ComputeController.provide")(function* (
    owner: CreateOwner | null,
    route: ComputeRoute,
    provision: ComputeProvision,
    maxStartMicros = 0,
  ) {
    // What a linked machine gets costs nothing beyond the plan.
    const pay = owner ? payStart(provision.operationId, maxStartMicros) : undefined;
    const target = yield* transport(ports, route.adapter.environmentId)
      .create(route, provision, pay)
      .pipe(
        Effect.catchIf(
          (error) => !refused(error),
          () => lookUp(route, provision),
        ),
        Effect.catch((error) => createFailed(provision, error)),
      );
    return yield* recordCreated(owner, route.adapter, provision, target);
  });

  /** Takes the room and the money for a new sandbox, and writes down that its provider is asked. */
  const reserveCreate = Effect.fn("ComputeController.reserveCreate")(function* (
    receipt: ComputeReceipt,
    modes: Pick<ComputeAuthority, "namespace" | "runtimeMode" | "interactionMode">,
    input: CreateRequest,
  ) {
    const { adapterId, product, docker, ttlSeconds, keepStarts, paidStartMicros, whole } = input;
    const adapter = yield* getAdapter(store, adapterId, "create");
    const least: Partial<ComputeResources> = productSize(adapter.provider, product) ?? {};
    const resources = mapResources((key) => Math.max(input.resources[key], least[key] ?? 0));
    const budget = (yield* currentBudget(store))?.value ?? null;
    const elsewhere = adapter.provider === COMPUTE_MACHINE;
    if (budget && !elsewhere) {
      const { quota: limit } = budget.policy;
      const { inUse, sandboxes } = yield* quotaUse(store, receipt.createdAtMs);
      if (dimensions.some((key) => inUse[key] + resources[key] > limit[key]))
        return yield* new ComputeFailure({
          code: "budget_exceeded",
          reason: "quota",
          quota: { asked: resources, inUse, limit, sandboxes },
        });
    }
    const quote = elsewhere
      ? includedQuote({ resources, ttlSeconds }, receipt.createdAtMs)
      : budgetQuote(budget, { ...input, resources }, receipt.createdAtMs);
    if (isFailure(quote)) return yield* quote;
    yield* charge(store, adapterId, quote.reservedMicros);
    yield* written(
      yield* store.operations.insert({
        ...receipt,
        state: "dispatched",
        adapterId,
        product,
        ...(docker && { docker }),
        quote,
      }),
    );
    const { operationId } = receipt;
    const provision: ComputeProvision = {
      operationId,
      adapterId,
      product,
      resources,
      ...(docker && { docker }),
      ttlSeconds,
      maxCostMicros: quote.reservedMicros,
      validUntilMs: quote.validUntilMs,
      policyRevision: quote.policyRevision,
      ...(keepStarts && { keepStarts }),
      ...(paidStartMicros && { paidStartMicros }),
      ...(whole && { whole }),
    };
    return { route: route(adapter, modes, operationId), provision } as const;
  });

  const create = Effect.fn("ComputeService.create")(function* (
    actor: ComputeActor,
    input: ComputeCreateInput,
    how: {
      /** A linked machine makes it as large as asked, or not at all. */
      readonly asAsked?: boolean;
      /** For one command that a person runs beside the thread, which never goes in there itself. */
      readonly forCommand?: true;
    } = {},
  ) {
    const { threadId, adapterId, docker, clientRequestId } = input;
    const { asAsked, forCommand } = how;
    const byItself = forCommand || clientRequestId.startsWith(START);
    // Asked each time, since what is stored of a linked server can be from before its last update.
    const known = docker && (yield* store.adapters.get(adapterId))?.value;
    const enrolled = known
      ? yield* transport(ports, known.environmentId)
          .enrolled(known.environmentId, adapterId)
          .pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.fail(failure("unavailable", "link")),
            }),
            Effect.result,
          )
      : null;
    const dispatch = store.transaction(
      Effect.gen(function* () {
        const authority = yield* policy.resolve(actor, threadId);
        const grant = createGrant(authority, input);
        if (!grant) return yield* failure("denied", "grant");
        const byPerson = actor.kind === "client";
        if (!byPerson && isUnasked(grant)) {
          // A person picked where this thread's sandboxes are made, and maybe what they cost.
          const picked = yield* pickedProvider(store, threadId);
          if (picked && adapterId !== picked) return yield* failure("denied", "grant");
        }
        const link = linkOfIssuer(grant);
        const receipt = {
          ...(yield* newReceipt(authority.namespace, "create", input)),
          ...(link !== null && { link }),
        };
        const old = yield* replay(store, receipt);
        if (old?.target) return { existing: yield* getTarget(store, old.target) } as const;
        yield* openThread(store, threadId);
        if (byPerson && !forCommand) yield* pickProvider(store, threadId, adapterId);
        const adapter = yield* getAdapter(store, adapterId, "create");
        if (docker) {
          const { binding } = (yield* readBinding(store, threadId)).status;
          // It couldn't go in there, and would have paid for it. T3 itself moves threads.
          if (!byItself && binding && !(yield* isGone(store, binding)))
            return yield* failure("unsupported_surface", "generation");
          if (enrolled && Result.isFailure(enrolled)) return yield* enrolled.failure;
          if (!enrolled?.success.docker) return yield* failure("unsupported_surface", "docker");
        }
        const dockerAsked = docker && (!byItself || (yield* askedForDocker(store, threadId)));
        const request: CreateRequest = {
          ...input,
          ...(yield* keptStarts(ports, threadId, adapterId)),
          ...(adapter.provider === COMPUTE_MACHINE &&
            (asAsked || !byItself || (yield* wantedFor(ports, threadId)).least) && {
              whole: true as const,
            }),
        };
        const asked = { ...receipt, ...(dockerAsked && { dockerAsked: true as const }) };
        return yield* reserveCreate(asked, authority, request);
      }),
    );
    // Once sent it runs to its end, whoever stops waiting for it.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const sent = yield* dispatch;
        if ("existing" in sent) return sent.existing;
        const { route, provision } = sent;
        const owner = { actor, threadId };
        const fiber = yield* provide(owner, route, provision, input.maxStartMicros).pipe(
          Effect.forkDetach,
        );
        return yield* restore(Fiber.join(fiber));
      }),
    );
  }, publicResult);

  /**
   * Ends a create whose answer was lost: with its sandbox, or with null when it made none. Fails
   * while the provider can't tell.
   */
  const recoverCreate = Effect.fn("ComputeController.recoverCreate")(function* (
    id: ComputeOperationId,
  ) {
    const { value: receipt } = yield* required(yield* store.operations.get(id), "idempotency");
    const { threadId, link, adapterId, product, docker, quote, namespace, state, target } = receipt;
    if (target) return yield* getTarget(store, target);
    if (state === "failed") return null;
    if (state !== "unknown" || !(threadId || link) || !adapterId || !product || !quote)
      return yield* failure("outcome_unknown", "provider");
    // One that is being emptied still says what it made.
    const adapter = yield* getAdapter(store, adapterId, "inventory");
    const provision: ComputeProvision = {
      operationId: id,
      adapterId,
      product,
      resources: quote.resources,
      ...(docker && { docker }),
      ttlSeconds: quote.ttlSeconds,
      maxCostMicros: quote.reservedMicros,
      validUntilMs: quote.validUntilMs,
      policyRevision: quote.policyRevision,
    };
    // Its create was allowed. This only asks what became of it.
    const asked = route(
      adapter,
      { namespace, runtimeMode: "full-access", interactionMode: "default" },
      id,
    );
    const found = yield* lookUp(asked, provision).pipe(
      Effect.catch((error) => createFailed(provision, error)),
      Effect.catchIf(
        (error) => isFailure(error) && error.code === "not_found",
        () => Effect.succeed(null),
      ),
    );
    const owner = threadId && { threadId, actor: { kind: "thread", threadId } as const };
    return found && (yield* recordCreated(owner, adapter, provision, found));
  }, publicResult);

  const stopAs = Effect.fnUntraced(function* (
    input: ComputeStopInput,
    allowed: Effect.Effect<Parameters<typeof route>[1], ComputeFailure>,
    by: ComputeActor["kind"],
  ) {
    const { threadId, target, withoutSaving = [] } = input;
    yield* allowed;
    const before = yield* store.jobs.forTarget(target.targetId);
    // First, so that what one left that has just ended is saved too.
    const { over, silent } = yield* notRunning(before);
    // One that was sent there may still run where nobody can ask, and none of it is saved.
    const cut = before.flatMap(({ value: job }) =>
      job.sourceSnapshotDigest && silent.has(job.jobId) ? [job.threadId] : [],
    );
    const lost = [...new Set([...(yield* keepAll(target)), ...cut])];
    const state = yield* store.transaction(
      Effect.gen(function* () {
        const authority = yield* allowed;
        const receipt = yield* newReceipt(authority.namespace, "stop", input);
        if (yield* replay(store, receipt)) return null;
        const { value, version } = yield* required(
          yield* store.targets.get(target.targetId),
          "provider",
        );
        if (
          value.generation !== target.generation ||
          (value.status !== "running" && value.status !== "starting")
        )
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
        const jobs = [...before, ...(yield* store.jobs.forTarget(target.targetId))];
        const running = jobs.flatMap(({ value: job }) =>
          over.has(job.jobId) ? [] : [job],
        );
        if (
          (yield* store.holds.forTarget(target.targetId)).some(
            ({ value: hold }) => hold.threadId !== threadId,
          ) ||
          // After a person's stop they get another one.
          (by !== "client" && isExpecting(arrivals, target, threadId)) ||
          [...bound, ...running.map((job) => job.threadId)].some((id) => id !== threadId)
        )
          return yield* failure("busy", "lease");
        if (bound.length) return yield* failure("busy", by === "thread" ? "workspace" : "lease");
        if (running[0])
          return yield* new ComputeFailure({
            code: "busy",
            reason: "job",
            operationId: ComputeOperationId.make(running[0].jobId),
          });
        // Only a person gives up files that can't be saved, and by the names of their threads.
        if (by !== "client" && lost.length > 0) {
          if (by === "thread" && !lost.includes(threadId)) return yield* failure("busy", "lease");
          const now = yield* Clock.currentTimeMillis;
          return yield* cut.length > 0 || connectionOf(value, target, now) !== "ready"
            ? failure("unavailable", "channel")
            : failure("busy", "unsaved");
        }
        if (!lost.every((id) => withoutSaving.includes(id)))
          return yield* new ComputeFailure({
            code: "approval_required",
            reason: "unsaved",
            unsaved: lost.map((id) => ({ threadId: id })),
          });
        const stopping = { ...value, status: "stopping" as const, channelReady: false };
        yield* written(yield* store.targets.replace(stopping, version));
        yield* written(yield* store.operations.insert({ ...receipt, state: "dispatched", target }));
        return route(adapter, authority, receipt.operationId);
      }),
    );
    if (state) yield* stopTarget(ports, state, target);
  }, publicResult);

  const stop = Effect.fn("ComputeService.stop")(function* (
    actor: ComputeActor,
    input: ComputeStopInput,
  ) {
    const allowed = Effect.gen(function* () {
      const authority = yield* policy.resolve(actor, input.threadId);
      if (!sandboxScope(authority, input.target, "stop")) return yield* failure("denied", "grant");
      return authority;
    });
    return yield* stopAs(input, allowed, actor.kind);
  });

  /** T3 ends one it made for the thread by itself, whatever the thread may still do. */
  const discard = Effect.fn("ComputeController.discard")(function* (
    threadId: ThreadId,
    target: ComputeTargetRef,
  ) {
    const rights = {
      namespace: fingerprint(["thread", threadId]),
      runtimeMode: "full-access",
      interactionMode: "default",
    } as const;
    yield* stopAs(
      { threadId, target, clientRequestId: operationId() },
      Effect.succeed(rights),
      "t3",
    );
  });

  return {
    list,
    place: allocate,
    lease: allocate,
    release,
    create,
    reserveCreate,
    provide,
    recoverCreate,
    stop,
    discard,
  };
}
