// Lends this machine's own providers to linked machines. Theirs are the threads and their files, ours
// the accounts, the limits and every sandbox. Through its link a machine sees one provider, and of the
// sandboxes only those made for it.
import {
  COMPUTE_MACHINE,
  ComputeProviderInstanceId,
  type ComputeAdapter,
  type ComputeAllowLinkInput,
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
import { allowance, isLinkAllowed, readChoices } from "./Allowance.ts";
import { stopTarget, type capacity } from "./Capacity.ts";
import type { ComputeActor, ComputeLender, ComputeTransport } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  failure,
  fingerprint,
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
import { recent, stateOf } from "./Providers.ts";
import { getAdapter, refresh, route, takesNew, type ControllerPorts } from "./Routing.ts";

/** After that a machine counts as gone. Sandboxes with work that it hasn't saved run to their end. */
const silentAfter = 60 * 60_000;
const LEAST_SECONDS = 60;
const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
const running = ["starting", "running", "unknown"];

/** Whether a linked machine asked for it. A thread that came over a link has its files here. */
const isLent = ({ link, threadId }: ComputeReceipt) => link !== undefined && threadId === null;

const refusalOf = ({ reason, quota }: ComputeStartProblem) =>
  quota
    ? new ComputeFailure({ code: "budget_exceeded", reason: "quota", quota })
    : failure("budget_exceeded", reason === "spending_cap" ? "cap" : "ttl");

export function hub(
  ports: ControllerPorts,
  {
    reserveCreate,
    provide,
    recoverCreate,
  }: Pick<ReturnType<typeof capacity>, "reserveCreate" | "provide" | "recoverCreate">,
) {
  const { store, providers, drivers, environmentId } = ports;
  const adapterId = lentAdapterId(environmentId);
  /** When each machine last asked for anything. */
  const heard = new Map<string, number>();
  /** Whose threads here were refused a sandbox. */
  const refusedLinks = new Set<string>();
  /** Those without unsaved work, as the machine said last. */
  const saved = new Map<string, ComputeTargetRef>();
  const creating = new Map<ComputeOperationId, Fiber.Fiber<ComputeSandboxTarget, ComputeFailure>>();

  const isSaved = (target: ComputeTargetRef) => {
    const known = saved.get(target.targetId);
    return known !== undefined && sameTarget(known, target);
  };
  const isAllowed = Effect.fnUntraced(function* (link: string) {
    return (yield* currentBudget(store))?.value.links?.includes(link) ?? false;
  });
  const namespaceOf = (link: string) => fingerprint(["lent", link]);

  /** A sandbox made for a link, and its row. Nobody hears of another machine's. */
  const owned = Effect.fn("ComputeHub.owned")(function* (link: string, target: ComputeTargetRef) {
    const receipts = yield* store.operations.ofTarget(target.targetId);
    const row = yield* store.targets.get(target.targetId);
    if (
      !row ||
      !receipts.some(
        ({ value }) => value.verb === "create" && value.link === link && isLent(value),
      )
    )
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
    const found: {
      readonly link: string;
      readonly target: ComputeSandboxTarget;
      readonly lent: boolean;
    }[] = [];
    for (const { value } of yield* store.operations.provisions(yield* Clock.currentTimeMillis)) {
      const { link } = value;
      const target = value.target && (yield* store.targets.get(value.target.targetId))?.value;
      if (link !== undefined && target && target.status !== "deleted")
        found.push({ link, target, lent: isLent(value) });
    }
    return found;
  });
  const made = () => Effect.map(booked(), (all) => all.filter((one) => one.lent));

  /** The requests for one create, each to the next provider. Only the last can have made something. */
  const attempts = Effect.fn("ComputeHub.attempts")(function* (
    link: string,
    id: ComputeOperationId,
  ) {
    const found: ComputeReceipt[] = [];
    while (true) {
      const receipt = (yield* store.operations.byRequest({
        namespace: namespaceOf(link),
        threadId: null,
        verb: "create",
        clientRequestId: `${id}:${found.length}`,
      }))?.value;
      if (!receipt) return found;
      found.push(receipt);
    }
  });

  const make = Effect.fn("ComputeHub.make")(function* (
    link: string,
    id: ComputeOperationId,
    { resources, ttlSeconds, validUntilMs }: ComputeProvision,
  ) {
    const found = yield* readChoices(ports);
    // Another machine's sandboxes are not ours to lend.
    const own = (found?.choices ?? []).filter(
      ({ adapter }) => adapter.environmentId === environmentId,
    );
    let first: ComputeFailure | null = null;
    let count = 0;
    for (const { adapter, rate } of own) {
      const budget = (yield* required(yield* currentBudget(store), "policy")).value;
      const allowed = yield* allowance(store, resources, budget, adapter, rate);
      if ("problem" in allowed) {
        first ??= refusalOf(allowed.problem);
        continue;
      }
      const left = Math.floor((validUntilMs - (yield* Clock.currentTimeMillis)) / 1000);
      const seconds = Math.min(allowed.plan.ttlSeconds, ttlSeconds, left);
      if (seconds < LEAST_SECONDS) return yield* failure("budget_exceeded", "expired");
      const request = { ...allowed.plan, ...rate, ttlSeconds: seconds };
      const receipt: ComputeReceipt = {
        ...(yield* newReceipt(namespaceOf(link), "create", {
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
            if ((yield* attempts(link, id)).length !== count)
              return yield* failure("outcome_unknown", "idempotency");
            return yield* reserveCreate(
              receipt,
              { ...modes, namespace: receipt.namespace },
              request,
            );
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

  const create: (link: string) => ComputeTransport["create"] = (link) =>
    Effect.fn("ComputeHub.create")(function* (asked, request) {
      if (!(yield* isAllowed(link))) return yield* failure("denied", "grant");
      const id = asked.operationId;
      // Once asked for it runs to its end, since the machine asks again after a lost answer.
      const fiber = yield* make(link, id, request).pipe(
        Effect.ensuring(Effect.sync(() => creating.delete(id))),
        Effect.forkDetach,
      );
      creating.set(id, fiber);
      return yield* lentTarget(yield* Fiber.join(fiber), true);
    }, publicResult);

  const recover: (link: string) => ComputeTransport["recover"] = (link) =>
    Effect.fn("ComputeHub.recover")(function* ({ operationId: id }, _request) {
      const under = creating.get(id);
      if (under) return yield* lentTarget(yield* Fiber.join(under), yield* isAllowed(link));
      const last = (yield* attempts(link, id)).at(-1);
      if (!last) {
        // The request itself may still be on its way, and nobody would wait for its sandbox.
        const receipt = yield* newReceipt(namespaceOf(link), "create", {
          clientRequestId: `${id}:0`,
        });
        const error = failure("not_found", "provider");
        yield* written(
          yield* store.operations.insert({ ...receipt, link, state: "failed", failure: error }),
        );
        return yield* error;
      }
      const target = yield* recoverCreate(last.operationId);
      if (!target) return yield* failure("not_found", "provider");
      return yield* lentTarget(target, yield* isAllowed(link));
    }, publicResult);

  const stop = Effect.fn("ComputeHub.stop")(function* (
    link: string,
    target: ComputeTargetRef,
    clientRequestId: string,
  ) {
    const receipt = yield* newReceipt(namespaceOf(link), "stop", { clientRequestId });
    const sent = yield* store.transaction(
      Effect.gen(function* () {
        const { value, version } = yield* owned(link, target);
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

  const transport = (link: string): ComputeTransport => {
    const heardNow = Effect.map(Clock.currentTimeMillis, (now) => void heard.set(link, now));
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
      enrolled: (_, id) =>
        id === adapterId
          ? Effect.as(heardNow, enrolled)
          : Effect.fail(failure("not_found", "provider")),
      inventory: Effect.fn("ComputeHub.inventory")(function* (asked, nowSaved) {
        yield* heardNow;
        const mine = Effect.map(made(), (all) => all.filter((one) => one.link === link));
        const before = yield* mine;
        const perAdapter = new Map(before.map(({ target }) => [target.adapterId, target]));
        yield* Effect.forEach(perAdapter.values(), (target) => refresh(ports, asked, target), {
          concurrency: 4,
          discard: true,
        });
        if (nowSaved)
          for (const { target } of before) {
            if (nowSaved.some((one) => sameTarget(one, target)))
              saved.set(target.targetId, ref(target));
            else saved.delete(target.targetId);
          }
        const allowed = yield* isAllowed(link);
        return yield* Effect.forEach(yield* mine, ({ target }) => lentTarget(target, allowed));
      }, publicResult),
      create: create(link),
      recover: recover(link),
      stop: (asked, target) => stop(link, target, asked.operationId),
      channel: Effect.fn("ComputeHub.channel")(function* (asked, target) {
        yield* heardNow;
        const { value } = yield* owned(link, target);
        // Its next list says again whether all is saved.
        saved.delete(target.targetId);
        const adapter = yield* getAdapter(store, value.adapterId, "channel");
        return yield* drivers.channel({ ...asked, adapter }, target);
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
    heard.set(link, yield* Clock.currentTimeMillis);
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

  /** The machines that may create here, and those that would like to. */
  const links = Effect.fn("ComputeHub.links")(function* () {
    const allowed = (yield* currentBudget(store))?.value.links ?? [];
    const all = yield* booked();
    const found = [];
    const asked = [...heard.keys(), ...refusedLinks];
    for (const link of new Set([...allowed, ...asked, ...all.map((one) => one.link)])) {
      const name = yield* ports.linkName(link);
      const mine = all.filter((one) => one.link === link && running.includes(one.target.status));
      if (name !== null)
        found.push({ link, name, allowed: allowed.includes(link), running: mine.length });
    }
    return found;
  });

  const mayStart = Effect.fn("ComputeHub.mayStart")(function* (link: string) {
    if (yield* isLinkAllowed(ports, link)) return true;
    // Without providers there is nothing to allow it.
    if ((yield* currentBudget(store))?.value.policy.createWithoutAsking?.length)
      refusedLinks.add(link);
    return false;
  }, publicResult);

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

  /** The machine that may have unsaved work in a sandbox made for it. Only that one can save it. */
  const waitsFor = Effect.fn("ComputeHub.waitsFor")(function* (target: ComputeTargetRef) {
    const receipts = yield* store.operations.ofTarget(target.targetId);
    const link = receipts.find(({ value }) => isLent(value))?.value.link;
    return link === undefined || isSaved(target) ? null : yield* ports.linkName(link);
  });

  /** Ends what nobody comes back for: at once when the link has ended, or after an hour of silence. */
  const stopLeft = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { link, target } of yield* made()) {
      if (!running.includes(target.status)) continue;
      // After a start of this server the hour begins anew.
      if (!heard.has(link)) heard.set(link, now);
      const ended = (yield* ports.linkName(link)) === null;
      const silent = now - (heard.get(link) ?? now) >= silentAfter && isSaved(target);
      if (!ended && !silent) continue;
      yield* stop(link, target, `${ended ? "ended" : "silent"}:${fingerprint(ref(target))}`).pipe(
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

  const lender: ComputeLender = { transport, lent };
  return { lender, links, mayStart, allowLink, waitsFor, stopLeft };
}
