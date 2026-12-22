import {
  holdsSandboxSize,
  isRuntimeModeAbove,
  SANDBOX_SIZES,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeCreateGrant,
  type ComputeProvider,
  type ComputeResources,
  type ComputeStartChoice,
  type ComputeStartProblem,
  type SandboxSize,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { currentBudget, monthAt, quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import { askedForDocker, failure, pickedProvider, taskParent, type Store } from "./Core.ts";
import { dimensions, LEAST, providerBudgets } from "./Placement.ts";
import { takesNew, transport, type ControllerPorts } from "./Routing.ts";

type Rate = ComputeBudget["policy"]["rates"][number];
interface ComputeChoice {
  readonly adapter: ComputeAdapter;
  readonly rate: Rate;
  readonly smaller: Rate | null;
}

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
  const budget = (yield* currentBudget(store))?.value;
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

/** How long a sandbox made now runs at most, and what it costs until then. */
export const longest = (
  {
    policy: { maxTtlSeconds, endsAtMs },
    monthlyFromMs,
  }: Pick<ComputeBudget, "policy" | "monthlyFromMs">,
  { hourlyMicros }: Rate,
  now: number,
) => {
  const ttlSeconds = Math.min(
    MAX_TTL_SECONDS,
    maxTtlSeconds,
    // What runs on after a month counts in the next one.
    monthlyFromMs === undefined
      ? Math.floor((endsAtMs - now) / 1000) - SPARE_SECONDS
      : MAX_TTL_SECONDS,
  );
  return { ttlSeconds, maxCostMicros: Math.ceil((hourlyMicros * ttlSeconds) / 3600) };
};

/** What T3 would make of this product for the thread now, or which limit is in the way. */
const allowanceFor = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  threadId: ThreadId,
  asked: SandboxSize,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  rate: Rate,
  /** It has this too, of a product that can hold it. */
  needed?: ComputeResources,
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const { ttlSeconds, maxCostMicros } = longest(budget, rate, now);
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, adapterId, maxCostMicros);
  if (overCap) return no(overCap);
  const isTask = yield* taskParent(store, threadId);
  // A person chose this size so that the work fits, so a thread gets all of it or nothing.
  const whole = asked !== "standard" && !isTask;
  const size = productSize(provider, rate.product);
  const wanted = { ...SANDBOX_SIZES[asked], ...size };
  const least = { ...(whole ? wanted : LEAST), ...size };
  for (const key of needed ? dimensions : []) {
    wanted[key] = Math.max(wanted[key], needed?.[key] ?? 0);
    least[key] = Math.max(least[key], needed?.[key] ?? 0);
  }
  if (
    whole &&
    (!holds(provider, rate.product, asked) ||
      dimensions.some((key) => wanted[key] > limits.quota[key]))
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
  needed?: ComputeResources,
) {
  const full = yield* allowanceFor(store, threadId, asked, budget, adapter, rate, needed);
  if ("plan" in full) return { rate, plan: full.plan };
  const { reason } = full.problem;
  if (
    !smaller ||
    (reason !== "no_room" && reason !== "spending_cap") ||
    !(yield* taskParent(store, threadId))
  )
    return full;
  const less = yield* allowanceFor(store, threadId, asked, budget, adapter, smaller, needed);
  return "plan" in less ? { rate: smaller, plan: less.plan } : less;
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
  readonly plan: Pick<ComputeStartChoice, "maxCostMicros" | "ttlSeconds"> & {
    readonly resources: ComputeStartChoice["size"];
  };
};
export const choiceOf = ({
  adapter: { adapterId, provider, name },
  plan: { maxCostMicros, ttlSeconds, resources },
}: Next): ComputeStartChoice => ({
  adapterId,
  provider,
  name,
  maxCostMicros,
  ttlSeconds,
  ...(resources && {
    size: { cpuMillicores: resources.cpuMillicores, memoryBytes: resources.memoryBytes },
  }),
});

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
  const { size } = yield* wantedFor(ports, threadId);
  const found = yield* readChoices(ports, size, rights);
  const others: ComputeStartChoice[] = [];
  for (const choice of found?.choices ?? []) {
    const { adapter } = choice;
    if (!found || adapter.adapterId === here) continue;
    const allowed = yield* allowance(ports.store, threadId, size, found.budget, choice);
    if ("plan" in allowed) others.push(choiceOf({ adapter, plan: allowed.plan }));
  }
  return others;
});

/**
 * What the provider's plan has against a start for the thread now, null if nothing. Fails when that
 * can't be told, as for Boat on a linked machine, which only says so when asked for a start.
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
    const problem: ComputeStartProblem | null = none && { reason: "no_starts", ...none };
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
      onSuccess: (problem) => problem === null,
      onFailure: ({ code, reason }) =>
        adapter.provider !== "sbx" &&
        code === "unavailable" &&
        (reason === "provider" || reason === "quota"),
    }),
  );

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
  /** Only there. */
  picked?: ComputeAdapterId | null,
  /** Asks the provider, which takes a moment. Without it, a plan that has no start is not seen. */
  against?: (adapter: ComputeAdapter) => Effect.Effect<ComputeStartProblem | null>,
  needed?: ComputeResources,
) {
  const { store } = ports;
  const { size, docker } = yield* wantedFor(ports, threadId);
  const found = yield* readChoices(ports, size, rights);
  const budget = found?.budget ?? (picked ? (yield* currentBudget(store))?.value : undefined);
  if (!budget || (yield* Clock.currentTimeMillis) < budget.policy.startsAtMs) return null;
  const choices = (found?.choices ?? []).filter(
    ({ adapter }) => !picked || adapter.adapterId === picked,
  );
  if (!choices.length)
    return {
      problem: picked
        ? yield* pickedProblem(store, picked)
        : ({ reason: "emptying" } satisfies ComputeStartProblem),
    };
  let first: ComputeStartProblem | null = null;
  for (const choice of choices) {
    const { adapter } = choice;
    const allowed = yield* allowance(store, threadId, size, budget, choice, needed);
    const problem = "plan" in allowed ? against && (yield* against(adapter)) : allowed.problem;
    if ("plan" in allowed && !problem) return { adapter, docker, ...allowed };
    first ??= problem ?? null;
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
  if (isRuntimeModeAbove("auto", authority.runtimeMode))
    return { problem: { reason: "access_mode" } as const };
  return null;
});

/** Why a thread that leaves its sandbox can't get another by itself. A lack of room passes. */
const LASTS = [
  "limits_ended",
  "spending_cap",
  "size",
  "provider_off",
  "provider_asks",
] satisfies ReadonlyArray<ComputeStartProblem["reason"]>;
export type NoWayBack = "not_allowed" | (typeof LASTS)[number];

export const noWayBack = Effect.fn("ComputeAllowance.noWayBack")(function* (
  ports: Pick<ControllerPorts, "store" | "providers" | "policy">,
  threadId: ThreadId,
): Effect.fn.Return<NoWayBack | null, Effect.Error<ReturnType<typeof goesOn>>> {
  const next = yield* goesOn(ports, threadId);
  if (!next) return "not_allowed";
  const why = "problem" in next ? next.problem?.reason : undefined;
  return LASTS.find((reason) => reason === why) ?? null;
});
