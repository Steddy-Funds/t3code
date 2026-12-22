import {
  holdsSandboxSize,
  isRuntimeModeAbove,
  SANDBOX_SIZES,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeCreateGrant,
  type ComputeProvider,
  type ComputeStartProblem,
  type SandboxSize,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import { askedForDocker, taskParent, type Store } from "./Core.ts";
import { dimensions, LEAST, providerBudgets } from "./Placement.ts";
import { takesNew, type ControllerPorts } from "./Routing.ts";

type Rate = ComputeBudget["policy"]["rates"][number];
interface ComputeChoice {
  readonly adapter: ComputeAdapter;
  readonly rate: Rate;
  readonly smaller: Rate | null;
}

const GIB = 1024 ** 3;
/** For a thread that does one task for another, where its project names no size. */
const WANTED_FOR_TASK = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: 5 * GIB };
const MAX_TTL_SECONDS = 4 * 60 * 60;
/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

const holds = (provider: ComputeProvider, product: string, size: SandboxSize) => {
  const fixed = productSize(provider, product);
  return !fixed || holdsSandboxSize(fixed, size);
};

/** What T3 gives the sandboxes it makes for the thread. */
export const wantedFor = Effect.fn("ComputeAllowance.wantedFor")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  threadId: ThreadId,
) {
  const { docker, size } = yield* policy.projectSandbox(threadId);
  return {
    size,
    docker: docker || (yield* askedForDocker(store, threadId)),
    isTask: (yield* taskParent(store, threadId)) !== null,
  };
});

/**
 * The cheapest product of each provider that holds `size`, in the order the user chose: of those
 * `rights` name, or else of those that may be used without asking. There are none while all of those
 * are being emptied. Where none holds it, `allowance` says so. A smaller one that costs less comes with
 * it, as `smaller`, for a task.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers }: Pick<ControllerPorts, "store" | "providers">,
  size: SandboxSize = "standard",
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const budget = (yield* store.budget.get(1))?.value;
  const choices: ComputeChoice[] = [];
  let emptying = false;
  const adapterIds = rights?.map((right) => right.adapterId) ?? budget?.policy.createWithoutAsking;
  for (const adapterId of new Set(adapterIds)) {
    const adapter = (yield* store.adapters.get(adapterId))?.value;
    if (!adapter) continue;
    const holding = ({ product }: { product: string }) => holds(adapter.provider, product, size);
    const rates = (budget?.policy.rates ?? [])
      .filter(
        (rate) =>
          rate.adapterId === adapterId &&
          (rights?.some((r) => r.adapterId === adapterId && r.products.includes(rate.product)) ??
            true),
      )
      .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
    const [cheapest] = rates;
    if (!cheapest) continue;
    const rate = rates.find(holding) ?? cheapest;
    const smaller = rate.hourlyMicros > cheapest.hourlyMicros ? cheapest : null;
    if (takesNew(adapter)) choices.push({ adapter, rate, smaller });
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

/** What T3 would make of this product for the thread now, or which limit is in the way. */
const allowanceFor = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  threadId: ThreadId,
  asked: SandboxSize,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  { hourlyMicros, product }: Rate,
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
  const maxCostMicros = Math.ceil((hourlyMicros * ttlSeconds) / 3600);
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, adapterId, maxCostMicros);
  if (overCap) return no(overCap);
  const isTask = yield* taskParent(store, threadId);
  // A person chose this size so that the work fits, so a thread gets all of it or nothing.
  const whole = asked !== "standard" && !isTask;
  const size = productSize(provider, product);
  const wanted = {
    ...(asked === "standard" && isTask ? WANTED_FOR_TASK : SANDBOX_SIZES[asked]),
    ...size,
  };
  const least = { ...(whole ? wanted : LEAST), ...size };
  if (
    whole &&
    (!holds(provider, product, asked) || dimensions.some((key) => wanted[key] > limits.quota[key]))
  )
    return no({ reason: "size" });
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
 * What T3 would make at this provider for the thread now, or which limit is in the way. Where a
 * task's full size is too much, that is about the smaller one, so no room is made for the larger.
 */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  threadId: ThreadId,
  asked: SandboxSize,
  budget: ComputeBudget,
  { adapter, rate, smaller }: ComputeChoice,
) {
  const full = yield* allowanceFor(store, threadId, asked, budget, adapter, rate);
  if ("plan" in full) return { rate, plan: full.plan };
  const { reason } = full.problem;
  if (
    !smaller ||
    (reason !== "no_room" && reason !== "spending_cap") ||
    !(yield* taskParent(store, threadId))
  )
    return full;
  const less = yield* allowanceFor(store, threadId, asked, budget, adapter, smaller);
  return "plan" in less ? { rate: smaller, plan: less.plan } : less;
});

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const { store } = ports;
  const { size, docker } = yield* wantedFor(ports, threadId);
  const found = yield* readChoices(ports, size, rights);
  if (!found || (yield* Clock.currentTimeMillis) < found.budget.policy.startsAtMs) return null;
  if (!found.choices.length) return { problem: { reason: "emptying" } as const };
  let first: ComputeStartProblem | null = null;
  for (const choice of found.choices) {
    const allowed = yield* allowance(store, threadId, size, found.budget, choice);
    if ("plan" in allowed) return { adapter: choice.adapter, docker, ...allowed };
    first ??= allowed.problem;
  }
  return first && { problem: first };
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
  if (isRuntimeModeAbove("auto", authority.runtimeMode))
    return { problem: { reason: "access_mode" } as const };
  return null;
});

/** Why a thread that leaves its sandbox can't get another by itself. A lack of room passes. */
export type NoWayBack = "not_allowed" | "limits_ended" | "spending_cap";

export const noWayBack = Effect.fn("ComputeAllowance.noWayBack")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
): Effect.fn.Return<NoWayBack | null, Effect.Error<ReturnType<typeof goesOn>>> {
  const next = yield* goesOn(ports, threadId);
  if (!next) return "not_allowed";
  const reason = "problem" in next ? next.problem.reason : null;
  return reason === "limits_ended" || reason === "spending_cap" ? reason : null;
});
