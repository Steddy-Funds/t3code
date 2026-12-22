import type {
  ComputeAdapter,
  ComputeBudget,
  ComputeCreateGrant,
  ComputeProvider,
  ComputeStartProblem,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import { taskParent, type Store } from "./Core.ts";
import { dimensions, LEAST, providerRank } from "./Placement.ts";
import { takesNew } from "./Routing.ts";

const GIB = 1024 ** 3;
const WANTED = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB };
/** A thread that does one task for another. */
const WANTED_FOR_TASK = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: 5 * GIB };
const MAX_TTL_SECONDS = 4 * 60 * 60;
/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

/**
 * The cheapest product of each provider, in their fixed order: of those `rights` name, or else of
 * those that may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  store: Store,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const budget = (yield* store.budget.get(1))?.value;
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

/** What T3 would make for the thread now, or which limit is in the way. */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  threadId: ThreadId,
  budget: ComputeBudget,
  { provider }: Pick<ComputeAdapter, "provider">,
  { hourlyMicros, product }: ComputeBudget["policy"]["rates"][number],
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const ttlSeconds = Math.min(
    MAX_TTL_SECONDS,
    limits.maxTtlSeconds,
    Math.floor((limits.endsAtMs - now) / 1000) - SPARE_SECONDS,
  );
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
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
  const maxCostMicros = Math.ceil((hourlyMicros * ttlSeconds) / 3600);
  const overCap = capProblem(budget, maxCostMicros);
  return overCap ? no(overCap) : { plan: { resources, ttlSeconds, maxCostMicros } };
});

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  store: Store,
  threadId: ThreadId,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const found = yield* readChoices(store, rights);
  if (!found || (yield* Clock.currentTimeMillis) < found.budget.policy.startsAtMs) return null;
  if (!found.choices.length) return { problem: { reason: "emptying" } as const };
  let first: ComputeStartProblem | null = null;
  for (const { adapter, rate } of found.choices) {
    const allowed = yield* allowance(store, threadId, found.budget, adapter, rate);
    if ("plan" in allowed) return { adapter, rate, plan: allowed.plan };
    first ??= allowed.problem;
  }
  return first && { problem: first };
});
