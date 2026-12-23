// The compute providers a person has added, as the settings page shows and changes them. An entry is
// the adapter's row. What may be created there, and for how much, is in the budget.
import {
  COMPUTE_MACHINE,
  ComputeFailure,
  ComputeProviderInstanceId,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeAllowLinkInput,
  type ComputeBudget,
  type ComputeLinkedSandbox,
  type ComputeOrderProvidersInput,
  type ComputeOverdueSandbox,
  type ComputeProviderEntry,
  type ComputeProviderKind,
  type ComputeProviders,
  type ComputeProviderState,
  type ComputeRemoveProviderInput,
  type ComputeSandboxTarget,
  type ComputeSaveProviderInput,
  type ComputeSetUpProviderInput,
  type ComputeTargetId,
  type ComputeTestProviderInput,
  type ComputeUnsaved,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { currentBudget, quotaUse, settleEnded, SILENT_MS } from "./Accounting.ts";
import { administrator, monthStart, unsavedWork, withPolicy } from "./Administration.ts";
import { extraStartsSpent, limitExtraStart, priceOf, renewalOf, sellsStarts } from "./Allowance.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeService } from "./ComputeService.ts";
import type { ComputeStoreError, Stored } from "./ComputeStore.ts";
import {
  failure,
  fingerprint,
  isOtherLink,
  lentAdapterId,
  newAdapterId,
  newReceipt,
  operationId,
  publicResult,
  ref,
  replay,
  required,
  sameTarget,
  written,
} from "./Core.ts";
import type { hub } from "./Hub.ts";
import type { jobFiles } from "./OffloadWork.ts";
import { providerBudgets } from "./Placement.ts";
import {
  isUnlinked,
  refreshAdapter,
  relinked,
  takeLink,
  transport,
  type ControllerPorts,
} from "./Routing.ts";
import { CLOSE_BROWSER } from "./sbx/SbxDriver.ts";

/** So that several open pages ask the providers no more often than one. */
export const recent = 25_000;
/** Where only a linked machine makes sandboxes, whose limits count, this one's own never end. */
const WITHOUT_LIMITS_MS = 100 * 365 * 24 * 60 * 60_000;
/** What an app gives a first provider. An older one gives nothing where such limits are there. */
const FIRST = {
  maxTtlSeconds: 4 * 3600,
  quota: { cpuMillicores: 8000, memoryBytes: 16 * 1024 ** 3, diskBytes: 80 * 1024 ** 3 },
};

export const stateOf = (
  { code, reason }: ComputeFailure,
  { provider }: ComputeAdapter,
): ComputeProviderState => {
  if (code === "denied" && reason === "provider") return "needs_setting";
  if (code === "unsupported_surface") return "not_installed";
  if (reason === "signed_out") return "signed_out";
  return provider === "sbx" ? "not_running" : "no_answer";
};

const FULL_ACCESS = { runtimeMode: "full-access", interactionMode: "default" } as const;

export function providers(
  ports: ControllerPorts,
  stopSandbox: ComputeService["Service"]["stopSandbox"],
  capture: ComputeService["Service"]["capture"],
  keepAll: ReturnType<typeof jobFiles>["keepAll"],
  lending: Pick<ReturnType<typeof hub>, "links" | "allowLink" | "waitsFor">,
) {
  const { store, providers: local, environmentId } = ports;
  const isOwn = (adapter: ComputeAdapter) => adapter.environmentId === environmentId;
  const unlinked = (adapter: ComputeAdapter) => isUnlinked(ports, adapter);
  const added = Effect.map(store.adapters.all(), (rows) =>
    rows.map((row) => row.value).filter((adapter) => !adapter.removed),
  );

  const isOverdue = ({ expiresAtMs }: ComputeSandboxTarget, now: number) =>
    expiresAtMs !== null && expiresAtMs <= now;

  const mayRun = Effect.fn("ComputeProviders.mayRun")(function* (
    target: ComputeSandboxTarget,
    lent = false,
  ) {
    const { status, targetId } = target;
    if (!["starting", "running", "stopping", "unknown"].includes(status)) return false;
    const receipts = (yield* store.operations.ofTarget(targetId))
      .map((row) => row.value)
      .filter((value) => value.target && sameTarget(value.target, target));
    // Past its time only a listing ends it, not the answer to a stop. One that costs nothing isn't
    // looked at that long, and the money for a linked machine's is kept there.
    if (isOverdue(target, yield* Clock.currentTimeMillis))
      return lent || receipts.some(({ unsettled }) => unsettled);
    // One of T3's own only says so again after a stop that came to nothing.
    if (!lent && status === "running") return true;
    return !receipts.some(({ verb, state }) => verb === "stop" && state === "succeeded");
  });

  /**
   * Creates whose answer is still out count too, since one of those may run. Those of linked
   * machines are listed apart: only there is it known whether their work is saved. `asked` is what
   * a look at the provider since then found, and which past their time a person gave a yes for.
   */
  const runningAt = Effect.fn("ComputeProviders.runningAt")(function* (
    adapter: ComputeAdapter,
    asked?: Effect.Success<ReturnType<typeof lookAt>> & {
      readonly overdueGone: ReadonlyArray<ComputeTargetId>;
    },
  ) {
    const overdue: ComputeOverdueSandbox[] = [];
    // Nothing of them can be reached any more, and what counts on the other machine is stopped there.
    if (yield* unlinked(adapter)) return { targets: [], linked: [], overdue, count: 0 };
    const { adapterId } = adapter;
    const now = yield* Clock.currentTimeMillis;
    const counts = Effect.fnUntraced(function* (target: ComputeSandboxTarget, lent: boolean) {
      const late = isOverdue(target, now);
      // Nothing here looks at a linked machine's all the time.
      const { targetId, name, listedAtMs = 0 } = target;
      const old = lent && now - listedAtMs >= SILENT_MS;
      if (late && (asked ? asked.overdueGone.includes(targetId) : old)) return false;
      if (!(yield* mayRun(target, lent))) return false;
      if (late)
        overdue.push({
          targetId,
          name,
          ...(asked && listedAtMs >= asked.since && { listed: true as const }),
        });
      return true;
    });
    const lent = new Set<ComputeTargetId>();
    const linked: ComputeLinkedSandbox[] = [];
    for (const { value } of yield* store.operations.lent(adapterId, now)) {
      const { createdTarget: made, lentTo } = value;
      if (made) lent.add(made.targetId);
      if (!lentTo || (made && asked?.gone.has(made.targetId))) continue;
      const target = made && ((yield* store.targets.get(made.targetId))?.value ?? made);
      if (target && !(yield* counts(target, true))) continue;
      linked.push({ machine: lentTo.machine, ...(target && { name: target.name }) });
    }
    const targets: ComputeSandboxTarget[] = [];
    for (const { value } of yield* store.targets.forAdapter(adapterId)) {
      if (lent.has(value.targetId) || !(yield* counts(value, false))) continue;
      const machine = yield* lending.waitsFor(value);
      if (machine === null) targets.push(value);
      else linked.push({ machine, name: value.name });
    }
    const creates = yield* store.operations.provisions(now);
    const unanswered = creates.filter(
      ({ value }) => value.adapterId === adapterId && !value.target,
    ).length;
    return { targets, linked, overdue, count: targets.length + linked.length + unanswered };
  });
  const isUnsettled = (adapterId: ComputeAdapterId) =>
    Effect.map(store.operations.unsettled(), (rows) =>
      rows.some(({ value }) => value.adapterId === adapterId),
    );

  /** Asks the provider what runs, and names what linked machines made there that is gone. */
  const lookAt = Effect.fn("ComputeProviders.lookAt")(function* (
    adapter: ComputeAdapter,
    namespace: string,
  ) {
    const gone = new Set<ComputeTargetId>();
    const since = yield* Clock.currentTimeMillis;
    const look = { gone, since };
    if (!isOwn(adapter) && !(yield* unlinked(adapter))) return look;
    const lent = yield* store.operations.lent(adapter.adapterId, since);
    if (!(yield* refreshAdapter(ports, adapter, { namespace, ...FULL_ACCESS }))) return look;
    yield* settleEnded(store);
    for (const { value } of lent) {
      const id = value.createdTarget?.targetId;
      if (id && !(yield* store.targets.get(id))) gone.add(id);
    }
    return look;
  });

  const isRunning = ({ linked, overdue }: Effect.Success<ReturnType<typeof runningAt>>) => {
    const unseen = overdue.filter(({ listed }) => !listed);
    return new ComputeFailure({
      code: "busy",
      reason: "running",
      ...(linked.length > 0 && { linked }),
      ...(overdue.length > 0 && { overdue: unseen.length > 0 ? unseen : overdue.slice(0, 1) }),
    });
  };

  const checkOf = (adapter: ComputeAdapter, maxAgeMs?: number) =>
    isOwn(adapter)
      ? local.check(adapter.adapterId, maxAgeMs)
      : transport(ports, adapter.environmentId)
          .enrolled(adapter.environmentId, adapter.adapterId)
          .pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.fail(failure("unavailable", "link")),
            }),
            Effect.as(null),
          );

  const entryOf = Effect.fn("ComputeProviders.entry")(function* (
    adapter: ComputeAdapter,
    budget: ComputeBudget | null,
    forAdmin: boolean,
  ) {
    const { adapterId, provider, name, account = { by: "machine" }, revision } = adapter;
    const isMachine = provider === COMPUTE_MACHINE;
    const answer = isOwn(adapter) ? null : yield* ports.lent(adapter);
    const lent = isMachine ? answer : null;
    const checked = isMachine
      ? Result.succeed(null)
      : yield* checkOf(adapter, recent).pipe(Effect.result);
    const check = Result.isSuccess(checked) ? checked.success : null;
    const startsAgainAtMs = check?.startsAgainAtMs;
    const sells = isOwn(adapter) && sellsStarts(provider);
    const micros = sells ? check?.extraStartMicros : undefined;
    const paid = micros && (yield* limitExtraStart(store, adapterId, { extraStart: { micros } }));
    const ownState = Result.isFailure(checked)
      ? stateOf(checked.failure, adapter)
      : startsAgainAtMs === undefined || (paid && priceOf(paid) !== undefined)
        ? "ready"
        : "no_starts";
    const state = (yield* unlinked(adapter))
      ? yield* ports.peers.linkId(adapter.environmentId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((now) => (now === null ? "not_linked" : "new_link")),
        )
      : answer?.allowed === false
        ? "not_allowed"
        : isMachine && !answer
          ? "no_answer"
          : ownState;
    const accountName = check?.account ?? account.name;
    const own = budget && providerBudgets(budget, [adapter]).find((o) => o.adapterId === adapterId);
    const renewsAtMs = own ? renewalOf(own) : null;
    const { count, overdue } = yield* runningAt(adapter);
    const entry: ComputeProviderEntry = {
      adapterId,
      environmentId: adapter.environmentId,
      provider,
      name,
      enabled: adapter.enabled && !adapter.draining && !adapter.off,
      state,
      ...(state === "no_starts" && typeof startsAgainAtMs === "number" && { startsAgainAtMs }),
      ...(state === "needs_setting" && { command: CLOSE_BROWSER }),
      running: count,
      ...(overdue.length > 0 && { overdue: overdue.length }),
      ...(lent && { lent }),
      ...(forAdmin && {
        setup: {
          revision,
          account: { by: account.by, ...(accountName && { name: accountName }) },
          check,
          sizes: (budget?.policy.rates ?? [])
            .filter((rate) => rate.adapterId === adapterId)
            .map(({ product, hourlyMicros }) => ({ product, hourlyMicros })),
          createWithoutAsking: budget?.policy.createWithoutAsking?.includes(adapterId) ?? false,
          ...(own?.capMicros !== undefined && { capMicros: own.capMicros }),
          usedMicros: own?.usedMicros ?? 0,
          ...(own?.movedAway && { movedAway: true as const }),
          ...(own?.monthlyFromMs !== undefined && {
            monthlyFromMs: own.monthlyFromMs,
            ...(renewsAtMs !== null && { renewsAtMs }),
          }),
          ...(sells && {
            extraStarts: {
              limits: own?.extraStarts ?? null,
              usedMicros: yield* extraStartsSpent(store, adapterId),
            },
          }),
        },
      }),
    };
    return entry;
  });

  const kindsOf = Effect.fn("ComputeProviders.kinds")(function* (
    entries: ReadonlyArray<ComputeProviderEntry>,
  ) {
    return yield* Effect.forEach(
      yield* local.kinds,
      Effect.fnUntraced(function* ({ provider, accounts, installed, sizes }) {
        const mine = entries.filter(
          (entry) => entry.provider === provider && entry.environmentId === environmentId,
        );
        const signedIn =
          accounts && installed && !mine.some((entry) => entry.setup?.account?.by === "machine")
            ? yield* local
                .test(provider, { by: "machine" }, recent)
                .pipe(Effect.orElseSucceed(() => null))
            : null;
        const used = mine.some((entry) => entry.setup?.account?.name === signedIn?.account);
        const kind: ComputeProviderKind = {
          provider,
          accounts,
          sizes,
          ...(installed
            ? !accounts && mine.length && { problem: "added" as const }
            : { problem: "not_installed" as const }),
          ...(signedIn?.account && !used && { machineAccount: signedIn.account }),
        };
        return kind;
      }),
      { concurrency: 4 },
    );
  });

  const removedSpending = Effect.fn("ComputeProviders.removedSpending")(function* (
    budget: ComputeBudget | null,
  ) {
    return (yield* store.adapters.all()).flatMap(({ value }) => {
      const { adapterId, provider, name, removed, environmentId: machine } = value;
      const spent = budget?.providers?.find((one) => one.adapterId === adapterId);
      return removed &&
        provider !== COMPUTE_MACHINE &&
        spent &&
        spent.usedMicros > 0 &&
        !spent.movedAway
        ? [
            {
              adapterId,
              provider,
              name,
              usedMicros: spent.usedMicros,
              ...(!isOwn(value) && { environmentId: machine }),
            },
          ]
        : [];
    });
  });

  const read = Effect.fn("ComputeProviders.read")(function* (forAdmin: boolean) {
    const observedAtMs = yield* Clock.currentTimeMillis;
    const adapters = yield* Effect.forEach(yield* added, (one) => relinked(ports, one), {
      concurrency: 8,
    });
    const budget = (yield* currentBudget(store))?.value ?? null;
    const order = budget && providerBudgets(budget, adapters).map((one) => one.adapterId);
    const sorted = order
      ? order.flatMap((id) => adapters.filter((adapter) => adapter.adapterId === id))
      : adapters;
    const entries = yield* Effect.forEach(sorted, (one) => entryOf(one, budget, forAdmin), {
      concurrency: 8,
    });
    const view: ComputeProviders = {
      observedAtMs,
      strategy: budget?.strategy ?? "order",
      providers: entries,
      ...(forAdmin && {
        setup: {
          budget,
          inUse: (yield* quotaUse(store, observedAtMs)).inUse,
          kinds: yield* kindsOf(entries),
          docker: yield* local.setup.look,
          removed: yield* removedSpending(budget),
          links: yield* lending.links(),
        },
      }),
    };
    return view;
  });

  const subscribeProviders = (actor: ComputeActor) => {
    const forAdmin = actor.kind === "client" && actor.scopes.includes("compute:admin");
    const now = Effect.gen(function* () {
      if (actor.kind !== "client") return yield* failure("denied", "permission");
      yield* ports.verifyClient(actor);
      return yield* read(forAdmin);
    }).pipe(publicResult);
    return Stream.succeed(undefined).pipe(
      Stream.repeat(Schedule.spaced("30 seconds")),
      Stream.merge(forAdmin ? Stream.map(local.setup.changes, () => undefined) : Stream.empty),
      Stream.mapEffect(() => now),
    );
  };

  const testProvider = Effect.fn("ComputeService.testProvider")(function* (
    actor: ComputeActor,
    input: ComputeTestProviderInput,
  ) {
    yield* administrator(ports, actor);
    return "adapterId" in input
      ? yield* local.check(input.adapterId)
      : yield* local.test(input.provider, input.account);
  }, publicResult);

  const isTaken = (adapterId: ComputeAdapterId) =>
    new ComputeFailure({ code: "request_conflict", reason: "account", adapterId });

  /** The provider that uses an account already. Without a name, only the machine's own is known. */
  const userOf = Effect.fn("ComputeProviders.userOf")(function* (
    provider: ComputeAdapter["provider"],
    by: "key" | "machine",
    name: string | undefined,
    except: ComputeAdapterId | undefined,
    nameOf: (adapter: ComputeAdapter) => Effect.Effect<string | undefined>,
  ) {
    for (const adapter of yield* added) {
      if (adapter.provider !== provider || !isOwn(adapter) || adapter.adapterId === except)
        continue;
      if (by === "machine" && adapter.account?.by !== "key") return adapter.adapterId;
      if (name && name === (yield* nameOf(adapter))) return adapter.adapterId;
    }
    return null;
  });

  const storedName = ({ account }: ComputeAdapter) => Effect.succeed(account?.name);
  const accountName = (adapter: ComputeAdapter) =>
    local.check(adapter.adapterId, recent).pipe(
      Effect.map((check) => check.account),
      Effect.orElseSucceed(() => adapter.account?.name),
    );

  /** What the row of a new one is, or was before it was removed. An id never gets a second account. */
  const newRow = Effect.fn("ComputeProviders.newRow")(function* (
    provider: ComputeAdapter["provider"],
    accounts: boolean,
  ) {
    const first = ComputeProviderInstanceId.make(provider);
    const earlier = yield* store.adapters.get(newAdapterId(first, environmentId));
    const instanceId =
      earlier && accounts
        ? ComputeProviderInstanceId.make(`${provider}-${operationId().slice(0, 8)}`)
        : first;
    return { instanceId, earlier: accounts ? null : earlier };
  });

  const replaceBudget = Effect.fn("ComputeProviders.replaceBudget")(function* (
    row: Stored<ComputeBudget> | null,
    next: ComputeBudget,
  ) {
    yield* written(
      row ? yield* store.budget.replace(next, row.version) : yield* store.budget.insert(next),
    );
  });

  /** A linked machine that lends its providers. Prices and limits are its own. */
  const saveMachine = Effect.fn("ComputeProviders.saveMachine")(function* (
    actor: ComputeActor,
    input: ComputeSaveProviderInput,
    receipt: ComputeReceipt,
  ) {
    const { environmentId: machine, name, enabled, replaces = [] } = input;
    const { peers } = ports;
    if (!machine || machine === environmentId || input.account || input.sizes.length)
      return yield* failure("invalid_request", "provider");
    const adapterId = lentAdapterId(machine);
    if (input.adapterId && input.adapterId !== adapterId)
      return yield* failure("not_found", "provider");
    const before = input.adapterId && (yield* store.adapters.get(input.adapterId))?.value.linkId;
    // One that doesn't answer can still be turned off.
    const answer = enabled || !input.adapterId ? yield* peers.enrolled(machine, adapterId) : null;
    // A link that a person has yet to confirm isn't taken by the way.
    const enrolled =
      answer?.linkId && before && isOtherLink(answer.linkId, before, peers.renews) ? null : answer;
    if (replaces.length && !(enrolled && enabled))
      return yield* failure("invalid_request", "provider");
    yield* administrator(ports, actor);

    /** What the providers it replaces have spent here, and what may still be due for them. */
    const spending = Effect.gen(function* () {
      const budget = (yield* currentBudget(store))?.value;
      const all = (yield* store.adapters.all()).map((row) => row.value);
      const known = budget ? providerBudgets(budget, yield* added) : [];
      return yield* Effect.forEach(replaces, (id) => {
        const adapter = all.find((one) => one.adapterId === id);
        const entry = known.find((one) => one.adapterId === id);
        // One of the machine itself, as an earlier version added them, or one that only has spent.
        const mayReplace =
          adapter &&
          (adapter.environmentId === machine
            ? adapter.provider !== COMPUTE_MACHINE
            : isOwn(adapter)) &&
          (!adapter.removed || entry);
        if (!mayReplace || !budget) return Effect.fail(failure("not_found", "provider"));
        // It names the period too, since the same provider spends anew in the next one.
        const from = entry?.countsFromMs ?? budget.policy.startsAtMs;
        const moved = {
          id: fingerprint([environmentId, id, from]),
          micros: entry?.usedMicros ?? 0,
        };
        return Effect.succeed({ adapterId: id, moved });
      });
    });
    const save = Effect.fnUntraced(function* (counted: Effect.Success<typeof spending>) {
      if (yield* replay(store, receipt)) return null;
      const now = yield* spending;
      const same = ({ moved }: (typeof now)[number], at: number) =>
        moved.id === counted[at]?.moved.id && moved.micros <= counted[at].moved.micros;
      if (!now.every(same)) return now;
      const row = yield* store.adapters.get(adapterId);
      const known = row?.value.removed ? null : row?.value;
      if ((known?.revision ?? 0) !== input.expectedRevision)
        return yield* failure("request_conflict", "policy");
      const source = enrolled ?? known;
      if (!source) return yield* failure("not_found", "provider");
      const { off: _, draining: _draining, removed: _removed, ...rest } = source;
      const next: ComputeAdapter = {
        ...rest,
        revision: (row?.value.revision ?? 0) + 1,
        name,
        enabled: true,
        ...(!enabled && { off: true as const }),
      };
      yield* written(
        row ? yield* store.adapters.replace(next, row.version) : yield* store.adapters.insert(next),
      );
      for (const { adapterId: id } of now) {
        const { value, version } = yield* required(yield* store.adapters.get(id), "provider");
        if (value.removed) continue;
        yield* written(
          yield* store.adapters.replace(
            { ...value, revision: value.revision + 1, off: true },
            version,
          ),
        );
      }
      const budget = yield* currentBudget(store);
      const startsAtMs = yield* Clock.currentTimeMillis;
      const value: ComputeBudget = budget?.value ?? {
        policy: {
          revision: 0,
          capMicros: 0,
          startsAtMs,
          endsAtMs: startsAtMs + WITHOUT_LIMITS_MS,
          maxTtlSeconds: 1,
          quota: { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 },
          rates: [],
        },
        reservedMicros: 0,
        committedMicros: 0,
      };
      const others = (value.policy.createWithoutAsking ?? []).filter((id) => id !== adapterId);
      yield* replaceBudget(budget, {
        ...value,
        policy: {
          ...value.policy,
          revision: value.policy.revision + 1,
          createWithoutAsking: input.createWithoutAsking ? [...others, adapterId] : others,
        },
        // Nothing more is spent there, in a later month neither, until a person gives it a limit.
        providers: providerBudgets(value, yield* added).map((one) =>
          now.some((old) => old.adapterId === one.adapterId)
            ? { ...Struct.omit(one, ["monthlyFromMs"]), capMicros: 0, movedAway: true as const }
            : one,
        ),
      });
      yield* written(yield* store.operations.insert({ ...receipt, state: "succeeded", adapterId }));
      return null;
    });

    let counted = yield* spending;
    while (true) {
      if (enrolled && counted.length)
        yield* peers.lent(
          enrolled,
          counted.map((one) => one.moved),
        );
      // Something may have started here in the meantime. Then that is counted there first.
      const grown = yield* store.transaction(save(counted));
      if (!grown) return;
      counted = grown;
    }
  });

  const saveProvider = Effect.fn("ComputeService.saveProvider")(function* (
    actor: ComputeActor,
    input: ComputeSaveProviderInput,
  ) {
    const { account: given, provider, name, enabled, capMicros, limits, total } = input;
    const namespace = yield* administrator(ports, actor);
    if (input.newLink) {
      if (!input.adapterId) return yield* failure("invalid_request", "provider");
      const { value } = yield* required(yield* store.adapters.get(input.adapterId), "provider");
      if (value.removed || isOwn(value)) return yield* failure("not_found", "provider");
      if (yield* unlinked(value)) yield* takeLink(ports, value);
      return yield* read(true);
    }
    // The key stays out of the record of the request, its digest too.
    const request = { ...input, account: given && { by: given.by } };
    const receipt = yield* newReceipt(namespace, "saveProvider", request);
    if (yield* replay(store, receipt)) return yield* read(true);
    if (provider === COMPUTE_MACHINE) {
      yield* saveMachine(actor, input, receipt);
      return yield* read(true);
    }
    const kind = (yield* local.kinds).find((one) => one.provider === provider);
    if (!kind) return yield* failure("unsupported_surface", "provider");
    if (new Set(input.sizes.map((size) => size.product)).size !== input.sizes.length)
      return yield* failure("invalid_request", "provider");
    const rates = yield* Effect.forEach(input.sizes, ({ product, hourlyMicros }) => {
      const size = kind.sizes.find((one) => one.product === product);
      if (!size) return Effect.fail(failure("invalid_request", "provider"));
      const price = size.hourlyMicros ?? hourlyMicros;
      return price === undefined
        ? Effect.fail(failure("invalid_request", "rate"))
        : Effect.succeed({ product, hourlyMicros: price });
    });
    const existing = input.adapterId
      ? yield* required(yield* store.adapters.get(input.adapterId), "provider")
      : null;
    if (existing && (existing.value.removed || existing.value.provider !== provider))
      return yield* failure("not_found", "provider");
    if (existing && given && !isOwn(existing.value))
      return yield* failure("invalid_request", "provider");
    if (input.extraStarts && !(sellsStarts(provider) && (!existing || isOwn(existing.value))))
      return yield* failure("invalid_request", "provider");

    if (input.closeBrowser) yield* local.closeBrowser(provider);
    const account = given ?? (existing ? null : { by: "machine" as const });
    const check = account && (yield* local.test(provider, account));
    // Another account doesn't list what runs under this one, which would then count as gone.
    let nothingRuns: Effect.Effect<void, ComputeFailure | ComputeStoreError> = Effect.void;
    if (account) {
      const user = yield* userOf(
        provider,
        account.by,
        check?.account,
        input.adapterId,
        accountName,
      );
      if (user) return yield* isTaken(user);
      const before = existing && (yield* accountName(existing.value));
      if (existing && (!before || before !== check?.account)) {
        const look = yield* lookAt(existing.value, namespace);
        nothingRuns = Effect.gen(function* () {
          const running = yield* runningAt(existing.value, { ...look, overdueGone: [] });
          if (running.count > 0) return yield* isRunning(running);
        });
        yield* nothingRuns;
      }
    }
    yield* administrator(ports, actor);

    yield* store.transaction(
      Effect.gen(function* () {
        if (yield* replay(store, receipt)) return;
        yield* nothingRuns;
        // Another save may have taken the account since it was tested.
        const taken =
          account &&
          (yield* userOf(provider, account.by, check?.account, input.adapterId, storedName));
        if (taken) return yield* isTaken(taken);
        const fresh = existing ? null : yield* newRow(provider, kind.accounts);
        const row = existing ? yield* store.adapters.get(existing.value.adapterId) : fresh?.earlier;
        const instanceId = existing?.value.instanceId ?? fresh?.instanceId;
        if (!instanceId || (existing && row?.value.revision !== input.expectedRevision))
          return yield* failure("request_conflict", "policy");
        const adapterId = existing?.value.adapterId ?? newAdapterId(instanceId, environmentId);
        const kept = account
          ? { by: account.by, ...(check?.account && { name: check.account }) }
          : existing?.value.account;
        const own = !existing || isOwn(existing.value);
        const next: ComputeAdapter = {
          adapterId,
          environmentId: existing?.value.environmentId ?? environmentId,
          linkId: existing?.value.linkId ?? null,
          provider,
          instanceId,
          revision: (row?.value.revision ?? 0) + 1,
          name,
          enabled: true,
          ...(!enabled && { off: true as const }),
          capabilities: own ? local.capabilities : (existing?.value.capabilities ?? []),
          ...(kept && { account: kept }),
        };
        yield* written(
          row
            ? yield* store.adapters.replace(next, row.version)
            : yield* store.adapters.insert(next),
        );

        const budget = yield* currentBudget(store);
        const now = yield* Clock.currentTimeMillis;
        const known = budget?.value.policy;
        // Without a price the ones there were counted for nothing, as with only a linked machine.
        const standIn = known && known.maxTtlSeconds < 60 ? known : null;
        const first = limits
          ? Struct.omit(limits, ["monthlyFromMs"])
          : standIn && { ...Struct.pick(standIn, ["capMicros", "endsAtMs"]), ...FIRST };
        const renewed = first && !known?.rates.length;
        const before: Omit<ComputeBudget["policy"], "revision"> | undefined = renewed
          ? {
              ...known,
              ...first,
              startsAtMs: known && now < known.endsAtMs ? known.startsAtMs : now,
              rates: [],
            }
          : known;
        if (!before) return yield* failure("invalid_request", "policy");
        if (total && budget?.value.policy.revision !== total.expectedRevision)
          return yield* failure("request_conflict", "policy");
        const others = (before.createWithoutAsking ?? []).filter((id) => id !== adapterId);
        const policy: ComputeBudget["policy"] = {
          ...before,
          ...(total && {
            capMicros: total.capMicros,
            endsAtMs: total.endsAtMs,
            startsAtMs: now >= before.endsAtMs ? now : before.startsAtMs,
          }),
          revision: (budget?.value.policy.revision ?? 0) + 1,
          rates: [
            ...before.rates.filter((rate) => rate.adapterId !== adapterId),
            ...rates.map((rate) => ({ adapterId, ...rate })),
          ],
          createWithoutAsking: input.createWithoutAsking ? [...others, adapterId] : others,
        };
        const changed =
          budget && !total && !renewed
            ? { ...budget.value, policy }
            : yield* withPolicy(
                store,
                budget?.value,
                policy,
                renewed ? (limits?.monthlyFromMs ?? null) : undefined,
              );
        const spent = { ...changed, policy: budget?.value.policy ?? policy };
        const hadMonth = budget?.value.providers?.find(
          (one) => one.adapterId === adapterId,
        )?.monthlyFromMs;
        const month = input.monthlyFromMs === undefined ? hadMonth : input.monthlyFromMs;
        const monthlyFromMs =
          capMicros === undefined ? undefined : yield* monthStart(month ?? undefined, hadMonth);
        yield* replaceBudget(budget, {
          ...changed,
          providers: providerBudgets(spent, yield* added).map((one) => {
            if (one.adapterId !== adapterId) return one;
            const {
              capMicros: _cap,
              monthlyFromMs: _month,
              extraStarts: had,
              movedAway,
              ...rest
            } = one;
            const extraStarts = input.extraStarts === undefined ? had : input.extraStarts;
            const counted = { ...rest, ...(extraStarts && { extraStarts }) };
            if (capMicros === undefined) return counted;
            return {
              ...counted,
              capMicros,
              ...(capMicros === 0 && movedAway && { movedAway }),
              ...(monthlyFromMs !== undefined && { monthlyFromMs }),
            };
          }),
        });
        yield* written(
          yield* store.operations.insert({ ...receipt, state: "succeeded", adapterId }),
        );
        // Last, so that the account only changes with what is written here.
        if (account) yield* local.use(instanceId, provider, account);
      }),
    );
    return yield* read(true);
  }, publicResult);

  let asked: Omit<ComputeSaveProviderInput, "clientRequestId"> | null = null;
  const setUpProvider = Effect.fn("ComputeService.setUpProvider")(function* (
    actor: ComputeActor,
    { clientRequestId, save = asked ?? undefined }: ComputeSetUpProviderInput,
  ) {
    yield* administrator(ports, actor);
    if (!save) return yield* failure("not_found", "provider");
    if (save.provider !== "sbx") return yield* failure("unsupported_surface", "provider");
    asked = save;
    const saved = saveProvider(actor, { ...save, clientRequestId });
    const { adapterId } = save;
    // What it said before it was ready may still be remembered.
    const anew = adapterId ? Effect.ignore(local.check(adapterId)) : Effect.void;
    yield* local.setup.start(Effect.andThen(anew, saved));
    return yield* read(true);
  }, publicResult);

  const cancelSetUp = Effect.fn("ComputeService.cancelSetUp")(function* (actor: ComputeActor) {
    yield* administrator(ports, actor);
    yield* local.setup.cancel;
    return yield* read(true);
  }, publicResult);

  const removeProvider = Effect.fn("ComputeService.removeProvider")(function* (
    actor: ComputeActor,
    input: ComputeRemoveProviderInput,
  ) {
    const { adapterId, clientRequestId, stopRunning, withoutSaving = [], overdueGone = [] } = input;
    const namespace = yield* administrator(ports, actor);
    const receipt = yield* newReceipt(namespace, "removeProvider", input);
    if (yield* replay(store, receipt)) return yield* read(true);
    const current = Effect.gen(function* () {
      const row = yield* required(yield* store.adapters.get(adapterId), "provider");
      if (row.value.removed) return yield* failure("not_found", "provider");
      if (row.value.revision !== input.expectedRevision)
        return yield* failure("request_conflict", "policy");
      return row;
    });
    const { value } = yield* current;
    const look = yield* lookAt(value, namespace);
    const stillRuns = runningAt(value, { ...look, overdueGone });
    const toStop = Effect.gen(function* () {
      const running = yield* stillRuns;
      if (running.count > (stopRunning ? running.targets.length : 0))
        return yield* isRunning(running);
      return running.targets;
    });
    const idFor = (target: ComputeSandboxTarget, step: string) =>
      fingerprint([clientRequestId, target.targetId, step]);
    const ask = (unsaved: readonly ComputeUnsaved[]) =>
      new ComputeFailure({ code: "approval_required", reason: "unsaved", unsaved });

    const remove = store.transaction(
      Effect.gen(function* () {
        if (yield* replay(store, receipt)) return;
        const row = yield* current;
        const running = yield* stillRuns;
        if (running.count > 0) return yield* isRunning(running);
        const { account: _, off: _off, draining: _draining, ...rest } = row.value;
        yield* written(
          yield* store.adapters.replace(
            { ...rest, revision: rest.revision + 1, enabled: false, removed: true },
            row.version,
          ),
        );
        const budget = yield* currentBudget(store);
        if (budget) {
          const { policy } = budget.value;
          yield* replaceBudget(budget, {
            ...budget.value,
            policy: {
              ...policy,
              revision: policy.revision + 1,
              rates: policy.rates.filter((rate) => rate.adapterId !== adapterId),
              createWithoutAsking: (policy.createWithoutAsking ?? []).filter(
                (id) => id !== adapterId,
              ),
            },
            // What it spent stays part of the total, so its entry stays too.
            providers: providerBudgets(budget.value, [row.value, ...(yield* added)]).map((one) => {
              const {
                capMicros: _cap,
                monthlyFromMs: _month,
                extraStarts: _extra,
                ...counted
              } = one;
              return one.adapterId === adapterId ? counted : one;
            }),
          });
        }
        yield* written(
          yield* store.operations.insert({ ...receipt, state: "succeeded", adapterId }),
        );
        if (isOwn(value)) yield* local.forget(value.instanceId);
      }),
    );

    const targets = yield* toStop;
    if (!targets.length) {
      yield* remove;
      return yield* read(true);
    }
    // All are asked about before anything changes, so that a person can still leave it as it is.
    const unsaved = yield* Effect.forEach(
      targets.filter(({ status }) => status !== "stopping"),
      (target) =>
        unsavedWork(store, capture, keepAll, ref(target), idFor(target, "ask"), withoutSaving),
      { concurrency: 4 },
    ).pipe(Effect.map((all) => all.flat()));
    if (!unsaved.every(({ threadId }) => withoutSaving.includes(threadId)))
      return yield* ask(unsaved);
    const stopAll = Effect.gen(function* () {
      const stopped = yield* Effect.forEach(
        yield* toStop,
        (target) =>
          stopSandbox(actor, {
            clientRequestId: idFor(target, "stop"),
            target: ref(target),
            withoutSaving,
          }).pipe(Effect.result),
        { concurrency: 4 },
      );
      const failures = stopped.flatMap((one) => (Result.isFailure(one) ? [one.failure] : []));
      const more = failures.flatMap((one) => one.unsaved ?? []);
      if (more.length) return yield* ask(more);
      if (failures[0]) {
        const running = yield* stillRuns;
        return yield* running.overdue.length > 0 ? isRunning(running) : failures[0];
      }
    });
    // Nobody asks it again after this. What it doesn't show as stopped then counts in full.
    const lastLook = Effect.gen(function* () {
      for (let looks = 0; looks < 12 && (yield* isUnsettled(adapterId)); looks++) {
        if (looks > 0) yield* Effect.sleep("5 seconds");
        yield* refreshAdapter(ports, value, { namespace, ...FULL_ACCESS });
        yield* settleEnded(store);
        const rows = yield* store.targets.forAdapter(adapterId);
        if (!rows.some((row) => row.value.status === "stopping")) return;
      }
    }).pipe(Effect.ignore);
    // Nothing new may start while the others stop. If one doesn't, all is as it was before.
    yield* Effect.acquireUseRelease(
      store.transaction(
        Effect.gen(function* () {
          const row = yield* current;
          yield* written(yield* store.adapters.replace({ ...row.value, off: true }, row.version));
          return row;
        }),
      ),
      () => stopAll.pipe(Effect.andThen(lastLook), Effect.andThen(remove)),
      (before, exit) =>
        Exit.isFailure(exit)
          ? store.adapters.replace(before.value, before.version + 1).pipe(Effect.ignore)
          : Effect.void,
    );
    return yield* read(true);
  }, publicResult);

  const orderProviders = Effect.fn("ComputeService.orderProviders")(function* (
    actor: ComputeActor,
    input: ComputeOrderProvidersInput,
  ) {
    const { adapterIds, strategy } = input;
    const namespace = yield* administrator(ports, actor);
    const receipt = yield* newReceipt(namespace, "orderProviders", input);
    yield* store.transaction(
      Effect.gen(function* () {
        if (yield* replay(store, receipt)) return;
        const budget = yield* required(yield* currentBudget(store), "policy");
        const known = providerBudgets(budget.value, yield* added);
        const first = [...new Set(adapterIds)].flatMap((id) =>
          known.filter((one) => one.adapterId === id),
        );
        yield* replaceBudget(budget, {
          ...budget.value,
          strategy,
          providers: [...first, ...known.filter((one) => !first.includes(one))],
        });
        yield* written(yield* store.operations.insert({ ...receipt, state: "succeeded" }));
      }),
    );
    return yield* read(true);
  }, publicResult);

  const allowLink = Effect.fn("ComputeService.allowLink")(function* (
    actor: ComputeActor,
    input: ComputeAllowLinkInput,
  ) {
    yield* lending.allowLink(actor, input);
    return yield* read(true);
  }, publicResult);

  return {
    subscribeProviders,
    testProvider,
    saveProvider,
    setUpProvider,
    cancelSetUp,
    removeProvider,
    orderProviders,
    allowLink,
  };
}
