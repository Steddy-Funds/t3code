import {
  COMPUTE_MACHINE,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeCreateGrant,
  type ComputeFailure,
  type ComputeProvider,
  type ComputeResources,
  type ComputeStartProblem,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { currentBudget, monthAt, quotaUse } from "./Accounting.ts";
import { boatSize } from "./boat/BoatDriver.ts";
import type { ComputeLinkState } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { isUnasked, linkOfIssuer, taskParent, type Store } from "./Core.ts";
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

/** What a sandbox for the thread should have. */
export const wantedBy = (store: Store, threadId: ThreadId) =>
  Effect.map(taskParent(store, threadId), (parent) => (parent ? WANTED_FOR_TASK : WANTED));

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

export const isLinkAllowed = (
  ports: Pick<ControllerPorts, "store" | "linkName">,
  link: string,
) => Effect.map(linkState(ports, link), (state) => state === "allowed");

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
 * The cheapest product of each provider, in the order the user chose: of those `rights` name, or else of
 * those that may be used without asking. There are none while all of those are being emptied.
 */
export const readChoices = Effect.fn("ComputeAllowance.readChoices")(function* (
  { store, providers, isIdle, lent }: Choosing,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
  /** Without what linked machines lend. */
  ownOnly = false,
) {
  const budget = (yield* currentBudget(store))?.value;
  const choices = [];
  let emptying = false;
  const adapterIds = rights?.map((right) => right.adapterId) ?? budget?.policy.createWithoutAsking;
  for (const adapterId of new Set(adapterIds)) {
    const adapter = (yield* store.adapters.get(adapterId))?.value;
    const isMachine = adapter?.provider === COMPUTE_MACHINE;
    const [rate] = (
      isMachine
        ? [{ adapterId, product: COMPUTE_MACHINE, hourlyMicros: 0 }]
        : (budget?.policy.rates ?? [])
    )
      .filter(
        (rate) =>
          rate.adapterId === adapterId &&
          (rights?.some((r) => r.adapterId === adapterId && r.products.includes(rate.product)) ??
            true),
      )
      .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
    if (!adapter || !rate || (ownOnly && adapter.linkId !== null)) continue;
    if (takesNew(adapter)) choices.push({ adapter, rate });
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

/** What T3 would make now of the size that is wanted, or which limit is in the way. */
export const allowance = Effect.fn("ComputeAllowance.allowance")(function* (
  store: Store,
  asked: ComputeResources,
  budget: ComputeBudget,
  { provider, adapterId }: Pick<ComputeAdapter, "provider" | "adapterId">,
  { hourlyMicros, product }: ComputeBudget["policy"]["rates"][number],
) {
  // Its own server knows its limits, and answers with them.
  if (provider === COMPUTE_MACHINE)
    return { plan: { resources: asked, ttlSeconds: MAX_TTL_SECONDS, maxCostMicros: 0 } };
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
  const wanted = { ...asked, ...size };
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

/** The sandbox T3 would make for the thread now, or the first limit in the way. */
export const nextSandbox = Effect.fn("ComputeAllowance.nextSandbox")(function* (
  ports: Choosing,
  threadId: ThreadId,
  rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>,
) {
  const found = yield* readChoices(ports, rights);
  if (!found || (yield* Clock.currentTimeMillis) < found.budget.policy.startsAtMs) return null;
  if (!found.choices.length) return { problem: { reason: "emptying" } as const };
  const wanted = yield* wantedBy(ports.store, threadId);
  let first: ComputeStartProblem | null = null;
  for (const { adapter, rate } of found.choices) {
    const allowed = yield* allowance(ports.store, wanted, found.budget, adapter, rate);
    if ("plan" in allowed) return { adapter, rate, plan: allowed.plan };
    first ??= allowed.problem;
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
  const next = yield* nextSandbox(ports, threadId);
  if (!next || ("problem" in next && next.problem.reason !== "no_room")) return next;
  const authority = yield* ports.policy
    .resolve({ kind: "thread", threadId }, threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (!authority) return null;
  // A subagent keeps the rights it was made with, so it may lack one that others have.
  const rights = authority.grants.flatMap((grant) =>
    isUnasked(grant) && grant.scope.kind === "create" ? [grant.scope] : [],
  );
  if (rights.length) return yield* nextSandbox(ports, threadId, rights);
  if (authority.interactionMode === "plan")
    return { problem: { reason: "interaction_mode" } as const };
  if (authority.runtimeMode !== "full-access")
    return { problem: { reason: "access_mode" } as const };
  return null;
});
