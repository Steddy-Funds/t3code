import type { TurnTokenUsage } from "@t3tools/contracts";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  addCounts,
  addRequest,
  countsBeyond,
  modelUsageRows,
  NO_TOKENS,
  type RequestGroups,
  type TokenCounts,
} from "../usage/turnModelUsage.ts";

type CodexCumulativeTokenUsage = {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
};

interface CodexTurnTokenUsageAccumulator {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number | undefined;
  outputTokens: number;
  reasoningTokens: number;
  observed: boolean;
  hasSubagents: boolean;
  // The same use by single response, for its price; the model is only known when it is read.
  readonly requests: RequestGroups;
  beyondRequests: TokenCounts;
}

export interface CodexTurnTokenUsageState {
  baseline: CodexCumulativeTokenUsage | undefined;
  activeTurnId: string | undefined;
  readonly byTurnId: Map<string, CodexTurnTokenUsageAccumulator>;
}

function codexTokenUsageBreakdown(
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification__TokenUsageBreakdown,
): CodexCumulativeTokenUsage {
  return {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    ...(usage.cacheWriteInputTokens !== undefined
      ? { cacheCreationTokens: usage.cacheWriteInputTokens }
      : {}),
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningOutputTokens,
  };
}

export function makeCodexTurnTokenUsageState(): CodexTurnTokenUsageState {
  return {
    baseline: undefined,
    activeTurnId: undefined,
    byTurnId: new Map(),
  };
}

export function getCodexTurnAccumulator(
  state: CodexTurnTokenUsageState,
  turnId: string,
): CodexTurnTokenUsageAccumulator {
  const existing = state.byTurnId.get(turnId);
  if (existing) return existing;
  const created: CodexTurnTokenUsageAccumulator = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    observed: false,
    hasSubagents: false,
    requests: new Map(),
    beyondRequests: NO_TOKENS,
  };
  state.byTurnId.set(turnId, created);
  return created;
}

function codexCountersRegressed(
  previous: CodexCumulativeTokenUsage,
  current: CodexCumulativeTokenUsage,
): boolean {
  return (
    current.inputTokens < previous.inputTokens ||
    current.cachedInputTokens < previous.cachedInputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.reasoningTokens < previous.reasoningTokens
  );
}

// Codex counts cache reads and writes inside inputTokens.
function codexCounts(usage: CodexCumulativeTokenUsage): TokenCounts {
  const cachedInputTokens = Math.min(usage.inputTokens, usage.cachedInputTokens);
  const cacheCreationTokens = Math.min(
    usage.inputTokens - cachedInputTokens,
    usage.cacheCreationTokens ?? 0,
  );
  return {
    uncachedInputTokens: usage.inputTokens - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    cacheCreation1hTokens: 0,
    outputTokens: usage.outputTokens,
  };
}

/** total is thread-wide; last covers the newest model response. */
function codexTurnTokenUsageDelta(
  previous: CodexCumulativeTokenUsage | undefined,
  current: CodexCumulativeTokenUsage,
  last: CodexCumulativeTokenUsage,
): CodexCumulativeTokenUsage {
  if (previous === undefined || codexCountersRegressed(previous, current)) {
    return last;
  }
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: current.cachedInputTokens - previous.cachedInputTokens,
    ...(current.cacheCreationTokens !== undefined &&
    previous.cacheCreationTokens !== undefined &&
    current.cacheCreationTokens >= previous.cacheCreationTokens
      ? { cacheCreationTokens: current.cacheCreationTokens - previous.cacheCreationTokens }
      : {}),
    outputTokens: current.outputTokens - previous.outputTokens,
    reasoningTokens: current.reasoningTokens - previous.reasoningTokens,
  };
}

export function accumulateCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string,
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  speed: UsageSpeed = "standard",
): void {
  const current = codexTokenUsageBreakdown(usage.total);
  if (state.activeTurnId !== turnId) {
    // A resumed thread can seed its baseline from a finished turn. Once the current turn has
    // recorded usage, a lower total from another turn is stale, not a reset of the current turn.
    if (
      state.activeTurnId !== undefined &&
      state.byTurnId.get(state.activeTurnId)?.observed &&
      state.baseline !== undefined &&
      codexCountersRegressed(state.baseline, current)
    ) {
      return;
    }
    state.baseline = current;
    return;
  }

  const accumulator = getCodexTurnAccumulator(state, turnId);
  const last = codexTokenUsageBreakdown(usage.last);
  const delta = codexTurnTokenUsageDelta(state.baseline, current, last);
  state.baseline = current;

  if (
    delta.inputTokens > 0 ||
    delta.cachedInputTokens > 0 ||
    delta.outputTokens > 0 ||
    delta.reasoningTokens > 0
  ) {
    accumulator.observed = true;
    // Growth past the newest response is of responses whose own size was never reported.
    const several = delta.inputTokens > last.inputTokens;
    const counts = codexCounts(several ? last : delta);
    addRequest(accumulator.requests, { model: "", speed, counts });
    accumulator.beyondRequests = addCounts(
      accumulator.beyondRequests,
      countsBeyond(codexCounts(delta), counts),
    );
  }
  accumulator.inputTokens += delta.inputTokens;
  accumulator.cachedInputTokens += delta.cachedInputTokens;
  accumulator.outputTokens += delta.outputTokens;
  accumulator.reasoningTokens += delta.reasoningTokens;
  if (delta.cacheCreationTokens === undefined) {
    accumulator.cacheCreationTokens = undefined;
  } else if (accumulator.cacheCreationTokens !== undefined) {
    accumulator.cacheCreationTokens += delta.cacheCreationTokens;
  }
}

function codexTurnTokenUsage(
  usage: CodexTurnTokenUsageAccumulator | undefined,
  completed: boolean,
  model: string | undefined,
): TurnTokenUsage {
  const models = model === undefined ? {} : { models: [model] };
  if (!usage?.observed) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents: usage?.hasSubagents ?? false,
      ...models,
    };
  }

  // Codex counts cache reads and writes inside inputTokens.
  return {
    usageStatus: completed ? "complete" : "partial",
    usageScope: "main_agent",
    inputTokens: usage.inputTokens,
    cachedInputTokens: Math.min(usage.inputTokens, usage.cachedInputTokens),
    ...(usage.cacheCreationTokens !== undefined
      ? { cacheCreationTokens: Math.min(usage.inputTokens, usage.cacheCreationTokens) }
      : {}),
    outputTokens: usage.outputTokens,
    reasoningTokens: Math.min(usage.outputTokens, usage.reasoningTokens),
    hasSubagents: usage.hasSubagents,
    ...models,
    ...(model === undefined
      ? {}
      : {
          modelUsage: modelUsageRows(usage.requests, new Map([["", usage.beyondRequests]])).map(
            (row) => ({ ...row, model }),
          ),
        }),
  };
}

/** `model` is the thread model Codex last reported, which a reroute replaces. */
export function completeCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string,
  completed: boolean,
  model?: string,
): TurnTokenUsage {
  const usage = state.byTurnId.get(turnId);
  state.byTurnId.delete(turnId);
  if (state.activeTurnId === turnId) state.activeTurnId = undefined;
  return codexTurnTokenUsage(usage, completed, model);
}

/** What a running turn has used so far; undefined before Codex reports any. */
export function runningCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string,
  model?: string,
): TurnTokenUsage | undefined {
  const usage = state.byTurnId.get(turnId);
  return usage?.observed ? codexTurnTokenUsage(usage, false, model) : undefined;
}
