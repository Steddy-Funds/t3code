// Lends this machine's own providers to linked machines. Theirs are the threads and their files, ours
// the accounts, the limits and every sandbox. Through its link a machine sees one provider, and of the
// sandboxes only those made for it.
import {
  COMPUTE_MACHINE,
  ComputeProviderInstanceId,
  type ComputeAdapter,
  type ComputeAllowLinkInput,
  type ComputeDigest,
  ComputeFailure,
  type ComputeLentProviders,
  type ComputeMovedSpending,
  type ComputeOperationId,
  type ComputeProvision,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeTargetRef,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";

import { currentBudget } from "./Accounting.ts";
import { administrator } from "./Administration.ts";
import { allowance, linkState, readChoices } from "./Allowance.ts";
import { stopTarget, type capacity } from "./Capacity.ts";
import type { ComputeActor, ComputeLender, ComputeTransport } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  failure,
  fingerprint,
  isLent,
  lentAdapterId,
  newReceipt,
  publicResult,
  ref,
  refused,
  replay,
  required,
  sameTarget,
  written,
} from "./Core.ts";
import { lengthening } from "./Extension.ts";
import { SHARED_SIZES } from "./Limits.ts";
import { recent, stateOf } from "./Providers.ts";
import { getAdapter, refresh, route, takesNew, type ControllerPorts } from "./Routing.ts";

/** After that a machine counts as gone. Sandboxes with work that it hasn't saved run to their end. */
const silentAfter = 60 * 60_000;
const LEAST_SECONDS = 60;
const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
const running = ["starting", "running", "unknown"];

/** Who asks, and whose requests and sandboxes are theirs. */
interface Borrower {
  readonly link: string;
  readonly namespace: ComputeDigest;
}

/** The machine reads these again as the reason. */
const refusalOf = ({ reason, quota }: ComputeStartProblem) => {
  if (quota) return new ComputeFailure({ code: "budget_exceeded", reason: "quota", quota });
  switch (reason) {
    case "spending_cap":
      return failure("budget_exceeded", "cap");
    case "limits_ended":
      return failure("budget_exceeded", "expired");
    case "time_limit":
      return failure("budget_exceeded", "ttl");
    case "not_allowed":
      return failure("denied", "grant");
    default:
      return failure("budget_exceeded");
  }
};

export function hub(
  ports: ControllerPorts,
  {
    reserveCreate,
    provide,
    recoverCreate,
  }: Pick<ReturnType<typeof capacity>, "reserveCreate" | "provide" | "recoverCreate">,
) {
  const { store, providers, drivers, environmentId } = ports;
  const lengthen = lengthening(ports);
  const adapterId = lentAdapterId(environmentId);
  /** When each machine last asked for anything. */
  const heard = new Map<string, number>();
  /** Those without unsaved work, as the machine said last. */
  const saved = new Map<string, ComputeTargetRef>();
  /** Those entered since the machine's last list. Its next one may have been made before that. */
  const entered = new Set<string>();
  const creating = new Map<ComputeOperationId, Fiber.Fiber<ComputeSandboxTarget, ComputeFailure>>();
  const extending = new Map<string, Fiber.Fiber<number, ComputeFailure>>();

  const isSaved = (target: ComputeTargetRef) => {
    const known = saved.get(target.targetId);
    return known !== undefined && sameTarget(known, target);
  };
  const isAllowed = Effect.fnUntraced(function* (link: string) {
    return (yield* currentBudget(store))?.value.links?.includes(link) ?? false;
  });
  const enter = (target: ComputeTargetRef) => {
    saved.delete(target.targetId);
    entered.add(target.targetId);
  };

  /** The request a sandbox was made by. One made over a link before those counted here has none. */
  const creatorOf = Effect.fnUntraced(function* ({ targetId }: Pick<ComputeTargetRef, "targetId">) {
    const receipts = yield* store.operations.ofTarget(targetId);
    return receipts.find(({ value }) => value.verb === "create" && !value.peerSession)?.value;
  });

  /** A sandbox made for a machine, and its row. Nobody hears of another one's. */
  const owned = Effect.fn("ComputeHub.owned")(function* (
    { namespace }: Borrower,
    target: ComputeTargetRef,
  ) {
    const row = yield* store.targets.get(target.targetId);
    if (!row || (yield* creatorOf(target))?.namespace !== namespace)
      return yield* failure("not_found", "provider");
    if (!sameTarget(row.value, target)) return yield* failure("stale_binding", "generation");
    return row;
  });

  const lentTarget = Effect.fnUntraced(function* (target: ComputeSandboxTarget, allowed: boolean) {
    const adapter = (yield* store.adapters.get(target.adapterId))?.value;
    const lent: ComputeSandboxTarget = {
      ...target,
      adapterId,
      provider: COMPUTE_MACHINE,
      product: COMPUTE_MACHINE,
      via: { provider: target.provider, name: adapter?.name ?? target.provider },
      ...((!allowed || adapter?.draining) && { leaving: true as const }),
    };
    return lent;
  });

  /** Every sandbox that may still run of a linked machine, or of a thread that came from one. */
  const booked = Effect.fn("ComputeHub.booked")(function* () {
    const found: (Borrower & {
      readonly target: ComputeSandboxTarget;
      readonly lent: boolean;
    })[] = [];
    for (const { value } of yield* store.operations.provisions(yield* Clock.currentTimeMillis)) {
      const { link, namespace } = value;
      const target = value.target && (yield* store.targets.get(value.target.targetId))?.value;
      if (link !== undefined && target && target.status !== "deleted")
        found.push({ link, namespace, target, lent: isLent(value) });
    }
    return found;
  });
  const made = () => Effect.map(booked(), (all) => all.filter((one) => one.lent));

  const hasDocker = ({ adapterId: id }: Pick<ComputeAdapter, "adapterId">) =>
    drivers.enrolled(environmentId, id).pipe(
      Effect.map((adapter) => adapter.docker === true),
      Effect.orElseSucceed(() => false),
    );

  /** Whether one of those it lends now can make sandboxes with Docker. */
  const lendsDocker = Effect.gen(function* () {
    const lends = (yield* currentBudget(store))?.value.policy.createWithoutAsking;
    const own = (yield* store.adapters.all()).filter(
      ({ value }) =>
        value.environmentId === environmentId &&
        takesNew(value) &&
        lends?.includes(value.adapterId),
    );
    return (yield* Effect.forEach(own, ({ value }) => hasDocker(value))).includes(true);
  });

  /** The requests for one create, each to the next provider. Only the last can have made something. */
  const attempts = Effect.fn("ComputeHub.attempts")(function* (
    { namespace }: Borrower,
    id: ComputeOperationId,
  ) {
    const found: ComputeReceipt[] = [];
    while (true) {
      const receipt = (yield* store.operations.byRequest({
        namespace,
        threadId: null,
        verb: "create",
        clientRequestId: `${id}:${found.length}`,
      }))?.value;
      if (!receipt) return found;
      found.push(receipt);
    }
  });

  const make = Effect.fn("ComputeHub.make")(function* (
    from: Borrower,
    id: ComputeOperationId,
    { resources, docker, ttlSeconds, validUntilMs, keepStarts, whole }: ComputeProvision,
    only?: Pick<ComputeProvision, "adapterId" | "product">,
  ) {
    const { link, namespace } = from;
    // Unless someone chose the size, it can be smaller here as it can there.
    const smaller = SHARED_SIZES.filter((one) => one.cpuMillicores < resources.cpuMillicores);
    const wanted = whole
      ? { sizes: [resources], least: resources }
      : { sizes: [resources, ...smaller], least: null };
    const found = yield* readChoices(
      ports,
      wanted,
      only && [{ kind: "create", adapterId: only.adapterId, products: [only.product] }],
    );
    const lends = found?.budget.policy.createWithoutAsking;
    // Another machine's sandboxes are not ours to lend.
    const own = (found?.choices ?? []).filter(
      ({ adapter }) =>
        adapter.environmentId === environmentId && lends?.includes(adapter.adapterId),
    );
    let first: ComputeFailure | null = null;
    let count = 0;
    for (const choice of own) {
      const { adapter } = choice;
      if (docker && !(yield* hasDocker(adapter))) {
        first ??= failure("unsupported_surface", "docker");
        continue;
      }
      const budget = (yield* required(yield* currentBudget(store), "policy")).value;
      const allowed = yield* allowance(store, wanted, budget, choice);
      if ("problem" in allowed) {
        first ??= refusalOf(allowed.problem);
        continue;
      }
      const left = Math.floor((validUntilMs - (yield* Clock.currentTimeMillis)) / 1000);
      const seconds = Math.min(allowed.plan.ttlSeconds, ttlSeconds, left);
      if (seconds < LEAST_SECONDS) return yield* failure("budget_exceeded", "expired");
      const request = {
        ...allowed.plan,
        adapterId: adapter.adapterId,
        product: allowed.rate.product,
        ttlSeconds: seconds,
        ...(docker && { docker }),
        ...(keepStarts && { keepStarts }),
      };
      const receipt: ComputeReceipt = {
        ...(yield* newReceipt(namespace, "create", {
          ...request,
          clientRequestId: `${id}:${count}`,
        })),
        link,
      };
      const tried = yield* store
        .transaction(
          Effect.gen(function* () {
            if (!(yield* isAllowed(link))) return yield* failure("denied", "grant");
            // It was asked for before, or given up while it was on its way.
            if ((yield* attempts(from, id)).length !== count)
              return yield* failure("outcome_unknown", "idempotency");
            return yield* reserveCreate(receipt, { ...modes, namespace }, request);
          }),
        )
        .pipe(
          publicResult,
          Effect.flatMap((sent) => {
            count++;
            return provide(null, sent.route, sent.provision);
          }),
          Effect.map((target) => ({ target })),
          publicResult,
          Effect.catchIf(refused, (error) => Effect.succeed({ error })),
        );
      if ("target" in tried) {
        // Empty until it is first used, so it isn't kept if the answer never arrives.
        saved.set(tried.target.targetId, ref(tried.target));
        return tried.target;
      }
      first ??= tried.error;
    }
    return yield* first ?? failure("no_capacity", "provider");
  }, publicResult);

  const create = Effect.fn("ComputeHub.create")(function* (
    from: Borrower,
    id: ComputeOperationId,
    request: ComputeProvision,
    only?: Pick<ComputeProvision, "adapterId" | "product">,
  ) {
    if (!(yield* isAllowed(from.link))) return yield* failure("denied", "grant");
    // Once asked for it runs to its end, since the machine asks again after a lost answer.
    const fiber = yield* make(from, id, request, only).pipe(
      Effect.ensuring(Effect.sync(() => creating.delete(id))),
      Effect.forkDetach,
    );
    creating.set(id, fiber);
    return yield* Fiber.join(fiber);
  });

  /** `unknown` looks for one that this machine has no request of. */
  const recover = Effect.fn("ComputeHub.recover")(function* (
    { link, ...from }: Borrower,
    id: ComputeOperationId,
    unknown: Effect.Effect<ComputeSandboxTarget, ComputeFailure>,
  ) {
    const under = creating.get(id);
    if (under) return yield* Fiber.join(under);
    const last = (yield* attempts({ link, ...from }, id)).at(-1);
    if (!last)
      return yield* unknown.pipe(
        Effect.tapError(
          Effect.fnUntraced(function* (error) {
            if (error.code !== "not_found") return;
            // The request itself may still be on its way, and nobody would wait for its sandbox.
            const receipt = yield* newReceipt(from.namespace, "create", {
              clientRequestId: `${id}:0`,
            });
            yield* written(
              yield* store.operations.insert({ ...receipt, link, state: "failed", failure: error }),
            );
          }),
        ),
      );
    const target = yield* recoverCreate(last.operationId);
    return target ?? (yield* failure("not_found", "provider"));
  });

  const stop = Effect.fn("ComputeHub.stop")(function* (
    from: Borrower,
    target: ComputeTargetRef,
    clientRequestId: string,
  ) {
    const receipt = yield* newReceipt(from.namespace, "stop", { clientRequestId });
    const sent = yield* store.transaction(
      Effect.gen(function* () {
        const { value, version } = yield* owned(from, target);
        if (!running.includes(value.status)) return null;
        const adapter = yield* getAdapter(store, value.adapterId, "stop");
        const stopping = { ...value, status: "stopping" as const, channelReady: false };
        yield* written(yield* store.targets.replace(stopping, version));
        const old = yield* store.operations.byRequest(receipt);
        const operationId = old?.value.operationId ?? receipt.operationId;
        const next = { ...receipt, operationId, state: "dispatched" as const, target: ref(target) };
        yield* written(
          old
            ? yield* store.operations.replace(next, old.version)
            : yield* store.operations.insert(next),
        );
        return route(adapter, { ...modes, namespace: receipt.namespace }, operationId);
      }),
    );
    if (sent) yield* stopTarget(ports, sent, ref(target));
  }, publicResult);

  /** We pay for the time and decide how much there is. The machine only says that it is in use. */
  const extend = Effect.fn("ComputeHub.extend")(function* (
    from: Borrower,
    target: ComputeTargetRef,
    validUntilMs: number,
  ) {
    const key = fingerprint(ref(target));
    const { value } = yield* owned(from, target);
    if (!running.includes(value.status)) return yield* failure("not_found", "provider");
    const receipt = yield* creatorOf(target);
    if (!receipt) return yield* failure("not_found", "provider");
    const under = extending.get(key);
    if (under) return yield* Fiber.join(under);
    // Once paid for it is asked for to the end, whether or not the machine still waits.
    const fiber = yield* lengthen(value, receipt, validUntilMs).pipe(
      Effect.flatMap((given) =>
        given && "endsAtMs" in given
          ? Effect.succeed(given.endsAtMs)
          : Effect.fail(given ? refusalOf(given.problem) : failure("denied", "policy")),
      ),
      Effect.ensuring(Effect.sync(() => extending.delete(key))),
      Effect.forkDetach,
    );
    extending.set(key, fiber);
    return yield* Fiber.join(fiber);
  }, publicResult);

  const hear = (link: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => void heard.set(link, now));

  const transport = (link: string): ComputeTransport => {
    const from: Borrower = { link, namespace: fingerprint(["lent", link]) };
    const heardNow = hear(link);
    const enrolled: ComputeAdapter = {
      adapterId,
      environmentId,
      linkId: null,
      provider: COMPUTE_MACHINE,
      instanceId: ComputeProviderInstanceId.make(COMPUTE_MACHINE),
      revision: 1,
      name: COMPUTE_MACHINE,
      enabled: true,
      capabilities: providers.capabilities,
    };
    return {
      enrolled: Effect.fn("ComputeHub.enrolled")(function* (_, id) {
        if (id !== adapterId) return yield* failure("not_found", "provider");
        yield* heardNow;
        return { ...enrolled, ...((yield* lendsDocker) && { docker: true as const }) };
      }, publicResult),
      inventory: Effect.fn("ComputeHub.inventory")(function* (asked, nowSaved) {
        yield* heardNow;
        const mine = Effect.map(made(), (all) =>
          all.filter((one) => one.namespace === from.namespace),
        );
        const before = yield* mine;
        if (nowSaved)
          for (const { target } of before) {
            const wasEntered = entered.delete(target.targetId);
            if (!wasEntered && nowSaved.some((one) => sameTarget(one, target)))
              saved.set(target.targetId, ref(target));
            else saved.delete(target.targetId);
          }
        const perAdapter = new Map(before.map(({ target }) => [target.adapterId, target]));
        yield* Effect.forEach(perAdapter.values(), (target) => refresh(ports, asked, target), {
          concurrency: 4,
          discard: true,
        });
        const allowed = yield* isAllowed(link);
        return yield* Effect.forEach(yield* mine, ({ target }) => lentTarget(target, allowed));
      }, publicResult),
      create: Effect.fn("ComputeHub.lend")(function* (asked, request) {
        return yield* lentTarget(yield* create(from, asked.operationId, request), true);
      }, publicResult),
      recover: Effect.fn("ComputeHub.findLent")(function* ({ operationId: id }) {
        const none = Effect.fail(failure("not_found", "provider"));
        return yield* lentTarget(yield* recover(from, id, none), yield* isAllowed(link));
      }, publicResult),
      stop: (asked, target) => stop(from, target, asked.operationId),
      extend: (_, target, validUntilMs) => extend(from, target, validUntilMs),
      channel: Effect.fn("ComputeHub.channel")(function* (asked, target) {
        yield* heardNow;
        const { value } = yield* owned(from, target);
        enter(target);
        const adapter = yield* getAdapter(store, value.adapterId, "channel");
        return yield* drivers.channel({ ...asked, adapter }, target);
      }, publicResult),
    };
  };

  /**
   * One of this machine's providers by its own id, as machines of an earlier version still use it.
   * What it makes counts here too, and only for a machine that may create here. What runs since
   * before that goes on to its end.
   */
  const older = (link: string): ComputeTransport => {
    const from: Borrower = { link, namespace: fingerprint(["lent by its own id", link]) };
    /** Whether it was made for this machine. Another one's isn't found, nor one of our threads'. */
    const isMine = Effect.fnUntraced(function* (target: ComputeTargetRef) {
      const creator = yield* creatorOf(target);
      if (creator && creator.namespace !== from.namespace)
        return yield* failure("not_found", "provider");
      return creator !== undefined;
    });
    return {
      enrolled: drivers.enrolled,
      inventory: Effect.fn("ComputeHub.olderInventory")(function* (asked) {
        yield* hear(link);
        const allowed = yield* isAllowed(link);
        const seen: ComputeSandboxTarget[] = [];
        for (const target of yield* drivers.inventory(asked)) {
          const creator = yield* creatorOf(target);
          if (!creator) seen.push(target);
          else if (creator.namespace === from.namespace)
            seen.push(allowed ? target : { ...target, leaving: true });
        }
        return seen;
      }, publicResult),
      create: Effect.fn("ComputeHub.olderCreate")(function* (asked, request) {
        yield* hear(link);
        const { adapterId } = asked.adapter;
        return yield* create(from, asked.operationId, request, {
          adapterId,
          product: request.product,
        });
      }, publicResult),
      recover: Effect.fn("ComputeHub.olderRecover")(function* (asked, request) {
        return yield* recover(from, asked.operationId, drivers.recover(asked, request));
      }, publicResult),
      stop: Effect.fn("ComputeHub.olderStop")(function* (asked, target) {
        yield* (yield* isMine(target))
          ? stop(from, target, asked.operationId)
          : drivers.stop(asked, target);
      }, publicResult),
      extend: (_, target, validUntilMs) => extend(from, target, validUntilMs),
      channel: Effect.fn("ComputeHub.olderChannel")(function* (asked, target) {
        yield* hear(link);
        if (yield* isMine(target)) enter(target);
        return yield* drivers.channel(asked, target);
      }, publicResult),
    };
  };

  /** Counts what a machine that switches to this one has spent itself, each amount once. */
  const count = Effect.fn("ComputeHub.count")(function* (
    link: string,
    moved: ComputeMovedSpending,
  ) {
    if (!(yield* isAllowed(link))) return yield* failure("denied", "grant");
    const { value, version } = yield* required(yield* currentBudget(store), "policy");
    if (value.policy.endsAtMs <= (yield* Clock.currentTimeMillis))
      return yield* failure("budget_exceeded", "expired");
    const known = new Map((value.moved ?? []).map(({ id, micros }) => [id, micros]));
    let committedMicros = value.committedMicros;
    for (const { id, micros } of moved) {
      const before = known.get(id) ?? 0;
      committedMicros += Math.max(0, micros - before);
      known.set(id, Math.max(before, micros));
    }
    if (committedMicros === value.committedMicros) return;
    if (value.reservedMicros + committedMicros > value.policy.capMicros)
      return yield* failure("budget_exceeded", "cap");
    yield* written(
      yield* store.budget.replace(
        { ...value, committedMicros, moved: [...known].map(([id, micros]) => ({ id, micros })) },
        version,
      ),
    );
  });

  const lent: ComputeLender["lent"] = Effect.fn("ComputeHub.lent")(function* (link, moved) {
    yield* hear(link);
    if (moved?.length) yield* store.transaction(count(link, moved));
    const budget = (yield* currentBudget(store))?.value;
    const allowed = yield* isAllowed(link);
    const own = (yield* store.adapters.all())
      .map((row) => row.value)
      .filter((adapter) => adapter.environmentId === environmentId && !adapter.removed);
    const answer: ComputeLentProviders = {
      link,
      allowed,
      providers: yield* Effect.forEach(
        allowed ? own : [],
        Effect.fnUntraced(function* (adapter) {
          const { adapterId: id, provider, name } = adapter;
          const prices = (budget?.policy.rates ?? [])
            .filter((rate) => rate.adapterId === id)
            .map((rate) => rate.hourlyMicros);
          const lends = budget?.policy.createWithoutAsking?.includes(id) ?? false;
          return {
            provider,
            name,
            enabled: takesNew(adapter) && lends && prices.length > 0,
            state: yield* providers.check(id, recent).pipe(
              Effect.map(({ startsAgainAtMs }) =>
                startsAgainAtMs === undefined ? ("ready" as const) : ("no_starts" as const),
              ),
              Effect.catch((error) => Effect.succeed(stateOf(error, adapter))),
            ),
            hourlyMicros: prices.length ? Math.min(...prices) : 0,
            room: yield* providers.room(id),
            idle: provider === "sbx" && (yield* ports.isIdle(environmentId)),
          };
        }),
        { concurrency: 4 },
      ),
    };
    return answer;
  }, publicResult);

  /** The linked machines, and whether they may create here. */
  const links = Effect.fn("ComputeHub.links")(function* () {
    const allowed = (yield* currentBudget(store))?.value.links ?? [];
    const all = yield* booked();
    const lends = (yield* store.adapters.all()).some(
      ({ value }) => value.environmentId === environmentId && !value.removed,
    );
    const open = lends ? yield* ports.openLinks : [];
    const found = [];
    for (const link of new Set([...allowed, ...open, ...all.map((one) => one.link)])) {
      const name = yield* ports.linkName(link);
      const mine = all.filter((one) => one.link === link && running.includes(one.target.status));
      if (name !== null)
        found.push({ link, name, allowed: allowed.includes(link), running: mine.length });
    }
    return found;
  });

  const stateOfLink = (link: string) => publicResult(linkState(ports, link));

  const allowLink = Effect.fn("ComputeHub.allowLink")(function* (
    actor: ComputeActor,
    input: ComputeAllowLinkInput,
  ) {
    const { link, allowed } = input;
    const namespace = yield* administrator(ports, actor);
    const receipt = yield* newReceipt(namespace, "allowLink", input);
    const known = (yield* links()).map((one) => one.link);
    yield* store.transaction(
      Effect.gen(function* () {
        if (yield* replay(store, receipt)) return;
        if (!known.includes(link)) return yield* failure("not_found", "link");
        const { value, version } = yield* required(yield* currentBudget(store), "policy");
        // Those whose link has ended go too.
        const others = (value.links ?? []).filter((one) => one !== link && known.includes(one));
        yield* written(
          yield* store.budget.replace(
            { ...value, links: allowed ? [...others, link] : others },
            version,
          ),
        );
        yield* written(yield* store.operations.insert({ ...receipt, state: "succeeded" }));
      }),
    );
  }, publicResult);

  const borrowerOf = Effect.fn("ComputeHub.borrowerOf")(function* (target: ComputeTargetRef) {
    const creator = yield* creatorOf(target);
    if (creator)
      return creator.link !== undefined && isLent(creator)
        ? yield* ports.linkName(creator.link)
        : null;
    const row = yield* store.targets.get(target.targetId);
    if (!row) return null;
    const lent = yield* store.operations.lent(row.value.adapterId, yield* Clock.currentTimeMillis);
    const made = lent.find(({ value }) => value.createdTarget?.targetId === target.targetId);
    return made?.value.lentTo?.machine ?? null;
  });
  /** The machine that may have unsaved work in a sandbox made for it. Only that one can save it. */
  const waitsFor = (target: ComputeTargetRef) =>
    isSaved(target) ? Effect.succeed(null) : borrowerOf(target);

  /** Ends what nobody comes back for: at once when the link has ended, or after an hour of silence. */
  const stopLeft = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { target, ...from } of yield* made()) {
      const { link } = from;
      if (!running.includes(target.status)) continue;
      // After a start of this server the hour begins anew.
      if (!heard.has(link)) heard.set(link, now);
      const ended = (yield* ports.linkName(link)) === null;
      const silent = now - (heard.get(link) ?? now) >= silentAfter && isSaved(target);
      if (!ended && !silent) continue;
      yield* stop(from, target, `${ended ? "ended" : "silent"}:${fingerprint(ref(target))}`).pipe(
        Effect.catch(({ code }) =>
          Effect.logWarning("Sandbox of a linked machine not stopped", {
            targetId: target.targetId,
            code,
          }),
        ),
      );
    }
  }).pipe(
    publicResult,
    Effect.catch(({ code }) =>
      Effect.logWarning("Sandboxes of linked machines not checked", { code }),
    ),
    Effect.repeat(Schedule.spaced("30 seconds")),
  );

  const lender: ComputeLender = { transport, older, lent };
  return { lender, links, linkState: stateOfLink, allowLink, borrowerOf, waitsFor, stopLeft };
}
