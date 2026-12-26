import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  ThreadId,
  NonBlankString,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** Bump for incompatible UsageSummary changes; skipped unknown array variants need no bump. */
export const USAGE_CONTRACT_VERSION = 6 as const;

export const USAGE_MERGE_COMPATIBLE_SINCE = 4 as const;

export const UsageProviderKind = Schema.Literals([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

export const UsageResolution = Schema.Literals(["day", "hour"]);
export type UsageResolution = typeof UsageResolution.Type;

export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/** Sum uncached input, cache reads, and cache writes for input totals; reasoning is already included in output. */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

export const UsageCategoryCost = Schema.Struct({
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
});
export type UsageCategoryCost = typeof UsageCategoryCost.Type;

export const UsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  sourcePath: Schema.optional(NonBlankString),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  fastCostUsd: Schema.optional(Schema.Number),
  ultrafastCostUsd: Schema.optional(Schema.Number),
  speedPremiumUsd: Schema.optional(Schema.Number),
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Absent from older servers; merges then estimate it from the unpriced record share. */
  unpricedTokens: Schema.optional(NonNegativeInt),
  sessions: NonNegativeInt,
});
export type UsageBucket = typeof UsageBucket.Type;

export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: NonBlankString,
  /** Transcript directory device:inode distinguishes machines sharing a hostname and home path. */
  volumeId: Schema.String,
  /**
   * Opaque identity of a directory that the Windows server of a desktop install
   * reads natively and its managed WSL server reads through a drvfs mount. Path
   * and `volumeId` differ between the two sides, so clients treat sources with
   * an equal value as one directory in addition to the fields above.
   */
  physicalSourceId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  status: UsageSourceStatus,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  malformedRecords: NonNegativeInt,
  /** Total this count; bucket counts double-count sessions spanning days or models. */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
  /** Cached response during refresh; repeat with awaitRefresh for fresh data. */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageSource = typeof UsageSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

/**
 * Matches a provider's original model ID, before usage model aliases apply. Omit provider to
 * match any; a string provider lets older clients carry selectors for providers they lack.
 */
export const UsageModelSelector = Schema.Struct({
  provider: Schema.optional(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
});
export type UsageModelSelector = typeof UsageModelSelector.Type;

/** Keeps records matching `include` (all when omitted) and not matching `exclude`. */
export const UsageModelFilter = Schema.Struct({
  include: Schema.optional(Schema.Array(UsageModelSelector)),
  exclude: Schema.optional(Schema.Array(UsageModelSelector)),
});
export type UsageModelFilter = typeof UsageModelFilter.Type;

export const UsageSummaryInput = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  /** IANA bucketing zone; offsets fail across DST boundaries. */
  timeZone: TrimmedNonEmptyString,
  resolution: Schema.optional(UsageResolution),
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  untilTime: Schema.optional(TrimmedNonEmptyString),
  awaitRefresh: Schema.optional(Schema.Boolean),
  /** Accept an immediate answer from the last scan; its sources are marked refreshing. */
  provisional: Schema.optional(Schema.Boolean),
  /** Reuse a completed scan covering this window when it finished within this many milliseconds. */
  maxStaleMs: Schema.optional(NonNegativeInt),
  modelFilter: Schema.optional(UsageModelFilter),
  /** Revision from a previous summary; when matched, the server omits `buckets` and sets `notModified`. */
  ifRevision: Schema.optional(TrimmedNonEmptyString),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

/** An enabled provider whose usage files T3 has not been allowed to read yet. Nothing was read. */
export const UsageAccessRequest = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  provider: UsageProviderKind,
  /** Folders a grant would let T3 read; empty when finding them would itself read the provider. */
  paths: Schema.Array(TrimmedNonEmptyString),
});
export type UsageAccessRequest = typeof UsageAccessRequest.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: ForwardCompatibleArray(UsageBucket),
  sources: ForwardCompatibleArray(UsageSource),
  pricing: UsagePricing,
  scanDurationMs: NonNegativeInt,
  /** The filter the server applied; absent means unfiltered, including servers that predate filters. */
  modelFilter: Schema.optional(UsageModelFilter),
  /** Absent from servers that read every provider without asking. */
  accessRequests: Schema.optional(ForwardCompatibleArray(UsageAccessRequest)),
  /** Content digest of this summary's bucket payload for conditional `ifRevision` re-reads. */
  revision: Schema.optional(TrimmedNonEmptyString),
  /** True when `ifRevision` matched `revision`; `buckets` is empty and the caller reuses cached buckets. */
  notModified: Schema.optional(Schema.Literal(true)),
});
export type UsageSummary = typeof UsageSummary.Type;

export const ThreadUsageInput = Schema.Struct({
  threadId: ThreadId,
  /** Reads the thread's own use only, for lists with a row per thread. Older servers read it all. */
  threadOnly: Schema.optional(Schema.Boolean),
});
export type ThreadUsageInput = typeof ThreadUsageInput.Type;

/** A model's share of a scope; costUsd is null when no rate is known for it. */
export const ThreadUsageModel = Schema.Struct({
  model: TrimmedNonEmptyString,
  totals: UsageTokenTotals,
  costUsd: Schema.NullOr(Schema.Number),
});
export type ThreadUsageModel = typeof ThreadUsageModel.Type;

export const THREAD_USAGE_SHELL_APP = "shell";

export const ThreadUsageApp = Schema.Struct({
  label: Schema.String,
  usd: Schema.Number,
  calls: NonNegativeInt,
  unpricedModels: Schema.Array(Schema.String),
});
export type ThreadUsageApp = typeof ThreadUsageApp.Type;

/** Usage recorded on a set of threads' provider turns, priced at list rates. */
export const ThreadUsageScope = Schema.Struct({
  threads: NonNegativeInt,
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  models: ForwardCompatibleArray(ThreadUsageModel),
  apps: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageApp)),
  providerTurns: NonNegativeInt,
  /**
   * Turns that did work with no token counts, such as a provider's that reports none. One that ended
   * before it reached a model is measured, at zero.
   */
  unmeasuredTurns: NonNegativeInt,
  /** Measured turns whose model has no known rate; their tokens are not in costUsd. */
  unpricedTurns: NonNegativeInt,
  toolCalls: NonNegativeInt,
  /** Summed provider turn wall time; concurrent threads each count. */
  activeMs: NonNegativeInt,
  firstActivityAt: Schema.NullOr(Schema.String),
  lastActivityAt: Schema.NullOr(Schema.String),
});
export type ThreadUsageScope = typeof ThreadUsageScope.Type;

/** Threads of the tree in a linked environment whose usage could not be read, so `tree` lacks them. */
export const ThreadUsageUncounted = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  threads: NonNegativeInt,
});
export type ThreadUsageUncounted = typeof ThreadUsageUncounted.Type;

export const ThreadUsageLargest = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  costUsd: Schema.Number,
});
export type ThreadUsageLargest = typeof ThreadUsageLargest.Type;

export const THREAD_USAGE_LARGEST_LIMIT = 5;

const ThreadUsageTreeFields = {
  /** The thread alone. */
  thread: ThreadUsageScope,
  /** The thread and every thread under it, those it delegated to linked environments included. */
  tree: ThreadUsageScope,
  /**
   * Top-level threads that agents in the tree started on their own machine, and every thread under
   * those. They stand on their own, so `tree` leaves them out. Null when there are none. One
   * started on another machine is in no figure: only that machine knows who started it.
   */
  launched: Schema.NullOr(ThreadUsageScope),
  /** Some of the launched work could not be read. */
  launchedPartial: Schema.Boolean,
  /** The tree's most expensive single threads, dearest first. */
  largest: Schema.Array(ThreadUsageLargest),
  uncounted: Schema.Array(ThreadUsageUncounted),
};

/** `lineage` covers every thread here sharing the thread's lineage root, the thread included. */
export const ThreadUsage = Schema.Struct({
  thread: ThreadUsageScope,
  lineage: ThreadUsageScope,
  // Absent from older servers.
  tree: Schema.optional(ThreadUsageTreeFields.tree),
  launched: Schema.optional(ThreadUsageTreeFields.launched),
  launchedPartial: Schema.optional(ThreadUsageTreeFields.launchedPartial),
  largest: Schema.optional(ThreadUsageTreeFields.largest),
  uncounted: Schema.optional(ThreadUsageTreeFields.uncounted),
  pricing: UsagePricing,
});
export type ThreadUsage = typeof ThreadUsage.Type;

export const ThreadUsageCounted = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.optionalKey(Schema.String),
  usedUsd: Schema.Number,
  isSettled: Schema.Boolean,
});
export type ThreadUsageCounted = typeof ThreadUsageCounted.Type;

export const ThreadUsageMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  costUsd: Schema.Number,
});
export type ThreadUsageMachine = typeof ThreadUsageMachine.Type;

const ThreadUsagePlace = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });

export const ThreadUsageMoved = Schema.Struct({ from: ThreadUsagePlace, to: ThreadUsagePlace });
export type ThreadUsageMoved = typeof ThreadUsageMoved.Type;

export const ThreadUsageElsewhere = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.optionalKey(Schema.String),
  startedBy: ThreadId,
  managerOf: Schema.optionalKey(Schema.Array(ThreadId)),
  firstAt: Schema.String,
  usage: ThreadUsageScope,
  under: ForwardCompatibleArray(ThreadUsagePlace),
  machines: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageMachine)),
});
export type ThreadUsageElsewhere = typeof ThreadUsageElsewhere.Type;

export const ThreadUsageMissing = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type ThreadUsageMissing = typeof ThreadUsageMissing.Type;

/** One thread's usage as `t3_thread_usage` answers it, for agents and for linked environments. */
export const ThreadUsageEntry = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** The thread in another environment this one works for, when there is one. */
  delegatedFrom: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  ),
  ...ThreadUsageTreeFields,
  counted: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageCounted)),
  moved: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageMoved)),
  elsewhere: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageElsewhere)),
  machines: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageMachine)),
  missing: Schema.optionalKey(ForwardCompatibleArray(ThreadUsageMissing)),
});
export type ThreadUsageEntry = typeof ThreadUsageEntry.Type;

export const ThreadUsageStarted = Schema.Struct({
  launched: ForwardCompatibleArray(
    Schema.Struct({ ...ThreadUsageEntry.fields, startedBy: ThreadId }),
  ),
  elsewhere: ForwardCompatibleArray(ThreadUsageElsewhere),
  missing: ForwardCompatibleArray(ThreadUsageMissing),
});
export type ThreadUsageStarted = typeof ThreadUsageStarted.Type;

/** Threads that do not exist are left out. */
export const ThreadUsageRead = Schema.Struct({
  threads: Schema.Array(ThreadUsageEntry),
  onKeyUsd: Schema.optionalKey(Schema.Number),
  started: Schema.optionalKey(ThreadUsageStarted),
});
export type ThreadUsageRead = typeof ThreadUsageRead.Type;

export const THREAD_USAGE_READ_MAX_THREADS = 200;

export const THREAD_USAGE_STARTED_BY_MAX_THREADS = 2_000;

export const ThreadTokenBurnRate = Schema.Struct({
  threadId: ThreadId,
  tokensPerMinute: NonNegativeInt,
});
export type ThreadTokenBurnRate = typeof ThreadTokenBurnRate.Type;

/** Tokens per minute over the last five minutes, sampled each minute; idle threads are absent. */
export const TokenBurnRates = Schema.Struct({
  sampledAt: Schema.String,
  threads: ForwardCompatibleArray(ThreadTokenBurnRate),
});
export type TokenBurnRates = typeof TokenBurnRates.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow", "threadNotFound"]),
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Usage read failed (${this.reason}): ${this.detail}`;
  }
}
