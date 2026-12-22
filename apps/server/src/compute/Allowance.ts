import type {
  ComputeAdapter,
  ComputeBudget,
  ComputeCreateGrant,
  ComputeProvider,
  ComputeResources,
  ComputeStartProblem,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import type { Store } from "./Core.ts";
import { FIRST_TTL_SECONDS, LEAST, OWN_SIZE, SHARED_SIZE } from "./Limits.ts";
import { dimensions, providerRank } from "./Placement.ts";
import { takesNew, type ControllerPorts } from "./Routing.ts";

type Rate = ComputeBudget["policy"]["rates"][number];
interface ComputeChoice {
  readonly adapter: ComputeAdapter;
  readonly rate: Rate;
  readonly smaller: Rate | null;
}

/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

const holds = (provider: ComputeProvider, { product }: Rate, size: ComputeResources) => {
  const fixed = productSize(provider, product);
  return (
    !fixed || (fixed.cpuMillicores >= size.cpuMillicores && fixed.memoryBytes >= size.memoryBytes)
  );
};

/**
 * The cheapest product of each provider that holds `size`, or else its cheapest, in their fixed
 * order: of those `rights` name, or else of those that may be used without asking. There are none
 * while all of those are being emptied. A smaller one that costs less comes with it.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  store: Store,
  size: ComputeResources = SHARED_SIZE,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const budget = (yield* store.budget.get(1))?.value;
  const choices: ComputeChoice[] = [];
  let emptying = false;
  const adapterIds = rights?.map((right) => right.adapterId) ?? budget?.policy.createWithoutAsking;
  for (const adapterId of new Set(adapterIds)) {
    const adapter = (yield* store.adapters.get(adapterId))?.value;
    const rates = (budget?.policy.rates ?? [])
      .filter(
        (rate) =>
          rate.adapterId === adapterId &&
          (rights?.some((r) => r.adapterId === adapterId && r.products.includes(rate.product)) ??
            true),
      )
      .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
    const [cheapest] = rates;
    if (!adapter || !cheapest) continue;
    const rate = rates.find((one) => holds(adapter.provider, one, size)) ?? cheapest;
    const smaller = rate.hourlyMicros > cheapest.hourlyMicros ? cheapest : null;
    if (takesNew(adapter)) choices.push({ adapter, rate, smaller });
    else emptying ||= takesNew({ ...adapter, draining: false });
  }
  choices.sort((a, b) => providerRank(a.adapter.provider) - providerRank(b.adapter.provider));
  return budget && (choices.length || emptying) ? { budget, choices } : null;
});

/** What is in the way of a sandbox that costs this much, if the spending limit is. */
export const capProblem = (
  { policy, reservedMicros, committedMicros }: ComputeBudget,
  costMicros: number,
): ComputeStartProblem | null => {
  const spend = { usedMicros: reservedMicros + committedMicros, limitMicros: policy.capMicros };
  return spend.usedMicros + costMicros > spend.limitMicros
    ? { reason: "spending_cap", spend, limitsEndAtMs: policy.endsAtMs }
    : null;
};

/** What T3 would make of this product now, or which limit is in the way. */
const allowanceFor = Effect.fn("ComputeAllowance.allowanceFor")(function* (
  store: Store,
  size: ComputeResources,
  budget: ComputeBudget,
  { provider }: Pick<ComputeAdapter, "provider">,
  { hourlyMicros, product }: Rate,
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const ttlSeconds = Math.min(
    FIRST_TTL_SECONDS,
    limits.maxTtlSeconds,
    Math.floor((limits.endsAtMs - now) / 1000) - SPARE_SECONDS,
  );
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
  const maxCostMicros = Math.ceil((hourlyMicros * ttlSeconds) / 3600);
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, maxCostMicros);
  if (overCap) return no(overCap);
  const fixed = productSize(provider, product);
  const wanted = { ...size, ...fixed };
  const least = { ...LEAST, ...fixed };
  const { inUse, sandboxes } = yield* quotaUse(store, now);
  const resources = { ...wanted };
  for (const key of dimensions)
    resources[key] = Math.min(wanted[key], limits.quota[key] - inUse[key]);
  if (dimensions.some((key) => resources[key] < least[key]))
    return no({
      reason: "no_room",
      quota: { asked: least, inUse, limit: limits.quota, sandboxes },
    });
  const roomBeside = (["cpuMillicores", "memoryBytes"] as const).every(
    (key) => limits.quota[key] - inUse[key] - resources[key] >= OWN_SIZE[key],
  );
  return { plan: { resources, ttlSeconds, maxCostMicros }, roomBeside };
});

/**
 * What T3 would make at this provider now, or which limit is in the way. Where the limits don't
 * allow the full size, that is about the smaller one, so no room is made for the larger. T3's own
 * choice of `SHARED_SIZE` is also smaller where it would leave no room for another project.
 */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  size: ComputeResources,
  budget: ComputeBudget,
  { adapter, rate, smaller }: ComputeChoice,
) {
  const full = yield* allowanceFor(store, size, budget, adapter, rate);
  const made = "plan" in full ? { rate, plan: full.plan } : full;
  const isOwnChoice = size === SHARED_SIZE;
  if ("plan" in full ? full.roomBeside || !isOwnChoice : !smaller) return made;
  const lessRate = smaller ?? rate;
  const lessSize = isOwnChoice ? OWN_SIZE : size;
  const less = yield* allowanceFor(store, lessSize, budget, adapter, lessRate);
  if ("plan" in less) return { rate: lessRate, plan: less.plan };
  return "plan" in made ? made : less;
});

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  store: Store,
  size: ComputeResources = SHARED_SIZE,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const found = yield* readChoices(store, size, rights);
  if (!found || (yield* Clock.currentTimeMillis) < found.budget.policy.startsAtMs) return null;
  if (!found.choices.length) return { problem: { reason: "emptying" } as const };
  let first: ComputeStartProblem | null = null;
  for (const choice of found.choices) {
    const allowed = yield* allowance(store, size, found.budget, choice);
    if ("plan" in allowed) return { adapter: choice.adapter, ...allowed };
    first ??= allowed.problem;
  }
  return first && { problem: first };
});

/** Where T3 would make one for a thread that still works in another. Null where it may not. */
export const newPlace = Effect.fn("ComputeAllowance.newPlace")(function* (
  ports: Pick<ControllerPorts, "store" | "policy">,
  threadId: ThreadId,
) {
  const next = yield* goesOn(ports, threadId);
  if (!next) return null;
  // With what is in the way, the start of that one fails and says so. Room can still be made.
  const first = "adapter" in next ? next : (yield* readChoices(ports.store))?.choices[0];
  return first ? { kind: "new" as const, adapterId: first.adapter.adapterId } : null;
});

/** Where a thread whose sandbox ends goes on by itself, or why it can't. Null if nobody planned it. */
export const goesOn = Effect.fn("ComputeAllowance.goesOn")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  threadId: ThreadId,
) {
  const next = yield* nextSandbox(store);
  if (!next || ("problem" in next && next.problem.reason !== "no_room")) return next;
  const authority = yield* policy
    .resolve({ kind: "thread", threadId }, threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!authority) return null;
  // A subagent keeps the rights it was made with, so it may lack one that others have.
  const rights = authority.grants.flatMap(({ issuer, scope }) =>
    issuer === "setting" && scope.kind === "create" ? [scope] : [],
  );
  if (rights.length) return yield* nextSandbox(store, undefined, rights);
  if (authority.interactionMode === "plan")
    return { problem: { reason: "interaction_mode" } as const };
  if (authority.runtimeMode !== "full-access")
    return { problem: { reason: "access_mode" } as const };
  return null;
});
