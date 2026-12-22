import {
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
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { currentBudget, monthAt, quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import { askedForDocker, failure, pickedProvider, taskParent, type Store } from "./Core.ts";
import type { ProjectSandbox } from "./ComputePorts.ts";
import { FIRST_TTL_SECONDS, LEAST, MOST_OF_CAP, OWN_SIZE, SHARED_SIZES } from "./Limits.ts";
import { dimensions, mapResources, providerBudgets } from "./Placement.ts";
import { takesNew, transport, type ControllerPorts } from "./Routing.ts";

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

const firstPrice = ({ steps }: ComputeChoice) => steps[0]?.rate.hourlyMicros ?? 0;

/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** How many of a plan's starts of the day only people's own threads may use. */
const KEPT_STARTS = 100;
export const keptStarts = (policy: ControllerPorts["policy"], threadId: ThreadId) =>
  Effect.map(policy.isPersons(threadId), (persons) => (persons ? 0 : KEPT_STARTS));

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

type Size = Pick<ComputeResources, "cpuMillicores" | "memoryBytes">;
const holds = (size: Size, other: Size) =>
  size.cpuMillicores >= other.cpuMillicores && size.memoryBytes >= other.memoryBytes;

/** The cheapest product for each size, but none larger than the first, where T3 chose the sizes. */
const stepsFor = (
  provider: ComputeProvider,
  rates: ReadonlyArray<Rate>,
  { sizes, least }: Wanted,
) =>
  sizes.flatMap((size) => {
    const rate = rates.find(({ product }) => {
      const fixed = productSize(provider, product);
      return !fixed || (holds(fixed, size) && (least !== null || holds(sizes[0] ?? size, fixed)));
    });
    return rate ? [{ size, rate }] : [];
  });

interface Wanted {
  /** What to make, the best first. */
  readonly sizes: ReadonlyArray<ComputeResources>;
  /** Someone chose this size so that the work fits, so it gets all of it or nothing. */
  readonly least: ComputeResources | null;
}

/**
 * What T3 makes for a thread of a project. Only its own tasks join one with Docker, so that needs less
 * room. A task can do without the size its project asks for.
 */
export const sizesFor = ({ size, docker }: ProjectSandbox, isTask = false): Wanted => {
  if (size === "standard") return { sizes: docker ? [OWN_SIZE] : SHARED_SIZES, least: null };
  const chosen = SANDBOX_SIZES[size];
  if (!isTask) return { sizes: [chosen], least: chosen };
  const smaller = SHARED_SIZES.filter((one) => one.cpuMillicores < chosen.cpuMillicores);
  return { sizes: [chosen, ...smaller], least: null };
};

/** What T3 gives the sandboxes it makes for the thread. */
export const wantedFor = Effect.fn("ComputeAllowance.wantedFor")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  threadId: ThreadId,
) {
  const project = yield* policy.projectSandbox(threadId);
  const docker = project.docker || (yield* askedForDocker(store, threadId));
  const isTask = (yield* taskParent(store, threadId)) !== null;
  return {
    docker,
    ...sizesFor({ size: project.size, docker }, isTask),
    chosen: project.size !== "standard",
  };
});

/**
 * What to try at each provider, in the order the user chose: of those `rights` name, or else of those
 * that may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers }: Pick<ControllerPorts, "store" | "providers">,
  { sizes, least }: Wanted = { sizes: SHARED_SIZES, least: null },
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const budget = (yield* currentBudget(store))?.value;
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
    const steps = stepsFor(adapter.provider, rates, { sizes, least });
    // Where only larger ones have a price, it is the cheapest of those.
    if (!steps.length) steps.push({ size: least ?? OWN_SIZE, rate: cheapest });
    if (takesNew(adapter)) choices.push({ adapter, steps });
    else emptying ||= takesNew({ ...adapter, draining: false });
  }
  if (!budget || !(choices.length || emptying)) return null;
  const order = providerBudgets(
    budget,
    (yield* store.adapters.all()).map((row) => row.value),
  ).map((one) => one.adapterId);
  choices.sort((a, b) => order.indexOf(a.adapter.adapterId) - order.indexOf(b.adapter.adapterId));
  if (budget.strategy === "cheapest") choices.sort((a, b) => firstPrice(a) - firstPrice(b));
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

/** How long a sandbox made now runs at first, and what it costs until then. */
export const longest = (
  {
    policy: { maxTtlSeconds, endsAtMs },
    monthlyFromMs,
  }: Pick<ComputeBudget, "policy" | "monthlyFromMs">,
  { hourlyMicros }: Rate,
  now: number,
) => {
  const ttlSeconds = Math.min(
    FIRST_TTL_SECONDS,
    maxTtlSeconds,
    // What runs on after a month counts in the next one.
    monthlyFromMs === undefined
      ? Math.floor((endsAtMs - now) / 1000) - SPARE_SECONDS
      : FIRST_TTL_SECONDS,
  );
  return { ttlSeconds, maxCostMicros: Math.ceil((hourlyMicros * ttlSeconds) / 3600) };
};

/** What T3 would make of this product now, or which limit is in the way. */
const allowanceFor = Effect.fn("ComputeAllowance.allowanceFor")(function* (
  store: Store,
  { size, least: whole }: { readonly size: ComputeResources } & Pick<Wanted, "least">,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  rate: Rate,
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const { ttlSeconds, maxCostMicros } = longest(budget, rate, now);
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, adapterId, maxCostMicros);
  if (overCap) return no(overCap);
  const fixed = productSize(provider, rate.product);
  const wanted = { ...size, ...fixed };
  const least = { ...(whole ? wanted : LEAST), ...fixed };
  if (
    whole &&
    ((fixed && !holds(fixed, whole)) || dimensions.some((key) => wanted[key] > limits.quota[key]))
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
  const beside = mapResources((key) => limits.quota[key] - inUse[key] - resources[key]);
  const own = budget.providers?.find((one) => one.adapterId === adapterId);
  const left = Math.min(
    limits.capMicros - budget.reservedMicros - budget.committedMicros,
    (own?.capMicros ?? Infinity) - (own?.usedMicros ?? 0),
  );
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
  { least }: Pick<Wanted, "least">,
  budget: ComputeBudget,
  { adapter, steps }: ComputeChoice,
) {
  let problem: ComputeStartProblem = { reason: "other" };
  let made: { readonly rate: Rate; readonly plan: Plan } | null = null;
  for (const { size, rate } of steps) {
    const allowed = yield* allowanceFor(store, { size, least }, budget, adapter, rate);
    if ("problem" in allowed) {
      problem = allowed.problem;
      continue;
    }
    made = { rate, plan: allowed.plan };
    if (allowed.leavesEnough) break;
  }
  return made ?? { problem };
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
  const wanted = yield* wantedFor(ports, threadId);
  const found = yield* readChoices(ports, wanted, rights);
  const others: ComputeStartChoice[] = [];
  for (const choice of found?.choices ?? []) {
    const { adapter } = choice;
    if (!found || adapter.adapterId === here) continue;
    const allowed = yield* allowance(ports.store, wanted, found.budget, choice);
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
  {
    rights,
    picked,
    against,
    alone,
    needed,
  }: {
    readonly rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>;
    /** Only there. */
    readonly picked?: ComputeAdapterId | null | undefined;
    /** Asks the provider, which takes a moment. Without it, a plan that has no start is not seen. */
    readonly against?: (adapter: ComputeAdapter) => Effect.Effect<ComputeStartProblem | null>;
    /** T3 sends no other thread there, so it needs no room for one. */
    readonly alone?: true;
    /** It has at least this, or none is made. */
    readonly needed?: ComputeResources | undefined;
  } = {},
) {
  const { store } = ports;
  const { docker, chosen, ...wanted } = yield* wantedFor(ports, threadId);
  const own = { ...wanted, sizes: alone && !chosen ? [OWN_SIZE] : wanted.sizes };
  const atLeast = (size?: ComputeResources | null) =>
    needed ? mapResources((key) => Math.max(size?.[key] ?? 0, needed[key])) : null;
  const asked = {
    sizes: own.sizes.map((size) => atLeast(size) ?? size),
    least: atLeast(own.least) ?? own.least,
  };
  const found = yield* readChoices(ports, asked, rights);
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
    const allowed = yield* allowance(store, asked, budget, choice);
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
  const next = yield* nextSandbox(ports, threadId, { picked });
  if (!next || ("problem" in next && next.problem.reason !== "no_room")) return next;
  const { authority, rights } = yield* rightsOf(ports, threadId);
  if (!authority) return null;
  if (rights.length) return yield* nextSandbox(ports, threadId, { rights, picked });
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
