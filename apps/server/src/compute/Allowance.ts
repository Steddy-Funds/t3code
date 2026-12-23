import {
  COMPUTE_MACHINE,
  isRuntimeModeAbove,
  SANDBOX_SIZES,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeCreateGrant,
  type ComputeFailure,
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
import type { ComputeLinkState, ProjectSandbox } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  askedForDocker,
  failure,
  isUnasked,
  linkOfIssuer,
  pickedProvider,
  publicResult,
  taskParent,
  type Store,
} from "./Core.ts";
import {
  FIRST_TTL_SECONDS,
  LEAST,
  MOST_OF_CAP,
  OWN_SIZE,
  SHARED_SIZES,
  SHARING,
} from "./Limits.ts";
import { dimensions, mapResources, providerBudgets } from "./Placement.ts";
import { takesNew, transport, type ControllerPorts } from "./Routing.ts";
import type { KeptStarts, NoStarts } from "./SandboxProvider.ts";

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
  readonly runsOn: boolean;
}

const firstPrice = ({ steps }: ComputeChoice) => steps[0]?.rate.hourlyMicros ?? 0;

/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

type Size = Pick<ComputeResources, "cpuMillicores" | "memoryBytes">;
export const holds = (size: Size, other: Size) =>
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
  if (size === "standard")
    return { sizes: docker || !SHARING.on ? [OWN_SIZE] : SHARED_SIZES, least: null };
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

/** The same with at least what is `needed`, or none is made. */
export const atLeast = <A extends Wanted>(wanted: A, needed: ComputeResources | undefined): A => {
  if (!needed) return wanted;
  const raise = (size?: ComputeResources | null) =>
    mapResources((key) => Math.max(size?.[key] ?? 0, needed[key]));
  return { ...wanted, sizes: wanted.sizes.map(raise), least: raise(wanted.least) };
};

type Choosing = Pick<ControllerPorts, "store" | "providers" | "isIdle" | "lent">;

/** Whether an administrator lets a linked machine use this one's providers, while its link holds. */
export const linkState = Effect.fn("ComputeAllowance.linkState")(function* (
  { store, linkName }: Pick<ControllerPorts, "store" | "linkName">,
  link: string,
): Effect.fn.Return<ComputeLinkState, ComputeFailure | ComputeStoreError> {
  if ((yield* linkName(link)) === null) return "ended";
  const links = (yield* currentBudget(store))?.value.links ?? [];
  return links.includes(link) ? "allowed" : "not_allowed";
});

export const isLinkAllowed = (ports: Pick<ControllerPorts, "store" | "linkName">, link: string) =>
  Effect.map(linkState(ports, link), (state) => state === "allowed");

/** How the providers compare that a linked machine lends. One that doesn't answer comes last. */
const compareLent = Effect.fnUntraced(function* (
  { lent }: Pick<ControllerPorts, "lent">,
  adapter: ComputeAdapter,
) {
  const answer = yield* lent(adapter);
  const usable = (answer?.allowed ? answer.providers : []).filter(
    ({ enabled, state }) => enabled && state === "ready",
  );
  return {
    hourlyMicros: Math.min(Number.MAX_SAFE_INTEGER, ...usable.map((one) => one.hourlyMicros)),
    room: usable.reduce((sum, one) => sum + one.room, 0),
    idle: usable.some((one) => one.idle && one.room > 0),
  };
});

/**
 * What to try at each provider, in the order the user chose: of those `rights` name, or else of those
 * that may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers, isIdle, lent }: Choosing,
  { sizes, least }: Wanted = { sizes: SHARED_SIZES, least: null },
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
  /** Without what linked machines lend. */
  ownOnly = false,
) {
  const budget = (yield* currentBudget(store))?.value;
  const choices: ComputeChoice[] = [];
  let emptying = false;
  const adapterIds = rights?.map((right) => right.adapterId) ?? budget?.policy.createWithoutAsking;
  for (const adapterId of new Set(adapterIds)) {
    const adapter = (yield* store.adapters.get(adapterId))?.value;
    const known =
      adapter?.provider === COMPUTE_MACHINE
        ? [{ adapterId, product: COMPUTE_MACHINE, hourlyMicros: 0 }]
        : (budget?.policy.rates ?? []);
    const rates = known
      .filter(
        (rate) =>
          rate.adapterId === adapterId &&
          (rights?.some((r) => r.adapterId === adapterId && r.products.includes(rate.product)) ??
            true),
      )
      .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
    const [cheapest] = rates;
    if (!adapter || !cheapest || (ownOnly && adapter.linkId !== null)) continue;
    // A machine that lends its own goes down to the smaller ones itself, but to none below `least`.
    const asked =
      adapter.provider !== COMPUTE_MACHINE ? sizes : least ? [least] : sizes.slice(0, 1);
    const steps = stepsFor(adapter.provider, rates, { sizes: asked, least });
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
  const { strategy = "order" } = budget;
  if (strategy === "order" || choices.length < 2) return { budget, choices };
  const compared = yield* Effect.forEach(
    choices,
    Effect.fnUntraced(function* (choice) {
      const { adapter } = choice;
      if (adapter.provider === COMPUTE_MACHINE)
        return { choice, ...(yield* compareLent({ lent }, adapter)) };
      return {
        choice,
        hourlyMicros: firstPrice(choice),
        room: strategy === "room" ? yield* providers.room(adapter.adapterId) : 0,
        // Only Docker's sandboxes run on a person's own machine.
        idle:
          strategy === "idle" &&
          adapter.provider === "sbx" &&
          (yield* isIdle(adapter.environmentId)),
      };
    }),
    { concurrency: 8 },
  );
  compared.sort((a, b) =>
    strategy === "cheapest"
      ? a.hourlyMicros - b.hourlyMicros
      : strategy === "room"
        ? b.room - a.room
        : Number(b.idle) - Number(a.idle),
  );
  return { budget, choices: compared.map(({ choice }) => choice) };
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

/** The most that a start there may cost beyond the plan. */
export const mostForStart = ({ providers }: ComputeBudget, adapterId: ComputeAdapterId) =>
  providers?.find((one) => one.adapterId === adapterId)?.extraStarts?.maxMicros;

const KEPT_STARTS = 100;
/** The plan's starts that the thread has to leave for people's own, and what one of those may cost. */
export const keptStarts = Effect.fn("ComputeAllowance.keptStarts")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  threadId: ThreadId,
  adapterId: ComputeAdapterId,
): Effect.fn.Return<KeptStarts, ComputeFailure | ComputeStoreError> {
  if (yield* policy.isPersons(threadId)) return {};
  const budget = (yield* currentBudget(store))?.value;
  const micros = budget && mostForStart(budget, adapterId);
  if (micros === undefined) return { keepStarts: KEPT_STARTS };
  const paid = yield* limitExtraStart(store, adapterId, { extraStart: { micros } });
  const paidStartMicros = priceOf(paid);
  return { keepStarts: KEPT_STARTS, ...(paidStartMicros && { paidStartMicros }) };
});

/** How long a sandbox made now runs at first, and what it costs until then. */
export const longest = (
  {
    policy: { maxTtlSeconds, endsAtMs },
    monthlyFromMs,
  }: Pick<ComputeBudget, "policy" | "monthlyFromMs">,
  { hourlyMicros, product }: Rate,
  now: number,
) => {
  // Its own server knows its limits, and answers with them.
  if (product === COMPUTE_MACHINE)
    return { ttlSeconds: FIRST_TTL_SECONDS, maxCostMicros: 0, runsOn: false };
  const ttlSeconds = Math.min(
    FIRST_TTL_SECONDS,
    maxTtlSeconds,
    // What runs on after a month counts in the next one.
    monthlyFromMs === undefined
      ? Math.floor((endsAtMs - now) / 1000) - SPARE_SECONDS
      : FIRST_TTL_SECONDS,
  );
  // Only the first hours keep it that short, so that it gets more while it is in use.
  const runsOn = ttlSeconds === FIRST_TTL_SECONDS && maxTtlSeconds > ttlSeconds;
  return { ttlSeconds, maxCostMicros: Math.ceil((hourlyMicros * ttlSeconds) / 3600), runsOn };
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
  const { ttlSeconds, maxCostMicros, runsOn } = longest(budget, rate, now);
  if (provider === COMPUTE_MACHINE)
    return { plan: { resources: size, ttlSeconds, maxCostMicros, runsOn }, leavesEnough: true };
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
    plan: { resources, ttlSeconds, maxCostMicros, runsOn },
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
    readonly runsOn: boolean;
  };
  readonly maxStartMicros?: number | undefined;
};
export const choiceOf = ({
  adapter: { adapterId, provider, name },
  plan: { maxCostMicros, ttlSeconds, resources, runsOn },
  maxStartMicros,
}: Next): ComputeStartChoice => ({
  adapterId,
  provider,
  name,
  maxCostMicros,
  ttlSeconds,
  ...(runsOn && { runsOn }),
  ...(maxStartMicros && { maxStartMicros }),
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
  const rights = (authority?.grants ?? []).flatMap((grant) =>
    isUnasked(grant) && grant.scope.kind === "create" ? [grant.scope] : [],
  );
  return { authority, rights };
});

/** Where else than at `here` the thread could have one now. Only a person can choose it. */
export const otherChoices = Effect.fn("ComputeAllowance.otherChoices")(function* (
  ports: Choosing & Pick<ControllerPorts, "policy">,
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
    if (!("plan" in allowed)) continue;
    const maxStartMicros = mostForStart(found.budget, adapter.adapterId);
    others.push(choiceOf({ adapter, plan: allowed.plan, maxStartMicros }));
  }
  return others;
});

/**
 * What the provider's plan has against a start for the thread now, null if nothing. One that can be
 * paid for has a `priceOf`. Fails when that can't be told, as for Boat on a linked machine, which only
 * says so when asked for a start. One that lends its providers says when none of them has one left.
 */
export const startProblem = Effect.fn("ComputeAllowance.startProblem")(
  function* (ports: ControllerPorts, threadId: ThreadId, adapter: ComputeAdapter) {
    const { adapterId, environmentId, provider } = adapter;
    if (environmentId !== ports.environmentId) {
      yield* transport(ports, environmentId).enrolled(environmentId, adapterId);
      if (provider === COMPUTE_MACHINE) {
        const lends = (yield* ports.lent(adapter))?.providers.filter(({ enabled }) => enabled);
        if (lends?.length && lends.every(({ state }) => state === "no_starts")) {
          const used: ComputeStartProblem = { reason: "no_starts" };
          return used;
        }
      }
      if (provider !== "sbx") return yield* failure("unavailable", "provider");
      return null;
    }
    const kept = yield* keptStarts(ports, threadId, adapterId).pipe(publicResult);
    const none = yield* ports.providers.noStarts(adapterId, kept);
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
  ports: Choosing & Pick<ControllerPorts, "policy">,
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
  const { docker, chosen, sizes, least } = yield* wantedFor(ports, threadId);
  const asked = atLeast({ sizes: alone && !chosen ? [OWN_SIZE] : sizes, least }, needed);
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
  const paid = [];
  for (const choice of choices) {
    const { adapter } = choice;
    const allowed = yield* allowance(store, asked, budget, choice);
    const problem = "plan" in allowed ? against && (yield* against(adapter)) : allowed.problem;
    if ("plan" in allowed) {
      const maxStartMicros = mostForStart(budget, adapter.adapterId);
      const next = { adapter, docker, ...allowed, ...(maxStartMicros && { maxStartMicros }) };
      if (!problem) return { ...next, startMicros: undefined };
      const startMicros = priceOf(problem);
      if (startMicros !== undefined) {
        const costMicros = allowed.plan.maxCostMicros + startMicros;
        const overCap = capProblem(budget, adapter.adapterId, costMicros);
        if (overCap) first ??= overCap;
        else paid.push({ ...next, startMicros });
        continue;
      }
    }
    first ??= problem ?? null;
  }
  return paid[0] ?? (first && { problem: first });
});

/** What a thread that came over a link may create, or undefined for any other thread. */
export const linkRights = Effect.fn("ComputeAllowance.linkRights")(function* (
  { policy }: Pick<ControllerPorts, "policy">,
  threadId: ThreadId,
) {
  const { grants } = yield* policy.resolve({ kind: "thread", threadId }, threadId);
  const rights = grants.flatMap((grant) =>
    linkOfIssuer(grant) !== null && grant.scope.kind === "create" ? [grant.scope] : [],
  );
  return rights.length ? rights : undefined;
});

/** Where a thread whose sandbox ends goes on by itself, or why it can't. Null if nobody planned it. */
export const goesOn = Effect.fn("ComputeAllowance.goesOn")(function* (
  ports: Choosing & Pick<ControllerPorts, "policy">,
  threadId: ThreadId,
) {
  const picked = yield* pickedProvider(ports.store, threadId);
  const linked = yield* linkRights(ports, threadId).pipe(Effect.orElseSucceed(() => undefined));
  const next = yield* nextSandbox(ports, threadId, { ...(linked && { rights: linked }), picked });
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
  ports: Choosing & Pick<ControllerPorts, "policy">,
  threadId: ThreadId,
): Effect.fn.Return<NoWayBack | null, Effect.Error<ReturnType<typeof goesOn>>> {
  const next = yield* goesOn(ports, threadId);
  if (!next) return "not_allowed";
  const why = "problem" in next ? next.problem?.reason : undefined;
  return LASTS.find((reason) => reason === why) ?? null;
});
