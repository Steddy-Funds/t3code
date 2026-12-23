import {
  COMPUTE_MACHINE,
  type ComputeFailure,
  computeReuseIsIncluded,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBindingStatus,
  type ComputeBudget,
  type ComputeCreateInput,
  type ComputeEligibility,
  type ComputeEligibleTarget,
  type ComputeHold,
  type ComputeInventory,
  type ComputeInventoryItem,
  type ComputeJob,
  type ComputeResourceRequest,
  type ComputeResources,
  type ComputeSample,
  type ComputeSandboxes,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Struct from "effect/Struct";

import type { ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeQuote } from "./ComputeReceipt.ts";
import { admits, failure, isFailure, isShared, sameTarget } from "./Core.ts";
import { AVERAGE_OVER, LEAST } from "./Limits.ts";

const maxAgeMs = 90_000;
export const dimensions = ["cpuMillicores", "memoryBytes", "diskBytes"] as const;

export function mapResources(select: (key: keyof ComputeResources) => number): ComputeResources {
  return {
    cpuMillicores: select("cpuMillicores"),
    memoryBytes: select("memoryBytes"),
    diskBytes: select("diskBytes"),
  };
}

function sumHolds(holds: readonly ComputeHold[]) {
  return mapResources((k) => holds.reduce((sum, h) => sum + h.resources[k], 0));
}

/**
 * What a job without a reservation may use: the sandbox, minus what other threads reserved. An
 * exclusive reservation that let the job in is its own or its parent's.
 */
export function unreserved(
  total: ComputeResources,
  holds: readonly ComputeHold[],
  threadId: ThreadId,
) {
  const others = sumHolds(holds.filter((h) => h.threadId !== threadId && h.kind !== "exclusive"));
  return mapResources((k) => total[k] - others[k]);
}

/** Nothing runs in this generation of the sandbox any more, and nothing will again. */
export function hasEnded(
  target: ComputeSandboxTarget,
  { generation }: ComputeTargetRef,
  now: number,
) {
  return (
    target.generation > generation ||
    target.status === "stopped" ||
    target.status === "deleted" ||
    target.connection === "lost" ||
    (target.expiresAtMs !== null && target.expiresAtMs <= now)
  );
}

/** T3 gave it up because it no longer answered. Unlike one that ended, it may still run. */
export const isGivenUp = (
  target: ComputeSandboxTarget,
  now: number,
): target is ComputeSandboxTarget & { silentSinceMs: number } =>
  target.status === "running" &&
  target.connection === "lost" &&
  target.silentSinceMs !== undefined &&
  (target.expiresAtMs === null || target.expiresAtMs > now);

export function connectionOf(
  target: ComputeSandboxTarget | undefined,
  bound: ComputeTargetRef,
  now: number,
): NonNullable<ComputeBindingStatus["connection"]> {
  if (!target || target.status === "stopping" || hasEnded(target, bound, now)) return "stopped";
  if (target.status === "running" && target.channelReady && isFresh(target, now)) return "ready";
  // A worker that answers but whose measurements are missing or late is one more look away.
  return target.connection === "connecting" || target.connection === "ready"
    ? "connecting"
    : "unreachable";
}

export function fits(request: ComputeResources, capacity: ComputeResources) {
  return dimensions.every(
    (k) => Number.isSafeInteger(request[k]) && request[k] > 0 && request[k] <= capacity[k],
  );
}

export function isFresh(
  target: ComputeSandboxTarget,
  now: number,
): target is ComputeSandboxTarget & {
  sample: NonNullable<ComputeSandboxTarget["sample"]>;
  lastPingAtMs: number;
} {
  const { lastPingAtMs, sample } = target;
  return (
    lastPingAtMs !== null &&
    sample !== null &&
    [lastPingAtMs, sample.receivedAtMs].every(
      (time) => Number.isSafeInteger(time) && time <= now && now - time <= maxAgeMs,
    ) &&
    dimensions.every(
      (k) =>
        Number.isSafeInteger(sample.total[k]) &&
        Number.isSafeInteger(sample.available[k]) &&
        sample.available[k] >= 0 &&
        sample.available[k] <= sample.total[k],
    )
  );
}

export interface Observation {
  readonly now: number;
  readonly adapters: readonly ComputeAdapter[];
  readonly targets: readonly ComputeSandboxTarget[];
  readonly bindings: readonly ComputeBindingStatus[];
  readonly jobs: readonly ComputeJob[];
  readonly holds: readonly ComputeHold[];
  readonly budget: ComputeBudget | null;
  readonly quotaUse: ComputeResources;
}

function occupancy(observation: Observation, target: ComputeSandboxTarget) {
  const matches = (row: { target: ComputeTargetRef }) => sameTarget(row.target, target);
  const jobs = observation.jobs.filter(matches);
  const holds = observation.holds.filter(matches);
  const owners = new Set<ThreadId>();
  for (const { binding } of observation.bindings)
    if (binding && matches(binding)) owners.add(binding.threadId);
  for (const row of [...jobs, ...holds]) owners.add(row.threadId);
  const item: ComputeInventoryItem = {
    target,
    stale:
      !isFresh(target, observation.now) ||
      !target.channelReady ||
      !observation.adapters.some((a) => a.adapterId === target.adapterId && a.enabled),
    activeJobs: jobs.length,
    distinctThreads: owners.size,
    threadIds: [...owners],
    holds,
    reserved: sumHolds(holds),
  };
  return { item, owners };
}

export function inventoryView(observation: Observation): ComputeInventory {
  return {
    observedAtMs: observation.now,
    items: observation.targets.map((t) => occupancy(observation, t).item),
    adapters: observation.adapters,
    budget: observation.budget,
    inUse: observation.quotaUse,
  };
}

export const sandboxesView = ({
  observedAtMs,
  items,
  adapters,
}: ComputeInventory): ComputeSandboxes => ({
  observedAtMs,
  items: items
    .filter(({ target: { status }, activeJobs }) =>
      status === "stopped" ? activeJobs > 0 : status !== "deleted",
    )
    .map((item) => ({
      ...Struct.pick(item, ["stale", "activeJobs", "threadIds", "idleSinceMs", "usedBy"]),
      target: Struct.pick(item.target, [
        "targetId",
        "generation",
        "environmentId",
        "provider",
        "via",
        "name",
        "status",
        "lastPingAtMs",
        "sample",
      ]),
      emptying: adapters.some((a) => a.adapterId === item.target.adapterId && a.draining === true),
    })),
});

type Readings = Pick<ComputeSandboxTarget, "sample" | "recentlyFree">;

/** What was free of late, once `sample` counts as well, the more the longer the last one is ago. */
export function averageFree(
  { sample: last, recentlyFree }: Readings & { sample: ComputeSample },
  sample: ComputeSample,
) {
  const before = recentlyFree ?? last.available;
  const weight = 1 - Math.exp((last.sampledAtMs - sample.sampledAtMs) / AVERAGE_OVER);
  return mapResources((k) => Math.round(before[k] + (sample.available[k] - before[k]) * weight));
}

/** What a thread that joins others finds free. A disk doesn't empty itself again. */
export const roomIn = ({ sample, recentlyFree }: Readings & { sample: ComputeSample }) => ({
  ...(recentlyFree ?? sample.available),
  diskBytes: sample.available.diskBytes,
});

function availableResources(
  { total }: ComputeSample,
  available: ComputeResources,
  holds: readonly ComputeHold[],
) {
  const reserved = sumHolds(holds);
  const waiting = sumHolds(holds.filter((h) => h.state === "held"));
  // A consumed allocation may already be in measured usage. Enforce both ceilings independently.
  return mapResources((k) =>
    Math.max(0, Math.min(total[k] - reserved[k], available[k] - waiting[k])),
  );
}

const PREFERRED = ["sbx", "boat"];
/** A kind without a place of its own comes last. */
const kindRank = ({ provider }: ComputeAdapter) =>
  PREFERRED.includes(provider) ? PREFERRED.indexOf(provider) : PREFERRED.length;

/** Every provider in the order to use them, with what was spent there. */
export function providerBudgets(
  { policy, reservedMicros, committedMicros, providers }: ComputeBudget,
  adapters: readonly ComputeAdapter[],
): NonNullable<ComputeBudget["providers"]> {
  const known = providers ?? [];
  // Before spending was kept for each provider, only one of them had a price.
  const priced = !providers && policy.rates.find((rate) => rate.hourlyMicros > 0)?.adapterId;
  return [
    ...known,
    ...adapters
      .filter(({ adapterId }) => !known.some((one) => one.adapterId === adapterId))
      .sort((a, b) => kindRank(a) - kindRank(b))
      .map(({ adapterId }) => ({
        adapterId,
        usedMicros: adapterId === priced ? reservedMicros + committedMicros : 0,
      })),
  ];
}

export const isOverOwnCap = (
  { providers }: ComputeBudget,
  adapterId: ComputeAdapterId,
  costMicros: number,
) => {
  const own = providers?.find((one) => one.adapterId === adapterId);
  return own?.capMicros !== undefined && own.usedMicros + costMicros > own.capMicros;
};

/** Costs this server nothing: it is paid for already, or by the machine that lends it. */
export const includedQuote = (
  { resources, ttlSeconds }: Pick<ComputeCreateInput, "resources" | "ttlSeconds">,
  now: number,
  policyRevision = 1,
): ComputeQuote => ({
  source: "included",
  policyRevision,
  resources,
  ttlSeconds,
  hourlyMicros: 0,
  reservedMicros: 0,
  validUntilMs: now + ttlSeconds * 1000,
});

/** What so many seconds cost. A part of a micro-dollar counts as a whole one. */
export const costMicros = (hourlyMicros: number, seconds: number) =>
  Number((BigInt(hourlyMicros) * BigInt(seconds) + 3599n) / 3600n);

export function budgetQuote(
  budget: ComputeBudget | null,
  request: Pick<
    ComputeCreateInput,
    "adapterId" | "product" | "resources" | "ttlSeconds" | "maxCostMicros"
  >,
  now: number,
  metered?: Extract<ComputeSandboxTarget["cost"], { kind: "metered" }>,
): ComputeQuote | ComputeFailure {
  if (!budget) return failure("budget_exceeded", "rate");
  const { policy, monthlyFromMs } = budget;
  const rates = policy.rates.filter(
    (r) => r.adapterId === request.adapterId && r.product === request.product,
  );
  const rate = rates[0];
  if (
    rates.length !== 1 ||
    !rate ||
    !Number.isSafeInteger(rate.hourlyMicros) ||
    (metered && metered.hourlyMicros > rate.hourlyMicros)
  )
    return failure("budget_exceeded", "rate");
  const validUntilMs = now + request.ttlSeconds * 1000;
  if (
    now < policy.startsAtMs ||
    !Number.isSafeInteger(validUntilMs) ||
    !Number.isSafeInteger(request.ttlSeconds) ||
    request.ttlSeconds <= 0 ||
    request.ttlSeconds > policy.maxTtlSeconds ||
    // What runs on after a month counts in the next one.
    (monthlyFromMs === undefined && validUntilMs > policy.endsAtMs) ||
    (metered && validUntilMs > metered.validUntilMs)
  )
    return failure("budget_exceeded", "ttl");
  if (!fits(request.resources, policy.quota)) return failure("budget_exceeded", "quota");
  const reservedMicros = costMicros(rate.hourlyMicros, request.ttlSeconds);
  const total = budget.reservedMicros + budget.committedMicros + reservedMicros;
  if (
    !Number.isSafeInteger(total) ||
    total > policy.capMicros ||
    isOverOwnCap(budget, request.adapterId, reservedMicros) ||
    reservedMicros > request.maxCostMicros
  )
    return failure("budget_exceeded", "cap");
  return {
    source: "budget",
    policyRevision: policy.revision,
    resources: request.resources,
    ttlSeconds: request.ttlSeconds,
    hourlyMicros: rate.hourlyMicros,
    reservedMicros,
    validUntilMs,
  };
}

export interface Placement {
  readonly authority: ComputeAuthority;
  /** The thread and those above it, whose exclusive reservations it may use. */
  readonly holders: ReadonlySet<ThreadId>;
  readonly current: ComputeTargetRef | null;
  readonly requested?: ComputeTargetRef;
  readonly resources?: ComputeResourceRequest;
  readonly ttlSeconds: number;
  readonly exclusive: boolean;
  /** Also names the sandbox the thread itself has reserved, which has no room for more. */
  readonly listing?: boolean;
  readonly maxCostMicros?: number;
}

export interface Candidate {
  readonly eligibility: ComputeEligibility;
  readonly quote: ComputeQuote;
}

function candidate(
  observation: Observation,
  request: Placement,
  target: ComputeSandboxTarget,
): Candidate | ComputeFailure {
  const { now, budget } = observation;
  const { authority, ttlSeconds, exclusive } = request;
  const granted = authority.grants.flatMap((grant) =>
    grant.scope.kind === "sandbox" && sameTarget(grant.scope.target, target)
      ? [{ scope: grant.scope, shared: isShared(grant) }]
      : [],
  );
  const scopes = granted.map(({ scope }) => scope);
  const shared = granted.every((grant) => grant.shared);
  const operations = [...new Set(scopes.flatMap((scope) => scope.operations))];
  const scope = scopes.find((s) => s.operations.includes("bind")) ?? scopes[0];
  if (!scope || (exclusive && !operations.includes("lease"))) return failure("denied", "grant");
  const adapter = observation.adapters.find(
    (a) =>
      a.enabled &&
      a.adapterId === target.adapterId &&
      a.provider === target.provider &&
      a.environmentId === target.environmentId &&
      a.capabilities.includes("channel"),
  );
  if (target.status !== "running" || !target.channelReady || !isFresh(target, now) || !adapter)
    return failure("no_capacity", "stale_sample");
  const { cost } = target;
  if (cost.kind === "unknown") return failure("no_capacity", "unknown_cost");
  const eligible: ComputeEligibleTarget = {
    ...target,
    status: "running",
    channelReady: true,
    cost,
  };
  const { item, owners } = occupancy(observation, target);
  if ((adapter.draining || adapter.off || target.leaving) && !owners.has(authority.threadId))
    return failure("no_capacity", "provider");
  if (
    item.holds.some(
      (h) =>
        h.kind === "exclusive" &&
        (exclusive || !admits(h, request.holders, authority.grants) || h.state === "draining"),
    ) ||
    (exclusive && [...owners].some((owner) => owner !== authority.threadId))
  )
    return failure("no_capacity", "lease");
  const free = shared ? roomIn(eligible) : eligible.sample.available;
  if (shared && !fits(request.resources ?? LEAST, free)) return failure("no_capacity", "quota");
  const { reserved, activeJobs, distinctThreads } = item;
  const eligibility = (available: ComputeResources): ComputeEligibility => ({
    target: eligible,
    roots: scope.roots,
    available,
    reserved,
    activeJobs,
    distinctThreads,
    operations,
    ...(shared && { shared }),
  });
  const own = request.listing && item.holds.find((h) => h.kind === "exclusive");
  if (own)
    return {
      eligibility: eligibility(
        shared ? mapResources((k) => Math.min(own.resources[k], free[k])) : own.resources,
      ),
      quote: {
        source: "included",
        policyRevision: 1,
        resources: own.resources,
        ttlSeconds,
        hourlyMicros: 0,
        reservedMicros: 0,
        validUntilMs: own.expiresAtMs,
      },
    };
  const available = availableResources(eligible.sample, free, item.holds);
  const lent = target.provider === COMPUTE_MACHINE;
  const quota = cost.kind === "included" ? cost.quota : lent ? undefined : budget?.policy.quota;
  const used = cost.kind === "included" ? item.reserved : sumHolds(observation.holds);
  const headroom = quota
    ? mapResources((k) => Math.min(available[k], Math.max(0, quota[k] - used[k])))
    : available;
  const resources =
    request.resources ??
    (exclusive ? headroom : { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 });
  if (!fits(resources, headroom)) return failure("no_capacity", "quota");
  const validUntilMs = now + ttlSeconds * 1000;
  if (target.expiresAtMs !== null && validUntilMs > target.expiresAtMs)
    return failure("no_capacity", "ttl");
  let quote: ComputeQuote;
  if (cost.kind === "metered" && lent) quote = includedQuote({ resources, ttlSeconds }, now);
  else if (cost.kind === "included") {
    if (!computeReuseIsIncluded(target, resources, ttlSeconds, now))
      return failure("no_capacity", "ttl");
    quote = includedQuote({ resources, ttlSeconds }, now, cost.policyRevision);
  } else {
    const priced = budgetQuote(
      budget,
      {
        adapterId: target.adapterId,
        product: target.product,
        resources,
        ttlSeconds,
        maxCostMicros: request.maxCostMicros ?? Number.MAX_SAFE_INTEGER,
      },
      now,
      cost,
    );
    if (isFailure(priced)) return priced;
    quote = priced;
  }
  return { eligibility: eligibility(headroom), quote };
}

export function placements(observation: Observation, request: Placement) {
  const candidates: Candidate[] = [];
  let rejection = failure("no_capacity");
  for (const target of observation.targets) {
    if (request.requested && !sameTarget(target, request.requested)) continue;
    const result = candidate(observation, request, target);
    if (isFailure(result)) {
      if (request.requested) rejection = result;
    } else candidates.push(result);
  }
  const { budget, adapters } = observation;
  const order = budget
    ? providerBudgets(budget, adapters).map((one) => one.adapterId)
    : [...adapters].sort((a, b) => kindRank(a) - kindRank(b)).map((one) => one.adapterId);
  const rank = ({ eligibility: { target } }: Candidate) =>
    request.current && sameTarget(request.current, target) ? -1 : order.indexOf(target.adapterId);
  const headroom = ({ eligibility: { available, target }, quote }: Candidate) =>
    Math.min(
      ...dimensions.map((k) => (available[k] - quote.resources[k]) / target.sample.total[k]),
    );
  candidates.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      headroom(b) - headroom(a) ||
      a.quote.reservedMicros - b.quote.reservedMicros ||
      a.eligibility.target.targetId.localeCompare(b.eligibility.target.targetId),
  );
  return { candidates, rejection };
}
