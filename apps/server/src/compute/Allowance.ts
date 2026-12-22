import type {
  ComputeAdapter,
  ComputeAdapterId,
  ComputeBudget,
  ComputeCreateGrant,
  ComputeFailure,
  ComputeProvider,
  ComputeStartProblem,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { currentBudget, monthAt, quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { failure, publicResult, taskParent, type Store } from "./Core.ts";
import { dimensions, LEAST, providerBudgets } from "./Placement.ts";
import { takesNew, transport, type ControllerPorts } from "./Routing.ts";
import type { NoStarts } from "./SandboxProvider.ts";

const GIB = 1024 ** 3;
const WANTED = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB };
/** A thread that does one task for another. */
const WANTED_FOR_TASK = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: 5 * GIB };
const MAX_TTL_SECONDS = 4 * 60 * 60;
/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** How many of a plan's starts of the day only people's own threads may use. */
const KEPT_STARTS = 100;
export const keptStarts = (policy: ControllerPorts["policy"], threadId: ThreadId) =>
  Effect.map(policy.isPersons(threadId), (persons) => (persons ? 0 : KEPT_STARTS));

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

/**
 * The cheapest product of each provider, in the order the user chose: of those `rights` name, or else of
 * those that may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers }: Pick<ControllerPorts, "store" | "providers">,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const budget = (yield* currentBudget(store))?.value;
  const choices = [];
  let emptying = false;
  const adapterIds = rights?.map((right) => right.adapterId) ?? budget?.policy.createWithoutAsking;
  for (const adapterId of new Set(adapterIds)) {
    const adapter = (yield* store.adapters.get(adapterId))?.value;
    const [rate] = (budget?.policy.rates ?? [])
      .filter(
        (rate) =>
          rate.adapterId === adapterId &&
          (rights?.some((r) => r.adapterId === adapterId && r.products.includes(rate.product)) ??
            true),
      )
      .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
    if (!adapter || !rate) continue;
    if (takesNew(adapter)) choices.push({ adapter, rate });
    else emptying ||= takesNew({ ...adapter, draining: false });
  }
  if (!budget || !(choices.length || emptying)) return null;
  const order = providerBudgets(
    budget,
    (yield* store.adapters.all()).map((row) => row.value),
  ).map((one) => one.adapterId);
  choices.sort((a, b) => order.indexOf(a.adapter.adapterId) - order.indexOf(b.adapter.adapterId));
  if (budget.strategy === "cheapest")
    choices.sort((a, b) => a.rate.hourlyMicros - b.rate.hourlyMicros);
  if (budget.strategy === "room" && choices.length > 1) {
    const room = new Map(
      yield* Effect.forEach(
        order,
        (id) => Effect.map(providers.room(id), (count) => [id, count] as const),
        { concurrency: 8 },
      ),
    );
    choices.sort(
      (a, b) => (room.get(b.adapter.adapterId) ?? 0) - (room.get(a.adapter.adapterId) ?? 0),
    );
  }
  return { budget, choices };
});

/** When a provider's own limit starts again, if it has a month of its own. */
export const renewalOf = ({
  monthlyFromMs,
  countsFromMs = 0,
}: NonNullable<ComputeBudget["providers"]>[number]) =>
  monthlyFromMs === undefined
    ? null
    : monthAt(monthlyFromMs, Math.max(monthlyFromMs, countsFromMs)).endsAtMs;

/** What is in the way of a sandbox that costs this much, if a spending limit is. */
export const capProblem = (
  { policy, reservedMicros, committedMicros, providers }: ComputeBudget,
  adapterId: ComputeAdapterId,
  costMicros: number,
): ComputeStartProblem | null => {
  const own = providers?.find((one) => one.adapterId === adapterId);
  const over = (usedMicros: number, limitMicros: number, limitsEndAtMs: number) =>
    usedMicros + costMicros > limitMicros
      ? { reason: "spending_cap" as const, spend: { usedMicros, limitMicros }, limitsEndAtMs }
      : null;
  const total = over(reservedMicros + committedMicros, policy.capMicros, policy.endsAtMs);
  if (total || own?.capMicros === undefined) return total;
  return over(own.usedMicros, own.capMicros, renewalOf(own) ?? policy.endsAtMs);
};

/** Whether a provider has starts past its plan that T3 can pay for. */
export const sellsStarts = (provider: ComputeProvider) => provider === "boat";

/** What those have cost this month, with what is still reserved for them. */
export const extraStartsSpent = Effect.fn("ComputeAllowance.extraStartsSpent")(function* (
  store: Store,
  adapterId: ComputeAdapterId,
) {
  const { startsAtMs } = monthAt(0, yield* Clock.currentTimeMillis);
  const paid = yield* store.operations.paidStarts(adapterId, startsAtMs);
  return paid.reduce((sum, { value }) => sum + (value.quote?.start?.micros ?? 0), 0);
});

/** Holds the price of a start against what an administrator allows, and leaves it out if that is none. */
export const limitExtraStart = Effect.fn("ComputeAllowance.limitExtraStart")(function* (
  store: Store,
  adapterId: ComputeAdapterId,
  { extraStart, ...none }: NoStarts,
): Effect.fn.Return<NoStarts, ComputeFailure | ComputeStoreError> {
  const budget = (yield* currentBudget(store))?.value;
  const limits = budget?.providers?.find((one) => one.adapterId === adapterId)?.extraStarts;
  if (!extraStart || !budget || !limits) return none;
  const { micros } = extraStart;
  const over = (kind: "price" | "month", usedMicros: number, limitMicros: number) =>
    usedMicros + micros > limitMicros ? { kind, usedMicros, limitMicros } : null;
  const spend = capProblem(budget, adapterId, micros)?.spend;
  const limit =
    over("price", 0, limits.maxMicros) ??
    over("month", yield* extraStartsSpent(store, adapterId), limits.capMicros) ??
    (spend && { kind: "spending" as const, ...spend });
  return { ...none, extraStart: { micros, ...(limit && { limit }) } };
});

/** The price of a start that a request gets which allows for it. */
export const priceOf = (none: NoStarts | null | undefined) =>
  none?.extraStart?.limit ? undefined : none?.extraStart?.micros;

/** What T3 would make for the thread now, or which limit is in the way. */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  threadId: ThreadId,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  { hourlyMicros, product }: ComputeBudget["policy"]["rates"][number],
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const ttlSeconds = Math.min(
    MAX_TTL_SECONDS,
    limits.maxTtlSeconds,
    // What runs on after a month counts in the next one.
    budget.monthlyFromMs === undefined
      ? Math.floor((limits.endsAtMs - now) / 1000) - SPARE_SECONDS
      : MAX_TTL_SECONDS,
  );
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
  const maxCostMicros = Math.ceil((hourlyMicros * ttlSeconds) / 3600);
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, adapterId, maxCostMicros);
  if (overCap) return no(overCap);
  const size = productSize(provider, product);
  const wanted = { ...((yield* taskParent(store, threadId)) ? WANTED_FOR_TASK : WANTED), ...size };
  const least = { ...LEAST, ...size };
  const { inUse, sandboxes } = yield* quotaUse(store, now);
  const resources = { ...wanted };
  for (const key of dimensions)
    resources[key] = Math.min(wanted[key], limits.quota[key] - inUse[key]);
  if (dimensions.some((key) => resources[key] < least[key]))
    return no({
      reason: "no_room",
      quota: { asked: least, inUse, limit: limits.quota, sandboxes },
    });
  return { plan: { resources, ttlSeconds, maxCostMicros } };
});

/**
 * What the provider's plan has against a start for the thread now, null if nothing. One that can be
 * paid for has a `priceOf`. Fails when that can't be told, as for Boat on a linked machine, which only
 * says so when asked for a start.
 */
export const startProblem = Effect.fn("ComputeAllowance.startProblem")(
  function* (
    ports: ControllerPorts,
    threadId: ThreadId,
    { adapterId, environmentId, provider }: ComputeAdapter,
  ) {
    if (environmentId !== ports.environmentId) {
      yield* transport(ports, environmentId).enrolled(environmentId, adapterId);
      if (provider !== "sbx") return yield* failure("unavailable", "provider");
      return null;
    }
    const keep = yield* keptStarts(ports.policy, threadId);
    const none = yield* ports.providers.noStarts(adapterId, keep);
    const problem: ComputeStartProblem | null = none && {
      reason: "no_starts",
      ...(yield* limitExtraStart(ports.store, adapterId, none).pipe(publicResult)),
    };
    return problem;
  },
  Effect.timeoutOrElse({
    duration: "5 seconds",
    orElse: () => Effect.fail(failure("unavailable", "provider")),
  }),
);

/** Whether a start may be possible there for the thread, also where only asking for one can tell. */
export const mayStart = (ports: ControllerPorts, threadId: ThreadId, adapter: ComputeAdapter) =>
  startProblem(ports, threadId, adapter).pipe(
    Effect.match({
      onSuccess: (problem) => problem === null || priceOf(problem) !== undefined,
      onFailure: ({ code, reason }) =>
        adapter.provider !== "sbx" &&
        code === "unavailable" &&
        (reason === "provider" || reason === "quota"),
    }),
  );

/**
 * The sandbox T3 would make for the thread now, or the first limit in the way. A start that costs
 * money comes after every provider with one that doesn't.
 */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  ports: Pick<ControllerPorts, "store" | "providers">,
  threadId: ThreadId,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
  /** Asks the provider, which takes a moment. Without it, a plan that has no start is not seen. */
  against?: (adapter: ComputeAdapter) => Effect.Effect<ComputeStartProblem | null>,
) {
  const found = yield* readChoices(ports, rights);
  if (!found || (yield* Clock.currentTimeMillis) < found.budget.policy.startsAtMs) return null;
  if (!found.choices.length) return { problem: { reason: "emptying" } as const };
  let first: ComputeStartProblem | null = null;
  const paid = [];
  for (const { adapter, rate } of found.choices) {
    const allowed = yield* allowance(ports.store, threadId, found.budget, adapter, rate);
    const problem = "plan" in allowed ? against && (yield* against(adapter)) : allowed.problem;
    if ("plan" in allowed && !problem) return { adapter, rate, plan: allowed.plan };
    const startMicros = priceOf(problem);
    if ("plan" in allowed && startMicros !== undefined) {
      const maxCostMicros = allowed.plan.maxCostMicros + startMicros;
      const overCap = capProblem(found.budget, adapter.adapterId, maxCostMicros);
      if (overCap) first ??= overCap;
      else paid.push({ adapter, rate, plan: { ...allowed.plan, maxCostMicros }, startMicros });
      continue;
    }
    first ??= problem ?? null;
  }
  return paid[0] ?? (first && { problem: first });
});

/** Where a thread whose sandbox ends goes on by itself, or why it can't. Null if nobody planned it. */
export const goesOn = Effect.fn("ComputeAllowance.goesOn")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
) {
  const next = yield* nextSandbox(ports, threadId);
  if (!next || ("problem" in next && next.problem.reason !== "no_room")) return next;
  const authority = yield* ports.policy
    .resolve({ kind: "thread", threadId }, threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!authority) return null;
  // A subagent keeps the rights it was made with, so it may lack one that others have.
  const rights = authority.grants.flatMap(({ issuer, scope }) =>
    issuer === "setting" && scope.kind === "create" ? [scope] : [],
  );
  if (rights.length) return yield* nextSandbox(ports, threadId, rights);
  if (authority.interactionMode === "plan")
    return { problem: { reason: "interaction_mode" } as const };
  if (authority.runtimeMode !== "full-access")
    return { problem: { reason: "access_mode" } as const };
  return null;
});
