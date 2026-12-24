import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeTurnState, TurnTokenUsage } from "@t3tools/contracts";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";

import {
  addCounts,
  addRequest,
  combineCounts,
  countsBeyond,
  inputOf,
  type ModelUsageRow,
  modelUsageRows,
  NO_TOKENS,
  type RequestGroups,
  type TokenCounts,
} from "../usage/turnModelUsage.ts";

function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

const BILLED_USAGE_FIELDS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
] as const;

function addKnownCount(finalCount: unknown, earlierCounts: ReadonlyArray<unknown>): unknown {
  const counts = [finalCount, ...earlierCounts]
    .map(finiteNonNegativeInteger)
    .filter((count) => count !== undefined);
  return counts.length === 0 ? finalCount : counts.reduce((sum, count) => sum + count, 0);
}

// Steering aborts the current segment; each SDK result reports only that segment's usage.
function withEarlierSegmentUsage(
  usage: Record<string, unknown>,
  earlierSegmentUsage: ReadonlyArray<unknown>,
): Record<string, unknown> {
  if (earlierSegmentUsage.length === 0) return usage;
  const segments = earlierSegmentUsage.map((segment) => (segment ?? {}) as Record<string, unknown>);
  const total = { ...usage };
  for (const field of BILLED_USAGE_FIELDS) {
    total[field] = addKnownCount(
      usage[field],
      segments.map((segment) => segment[field]),
    );
  }
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  total.output_tokens_details = {
    ...outputDetails,
    thinking_tokens: addKnownCount(
      outputDetails?.thinking_tokens,
      segments.map(
        (segment) =>
          (segment.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens,
      ),
    ),
  };
  return total;
}

/** Per-model totals from the SDK's `modelUsage`, which grows for the life of one CLI process. */
export type ClaudeModelLedger = ReadonlyMap<string, TokenCounts>;

export interface ClaudeLedgerUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  // The same growth per model, without what an earlier turn already recorded.
  readonly byModel: ClaudeModelLedger;
}

export const NO_CLAUDE_LEDGER_USAGE: ClaudeLedgerUsage = {
  inputTokens: 0,
  outputTokens: 0,
  byModel: new Map(),
};

/** Unknown when absent or empty: a process that did model work never reports an empty ledger. */
export function claudeModelLedger(modelUsage: unknown): ClaudeModelLedger | undefined {
  if (typeof modelUsage !== "object" || modelUsage === null) return undefined;
  if (Object.keys(modelUsage).length === 0) return undefined;
  const ledger = new Map<string, TokenCounts>();
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const fields = (entry ?? {}) as Record<string, unknown>;
    const input = finiteNonNegativeInteger(fields.inputTokens);
    const output = finiteNonNegativeInteger(fields.outputTokens);
    if (input === undefined || output === undefined) return undefined;
    ledger.set(model, {
      uncachedInputTokens: input,
      cachedInputTokens: finiteNonNegativeInteger(fields.cacheReadInputTokens) ?? 0,
      cacheCreationTokens: finiteNonNegativeInteger(fields.cacheCreationInputTokens) ?? 0,
      cacheCreation1hTokens: 0,
      outputTokens: output,
    });
  }
  return ledger;
}

/** The window each model in the SDK's `modelUsage` is measured against, as Claude Code resolved it. */
export function claudeReportedContextWindows(modelUsage: unknown): ReadonlyMap<string, number> {
  const windows = new Map<string, number>();
  if (typeof modelUsage !== "object" || modelUsage === null) return windows;
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const window = finiteNonNegativeInteger(
      (entry as Record<string, unknown> | null)?.contextWindow,
    );
    if (window !== undefined && window > 0) windows.set(model, window);
  }
  return windows;
}

const CLAUDE_1M_SUFFIX = /\[1m\]$/i;

/**
 * The window Claude Code reported for `apiModelId`. Claude Code drops the `[1m]` suffix from a
 * Claude model id before sending it, so `anthropic/claude-opus-5-5[1m]` reports usage under
 * `anthropic/claude-opus-5-5`, while other ids keep the suffix.
 */
export function claudeReportedContextWindow(
  windows: ReadonlyMap<string, number>,
  apiModelId: string,
): number | undefined {
  const exact = windows.get(apiModelId);
  if (exact !== undefined || !CLAUDE_1M_SUFFIX.test(apiModelId)) return exact;
  return windows.get(apiModelId.replace(CLAUDE_1M_SUFFIX, ""));
}

/** Ledger growth since `previous`. Unknown without a baseline or when a counter goes backwards. */
export function claudeLedgerDelta(
  previous: ClaudeModelLedger | undefined,
  current: ClaudeModelLedger | undefined,
): ClaudeLedgerUsage | undefined {
  if (previous === undefined || current === undefined) return undefined;
  for (const [model, before] of previous) {
    const after = current.get(model);
    if (
      after === undefined ||
      inputOf(after) < inputOf(before) ||
      after.outputTokens < before.outputTokens
    ) {
      return undefined;
    }
  }
  let inputTokens = 0;
  let outputTokens = 0;
  const byModel = new Map<string, TokenCounts>();
  for (const [model, after] of current) {
    const before = previous.get(model) ?? NO_TOKENS;
    inputTokens += inputOf(after) - inputOf(before);
    outputTokens += after.outputTokens - before.outputTokens;
    addModelCounts(byModel, model, countsBeyond(after, before));
  }
  return { inputTokens, outputTokens, byModel };
}

// Claude Code keys its ledger by the selected id; a message's own model never has the suffix.
const ledgerModel = (model: string) => model.trim().replace(CLAUDE_1M_SUFFIX, "");

function addModelCounts(byModel: Map<string, TokenCounts>, model: string, counts: TokenCounts) {
  const id = ledgerModel(model);
  byModel.set(id, addCounts(byModel.get(id) ?? NO_TOKENS, counts));
}

export function addClaudeModelUsage(
  left: ClaudeModelLedger,
  right: ClaudeModelLedger,
): ClaudeModelLedger {
  const total = new Map(left);
  for (const [model, counts] of right) addModelCounts(total, model, counts);
  return total;
}

export function addClaudeLedgerUsage(
  left: ClaudeLedgerUsage | undefined,
  right: ClaudeLedgerUsage | undefined,
): ClaudeLedgerUsage | undefined {
  return left === undefined || right === undefined
    ? undefined
    : {
        inputTokens: left.inputTokens + right.inputTokens,
        outputTokens: left.outputTokens + right.outputTokens,
        byModel: addClaudeModelUsage(left.byModel, right.byModel),
      };
}

function claudeUsageCounts(usage: unknown): TokenCounts {
  const fields = (usage ?? {}) as Record<string, unknown>;
  const count = (field: (typeof BILLED_USAGE_FIELDS)[number]) =>
    finiteNonNegativeInteger(fields[field]) ?? 0;
  return {
    uncachedInputTokens: count("input_tokens"),
    cachedInputTokens: count("cache_read_input_tokens"),
    cacheCreationTokens: count("cache_creation_input_tokens"),
    cacheCreation1hTokens:
      finiteNonNegativeInteger(
        (fields.cache_creation as Record<string, unknown> | null | undefined)
          ?.ephemeral_1h_input_tokens,
      ) ?? 0,
    outputTokens: count("output_tokens"),
  };
}

const totalOf = (byModel: ClaudeModelLedger) => [...byModel.values()].reduce(addCounts, NO_TOKENS);

/**
 * Growth without the requests of an earlier turn that ended with no result: the ledger holds them,
 * and that turn already stored them. When too little would remain for `resultUsage`, the main
 * agent's own counts, the ledger never held them.
 */
export function withoutEarlierClaudeUsage(
  growth: ClaudeLedgerUsage,
  earlier: ClaudeModelLedger | undefined,
  resultUsage: unknown,
): ClaudeLedgerUsage {
  if (earlier === undefined) return growth;
  const byModel = new Map(
    [...growth.byModel].map(([model, counts]) => [
      model,
      countsBeyond(counts, earlier.get(model) ?? NO_TOKENS),
    ]),
  );
  const left = totalOf(byModel);
  const main = claudeUsageCounts(resultUsage);
  return inputOf(left) < inputOf(main) || left.outputTokens < main.outputTokens
    ? growth
    : { ...growth, byModel };
}

interface ClaudeTurnRequest {
  readonly model: string;
  readonly root: boolean;
  readonly speed: UsageSpeed;
  readonly counts: TokenCounts;
  readonly finished: boolean;
  // A result the turn consumed covers this request, so the ledger's anchor has passed it.
  readonly settled: boolean;
}

/** The turn's model requests by message id, native subagents' included. */
export type ClaudeTurnRequests = Map<string, ClaudeTurnRequest>;

/** Whether the turn's counts changed. Streamed counts replace earlier ones; snapshots only fill gaps. */
export function recordClaudeTurnRequest(
  requests: ClaudeTurnRequests,
  request: {
    readonly messageId: string;
    readonly model: string | undefined;
    readonly root: boolean;
    readonly usage: unknown;
    readonly source: "stream-start" | "stream" | "snapshot";
  },
): boolean {
  const previous = requests.get(request.messageId);
  const model = request.model || previous?.model;
  if (model === undefined || model === "<synthetic>") return false;
  const reported = claudeUsageCounts(request.usage);
  const counts =
    previous === undefined || request.source !== "snapshot"
      ? reported
      : combineCounts(previous.counts, reported, Math.max);
  const fast = (request.usage as { readonly speed?: unknown } | null | undefined)?.speed === "fast";
  requests.set(request.messageId, {
    model,
    root: request.root,
    speed: fast ? "fast" : (previous?.speed ?? "standard"),
    counts,
    finished: request.source !== "stream-start",
    settled: previous?.settled ?? false,
  });
  const before = previous?.counts ?? NO_TOKENS;
  return inputOf(counts) !== inputOf(before) || counts.outputTokens !== before.outputTokens;
}

export function settleClaudeTurnRequests(requests: ClaudeTurnRequests): void {
  for (const [id, request] of requests) requests.set(id, { ...request, settled: true });
}

/** What the CLI's ledger will add to the next result's growth if this turn ends without one. */
export function unsettledClaudeUsage(requests: ClaudeTurnRequests): ClaudeModelLedger {
  const byModel = new Map<string, TokenCounts>();
  for (const { model, counts, finished, settled } of requests.values()) {
    if (finished && !settled) addModelCounts(byModel, model, counts);
  }
  return byModel;
}

/**
 * The turn's requests as rows, then what `whole`, all it used by model, holds beyond them: work the
 * stream never shows as requests, such as compaction, or whose final counts it leaves out.
 */
function claudeModelUsage(
  requests: ClaudeTurnRequests,
  whole: ClaudeModelLedger = new Map(),
): { readonly modelUsage?: ReadonlyArray<ModelUsageRow> } {
  const groups: RequestGroups = new Map();
  const seen = new Map<string, TokenCounts>();
  for (const { model, speed, counts } of requests.values()) {
    addRequest(groups, { model: ledgerModel(model), speed, counts });
    addModelCounts(seen, model, counts);
  }
  const rest = new Map(
    [...whole].map(([model, counts]) => [
      model,
      countsBeyond(counts, seen.get(model) ?? NO_TOKENS),
    ]),
  );
  const rows = modelUsageRows(groups, rest);
  return rows.length === 0 ? {} : { modelUsage: rows };
}

/**
 * What stands in for the ledger when it has no baseline: the result's counts for the main agent,
 * and the subagents' own requests.
 */
function claudeUseWithoutLedger(
  requests: ClaudeTurnRequests,
  resultUsage: unknown,
): ClaudeModelLedger {
  const whole = new Map<string, TokenCounts>();
  const mainModels = new Set<string>();
  for (const { model, root, counts } of requests.values()) {
    if (root) mainModels.add(model);
    else addModelCounts(whole, model, counts);
  }
  // The result does not say which of several models its counts belong to.
  const [mainModel] = mainModels;
  if (mainModel === undefined || mainModels.size > 1) return new Map();
  addModelCounts(whole, mainModel, claudeUsageCounts(resultUsage));
  return whole;
}

/** What the turn has used so far; undefined before its first measured request. */
export function runningClaudeTurnTokenUsage(
  requests: ClaudeTurnRequests,
  hasSubagents: boolean,
): TurnTokenUsage | undefined {
  let main = NO_TOKENS;
  const models = new Set<string>();
  for (const { model, root, counts } of requests.values()) {
    if (!root) continue;
    main = addCounts(main, counts);
    models.add(model);
  }
  const split = claudeModelUsage(requests);
  if (split.modelUsage === undefined) return undefined;
  return {
    usageStatus: "partial",
    usageScope: "main_agent",
    inputTokens: inputOf(main),
    cachedInputTokens: main.cachedInputTokens,
    cacheCreationTokens: main.cacheCreationTokens,
    outputTokens: main.outputTokens,
    hasSubagents,
    ...(models.size === 0 ? {} : { models: [...models] }),
    ...split,
  };
}

export interface ClaudeTurnObservations {
  // Models on the turn's root assistant messages.
  readonly rootModels?: ReadonlySet<string>;
  // Ledger growth across every result this turn consumed, including steered segments.
  readonly ledger?: ClaudeLedgerUsage | undefined;
  readonly requests?: ClaudeTurnRequests | undefined;
}

export function normalizeClaudeTurnTokenUsage(
  result:
    | {
        readonly subtype: SDKResultMessage["subtype"];
        readonly usage?: unknown;
        readonly local_command?: unknown;
      }
    | undefined,
  hasSubagents: boolean,
  terminalStatus: RuntimeTurnState,
  earlierSegmentUsage: ReadonlyArray<unknown> = [],
  observed: ClaudeTurnObservations = {},
): TurnTokenUsage {
  const observedFields = {
    ...(observed.rootModels !== undefined && observed.rootModels.size > 0
      ? { models: [...observed.rootModels] }
      : {}),
    ...(typeof result?.local_command === "string" && result.local_command.length > 0
      ? { localCommand: true }
      : {}),
  };
  const finalUsage = result?.usage as Record<string, unknown> | undefined;
  const finalMeasured = BILLED_USAGE_FIELDS.some((field) => {
    const count = finiteNonNegativeInteger(finalUsage?.[field]);
    return (
      count !== undefined &&
      (count > 0 || (terminalStatus === "completed" && result?.subtype === "success"))
    );
  });
  const requests: ClaudeTurnRequests = observed.requests ?? new Map();
  if (!finalMeasured) {
    const running = runningClaudeTurnTokenUsage(requests, hasSubagents);
    if (running !== undefined) return { ...running, ...observedFields };
  }
  const usage = withEarlierSegmentUsage(finalUsage ?? {}, earlierSegmentUsage);
  const uncachedInputTokens = finiteNonNegativeInteger(usage.input_tokens);
  const cachedInputTokens = finiteNonNegativeInteger(usage.cache_read_input_tokens);
  const cacheCreationTokens = finiteNonNegativeInteger(usage.cache_creation_input_tokens);
  const rawOutputTokens = finiteNonNegativeInteger(usage.output_tokens);
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const thinkingTokens = finiteNonNegativeInteger(outputDetails?.thinking_tokens);
  const cachedInputContribution = usage.cache_read_input_tokens == null ? 0 : cachedInputTokens;
  const cacheCreationContribution =
    usage.cache_creation_input_tokens == null ? 0 : cacheCreationTokens;
  const inputTokens =
    uncachedInputTokens !== undefined &&
    cachedInputContribution !== undefined &&
    cacheCreationContribution !== undefined
      ? uncachedInputTokens + cachedInputContribution + cacheCreationContribution
      : undefined;
  const hasKnownUsage =
    uncachedInputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheCreationTokens !== undefined ||
    rawOutputTokens !== undefined;
  const hasPositiveUsage =
    (uncachedInputTokens ?? 0) +
      (cachedInputTokens ?? 0) +
      (cacheCreationTokens ?? 0) +
      (rawOutputTokens ?? 0) >
    0;

  if (!hasKnownUsage || (result?.subtype !== "success" && !hasPositiveUsage)) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents,
      ...observedFields,
    };
  }

  // The result omits subagent and compaction work that the process-wide ledger records.
  const otherUsage =
    observed.ledger !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    observed.ledger.inputTokens >= inputTokens &&
    observed.ledger.outputTokens >= rawOutputTokens
      ? {
          inputTokens: observed.ledger.inputTokens - inputTokens,
          outputTokens: observed.ledger.outputTokens - rawOutputTokens,
        }
      : undefined;
  const commonUsage = {
    ...observedFields,
    ...(otherUsage !== undefined && observed.ledger !== undefined
      ? { otherUsage, ...claudeModelUsage(requests, observed.ledger.byModel) }
      : claudeModelUsage(requests, claudeUseWithoutLedger(requests, usage))),
    usageScope: "main_agent",
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(thinkingTokens !== undefined && rawOutputTokens !== undefined
      ? { reasoningTokens: Math.min(rawOutputTokens, thinkingTokens) }
      : {}),
    hasSubagents,
  } as const;
  if (
    terminalStatus === "completed" &&
    result?.subtype === "success" &&
    finiteNonNegativeInteger(finalUsage?.input_tokens) !== undefined &&
    finiteNonNegativeInteger(finalUsage?.output_tokens) !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    BILLED_USAGE_FIELDS.every(
      (field) =>
        finalUsage?.[field] == null || finiteNonNegativeInteger(finalUsage[field]) !== undefined,
    )
  ) {
    return {
      ...commonUsage,
      usageStatus: "complete",
      inputTokens,
      outputTokens: rawOutputTokens,
    };
  }
  return {
    ...commonUsage,
    usageStatus: "partial",
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(rawOutputTokens !== undefined ? { outputTokens: rawOutputTokens } : {}),
  };
}
