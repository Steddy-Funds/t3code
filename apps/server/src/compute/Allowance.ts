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
  taskParent,
  type Store,
} from "./Core.ts";
import { FIRST_TTL_SECONDS, LEAST, OWN_SIZE, SHARED_SIZE } from "./Limits.ts";
import { dimensions, providerBudgets } from "./Placement.ts";
import { takesNew, transport, type ControllerPorts } from "./Routing.ts";

type Rate = ComputeBudget["policy"]["rates"][number];
interface ComputeChoice {
  readonly adapter: ComputeAdapter;
  readonly rate: Rate;
  readonly smaller: Rate | null;
}

/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

/** How many of a plan's starts of the day only people's own threads may use. */
const KEPT_STARTS = 100;
export const keptStarts = (policy: ControllerPorts["policy"], threadId: ThreadId) =>
  Effect.map(policy.isPersons(threadId), (persons) => (persons ? 0 : KEPT_STARTS));

/** What a sandbox of this product has whatever is asked for, where its provider fixes the size. */
export const productSize = (provider: ComputeProvider, product: string) =>
  provider === "boat" ? boatSize(product) : null;

const holds = (provider: ComputeProvider, { product }: Rate, size: ComputeResources) => {
  const fixed = productSize(provider, product);
  return (
    !fixed || (fixed.cpuMillicores >= size.cpuMillicores && fixed.memoryBytes >= size.memoryBytes)
  );
};

/** What T3 makes for a project. Only its own tasks join one with Docker, so that needs less room. */
export const sizeFor = ({ size, docker }: ProjectSandbox): ComputeResources =>
  size === "standard" ? (docker ? OWN_SIZE : SHARED_SIZE) : SANDBOX_SIZES[size];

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
    size: sizeFor({ size: project.size, docker }),
    /** A person chose the size so that the work fits, so a thread gets all of it or nothing. */
    whole: project.size !== "standard" && !isTask,
    chosen: project.size !== "standard",
  };
});
type Wanted = Pick<Effect.Success<ReturnType<typeof wantedFor>>, "size" | "whole">;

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
 * The cheapest product of each provider that holds `size`, or else its cheapest, in the order the
 * user chose: of those `rights` name, or else of those that may be used without asking. There are none
 * while all of those are being emptied. A smaller one that costs less comes with it.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers, isIdle, lent }: Choosing,
  size: ComputeResources = SHARED_SIZE,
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
    const rate = rates.find((one) => holds(adapter.provider, one, size)) ?? cheapest;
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
  const { strategy = "order" } = budget;
  if (strategy === "order" || choices.length < 2) return { budget, choices };
  const compared = yield* Effect.forEach(
    choices,
    Effect.fnUntraced(function* (choice) {
      const { adapter, rate } = choice;
      if (adapter.provider === COMPUTE_MACHINE)
        return { choice, ...(yield* compareLent({ lent }, adapter)) };
      return {
        choice,
        hourlyMicros: rate.hourlyMicros,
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
  if (product === COMPUTE_MACHINE) return { ttlSeconds: FIRST_TTL_SECONDS, maxCostMicros: 0 };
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
  { size, whole }: Wanted,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  rate: Rate,
) {
  const { policy: limits } = budget;
  const no = (problem: ComputeStartProblem) => ({ problem });
  const now = yield* Clock.currentTimeMillis;
  const { ttlSeconds, maxCostMicros } = longest(budget, rate, now);
  if (provider === COMPUTE_MACHINE)
    return { plan: { resources: size, ttlSeconds, maxCostMicros }, roomBeside: true };
  if (ttlSeconds < 60) return no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
  // Before the room, because no room that is made helps against it.
  const overCap = capProblem(budget, adapterId, maxCostMicros);
  if (overCap) return no(overCap);
  const fixed = productSize(provider, rate.product);
  const wanted = { ...size, ...fixed };
  const least = { ...(whole ? wanted : LEAST), ...fixed };
  if (
    whole &&
    (!holds(provider, rate, size) || dimensions.some((key) => wanted[key] > limits.quota[key]))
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
  const roomBeside = (["cpuMillicores", "memoryBytes"] as const).every(
    (key) => limits.quota[key] - inUse[key] - resources[key] >= OWN_SIZE[key],
  );
  return { plan: { resources, ttlSeconds, maxCostMicros }, roomBeside };
});

/**
 * What T3 would make at this provider now, or which limit is in the way. Where the limits don't
 * allow the full size, that is about the smaller one, so no room is made for the larger. T3's own
 * choice of `SHARED_SIZE` is also smaller where it would leave no room for another project. A size
 * that a person chose is taken whole, but for a task.
 */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  { size, whole }: Wanted,
  budget: ComputeBudget,
  { adapter, rate, smaller }: ComputeChoice,
) {
  const full = yield* allowanceFor(store, { size, whole }, budget, adapter, rate);
  const made = "plan" in full ? { rate, plan: full.plan } : full;
  const isOwnChoice = size === SHARED_SIZE;
  if (whole || ("plan" in full ? full.roomBeside || !isOwnChoice : !smaller)) return made;
  const lessRate = smaller ?? rate;
  const less = yield* allowanceFor(
    store,
    { size: isOwnChoice ? OWN_SIZE : size, whole },
    budget,
    adapter,
    lessRate,
  );
  if ("plan" in less) return { rate: lessRate, plan: less.plan };
  return "plan" in made ? made : less;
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
  const found = yield* readChoices(ports, wanted.size, rights);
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
 * can't be told, as for Boat on a linked machine, which only says so when asked for a start. One that
 * lends its providers says when none of them has a start left.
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
  ports: Choosing & Pick<ControllerPorts, "policy">,
  threadId: ThreadId,
  {
    rights,
    picked,
    against,
    alone,
  }: {
    readonly rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>;
    /** Only there. */
    readonly picked?: ComputeAdapterId | null | undefined;
    /** Asks the provider, which takes a moment. Without it, a plan that has no start is not seen. */
    readonly against?: (adapter: ComputeAdapter) => Effect.Effect<ComputeStartProblem | null>;
    /** T3 sends no other thread there, so it needs no room for one. */
    readonly alone?: true;
  } = {},
) {
  const { store } = ports;
  const { docker, chosen, ...wanted } = yield* wantedFor(ports, threadId);
  const size = alone && !chosen ? OWN_SIZE : wanted.size;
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
    const allowed = yield* allowance(store, { ...wanted, size }, budget, choice);
    const problem = "plan" in allowed ? against && (yield* against(adapter)) : allowed.problem;
    if ("plan" in allowed && !problem) return { adapter, docker, ...allowed };
    first ??= problem ?? null;
  }
  return first && { problem: first };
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
