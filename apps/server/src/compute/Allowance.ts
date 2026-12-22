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
import { FIRST_TTL_SECONDS, LEAST, MOST_OF_CAP, OWN_SIZE, SHARED_SIZES } from "./Limits.ts";
import { dimensions, mapResources, providerRank } from "./Placement.ts";
import { takesNew, type ControllerPorts } from "./Routing.ts";

type Rate = ComputeBudget["policy"]["rates"][number];
interface ComputeChoice {
  readonly adapter: ComputeAdapter;
  /** What to try there, the best first. */
  readonly steps: ReadonlyArray<{ readonly size: ComputeResources; readonly rate: Rate }>;
}

interface Plan {
  readonly resources: ComputeResources;
  readonly ttlSeconds: number;
  readonly maxCostMicros: number;
}

/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

type Size = Pick<ComputeResources, "cpuMillicores" | "memoryBytes">;
const holds = (size: Size, other: Size) =>
  size.cpuMillicores >= other.cpuMillicores && size.memoryBytes >= other.memoryBytes;

/** The cheapest product for each size, but none larger than the first. */
const stepsFor = (
  provider: ComputeProvider,
  rates: ReadonlyArray<Rate>,
  sizes: ReadonlyArray<ComputeResources>,
) =>
  sizes.flatMap((size) => {
    const rate = rates.find(({ product }) => {
      const fixed = productSize(provider, product);
      return !fixed || (holds(fixed, size) && holds(sizes[0] ?? size, fixed));
    });
    return rate ? [{ size, rate }] : [];
  });

/**
 * What to try at each provider, in their fixed order: of those `rights` name, or else of those that
 * may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  store: Store,
  sizes: ReadonlyArray<ComputeResources> = SHARED_SIZES,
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
    const steps = stepsFor(adapter.provider, rates, sizes);
    // Where only larger ones have a price, it is the cheapest of those.
    if (!steps.length) steps.push({ size: OWN_SIZE, rate: cheapest });
    if (takesNew(adapter)) choices.push({ adapter, steps });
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
  const beside = mapResources((key) => limits.quota[key] - inUse[key] - resources[key]);
  const left = limits.capMicros - budget.reservedMicros - budget.committedMicros;
  return {
    plan: { resources, ttlSeconds, maxCostMicros },
    leavesEnough: holds(beside, OWN_SIZE) && maxCostMicros <= left * MOST_OF_CAP,
  };
});

/**
 * What T3 would make at this provider now: the first that leaves enough, or else the last that the
 * limits allow. If they allow none, the limit in the way of the last, so no room is made for more.
 */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  budget: ComputeBudget,
  { adapter, steps }: ComputeChoice,
) {
  let problem: ComputeStartProblem = { reason: "other" };
  let made: { readonly rate: Rate; readonly plan: Plan } | null = null;
  for (const { size, rate } of steps) {
    const allowed = yield* allowanceFor(store, size, budget, adapter, rate);
    if ("problem" in allowed) {
      problem = allowed.problem;
      continue;
    }
    made = { rate, plan: allowed.plan };
    if (allowed.leavesEnough) break;
  }
  return made ?? { problem };
});

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  store: Store,
  sizes: ReadonlyArray<ComputeResources> = SHARED_SIZES,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const found = yield* readChoices(store, sizes, rights);
  if (!found || (yield* Clock.currentTimeMillis) < found.budget.policy.startsAtMs) return null;
  if (!found.choices.length) return { problem: { reason: "emptying" } as const };
  let first: ComputeStartProblem | null = null;
  for (const choice of found.choices) {
    const allowed = yield* allowance(store, found.budget, choice);
    if ("plan" in allowed) return { adapter: choice.adapter, ...allowed };
    first ??= allowed.problem;
  }
  return first && { problem: first };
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
