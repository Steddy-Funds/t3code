import type {
  ComputeAdapter,
  ComputeAdapterId,
  ComputeBudget,
  ComputeCreateGrant,
  ComputeProvider,
  ComputeStartChoice,
  ComputeStartProblem,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import { pickedProvider, taskParent, type Store } from "./Core.ts";
import { dimensions, LEAST, providerBudgets } from "./Placement.ts";
import { takesNew, type ControllerPorts } from "./Routing.ts";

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
 * The cheapest product of each provider, in the order the user chose: of those `rights` name, or else of
 * those that may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers }: Pick<ControllerPorts, "store" | "providers">,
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

/** What is in the way of a sandbox that costs this much, if a spending limit is. */
export const capProblem = (
  { policy, reservedMicros, committedMicros, providers }: ComputeBudget,
  adapterId: ComputeAdapterId,
  costMicros: number,
): ComputeStartProblem | null => {
  const own = providers?.find((one) => one.adapterId === adapterId);
  const spends = [
    { usedMicros: reservedMicros + committedMicros, limitMicros: policy.capMicros },
    ...(own?.capMicros === undefined
      ? []
      : [{ usedMicros: own.usedMicros, limitMicros: own.capMicros }]),
  ];
  const spend = spends.find((one) => one.usedMicros + costMicros > one.limitMicros);
  return spend ? { reason: "spending_cap", spend, limitsEndAtMs: policy.endsAtMs } : null;
};

/** How long a sandbox made now runs at most, and what it costs until then. */
export const longest = (
  { maxTtlSeconds, endsAtMs }: ComputeBudget["policy"],
  { hourlyMicros }: ComputeBudget["policy"]["rates"][number],
  now: number,
) => {
  const ttlSeconds = Math.min(
    MAX_TTL_SECONDS,
    maxTtlSeconds,
    Math.floor((endsAtMs - now) / 1000) - SPARE_SECONDS,
  );
  return { ttlSeconds, maxCostMicros: Math.ceil((hourlyMicros * ttlSeconds) / 3600) };
};

/** What T3 would make for the thread now, or which limit is in the way. */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  threadId: ThreadId,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  rate: ComputeBudget["policy"]["rates"][number],
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const { ttlSeconds, maxCostMicros } = longest(limits, rate, now);
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, adapterId, maxCostMicros);
  if (overCap) return no(overCap);
  const size = productSize(provider, rate.product);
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

/** Why the provider a person picked for the thread makes no sandbox. */
export const pickedProblem = Effect.fn("ComputeAllowance.pickedProblem")(function* (
  store: Store,
  adapterId: ComputeAdapterId,
) {
  const adapter = (yield* store.adapters.get(adapterId))?.value;
  const problem: ComputeStartProblem =
    adapter?.draining && takesNew({ ...adapter, draining: false })
      ? { reason: "emptying" }
      : {
          reason: adapter && takesNew(adapter) ? "provider_asks" : "provider_off",
          ...(adapter && { adapterName: adapter.name }),
        };
  return problem;
});

type Next = {
  readonly adapter: ComputeAdapter;
  readonly plan: Pick<ComputeStartChoice, "maxCostMicros" | "ttlSeconds">;
};
export const choiceOf = ({
  adapter: { adapterId, provider, name },
  plan: { maxCostMicros, ttlSeconds },
}: Next): ComputeStartChoice => ({ adapterId, provider, name, maxCostMicros, ttlSeconds });

/** Where T3 may make one for the thread. A subagent keeps the rights it was made with. */
const rightsOf = Effect.fn("ComputeAllowance.rightsOf")(function* (
  { policy }: Pick<ControllerPorts, "policy">,
  threadId: ThreadId,
) {
  const authority = yield* policy
    .resolve({ kind: "thread", threadId }, threadId)
    .pipe(Effect.orElseSucceed(() => null));
  const rights = (authority?.grants ?? []).flatMap(({ issuer, scope }) =>
    issuer === "setting" && scope.kind === "create" ? [scope] : [],
  );
  return { authority, rights };
});

/** Where else than at `here` the thread could have one now. Only a person can choose it. */
export const otherChoices = Effect.fn("ComputeAllowance.otherChoices")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
  here: ComputeAdapterId | null,
) {
  const { rights } = yield* rightsOf(ports, threadId);
  const found = yield* readChoices(ports, rights);
  const others: ComputeStartChoice[] = [];
  for (const { adapter, rate } of found?.choices ?? []) {
    if (!found || adapter.adapterId === here) continue;
    const allowed = yield* allowance(ports.store, threadId, found.budget, adapter, rate);
    if ("plan" in allowed) others.push(choiceOf({ adapter, plan: allowed.plan }));
  }
  return others;
});

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  ports: Pick<ControllerPorts, "store" | "providers">,
  threadId: ThreadId,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
  /** Only there. */
  picked?: ComputeAdapterId | null,
) {
  const found = yield* readChoices(ports, rights);
  const budget = found?.budget ?? (picked ? (yield* ports.store.budget.get(1))?.value : undefined);
  if (!budget || (yield* Clock.currentTimeMillis) < budget.policy.startsAtMs) return null;
  const choices = (found?.choices ?? []).filter(
    ({ adapter }) => !picked || adapter.adapterId === picked,
  );
  if (!choices.length)
    return {
      problem: picked
        ? yield* pickedProblem(ports.store, picked)
        : ({ reason: "emptying" } satisfies ComputeStartProblem),
    };
  let first: ComputeStartProblem | null = null;
  for (const { adapter, rate } of choices) {
    const allowed = yield* allowance(ports.store, threadId, budget, adapter, rate);
    if ("plan" in allowed) return { adapter, rate, plan: allowed.plan };
    first ??= allowed.problem;
  }
  return first && { problem: first };
});

/** Where a thread whose sandbox ends goes on by itself, or why it can't. Null if nobody planned it. */
export const goesOn = Effect.fn("ComputeAllowance.goesOn")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
) {
  const picked = yield* pickedProvider(ports.store, threadId);
  const next = yield* nextSandbox(ports, threadId, undefined, picked);
  if (!next || ("problem" in next && next.problem.reason !== "no_room")) return next;
  const { authority, rights } = yield* rightsOf(ports, threadId);
  if (!authority) return null;
  if (rights.length) return yield* nextSandbox(ports, threadId, rights, picked);
  if (authority.interactionMode === "plan")
    return { problem: { reason: "interaction_mode" } as const };
  if (authority.runtimeMode !== "full-access")
    return { problem: { reason: "access_mode" } as const };
  return null;
});
