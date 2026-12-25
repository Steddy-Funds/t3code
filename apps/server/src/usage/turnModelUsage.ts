import type { TurnTokenUsage } from "@t3tools/contracts";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";

import type { RateTable } from "./usagePricing.ts";

export type ModelUsageRow = NonNullable<TurnTokenUsage["modelUsage"]>[number];

export interface TokenCounts {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  /** Part of `cacheCreationTokens`. */
  readonly cacheCreation1hTokens: number;
  readonly outputTokens: number;
}

export const NO_TOKENS: TokenCounts = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  cacheCreation1hTokens: 0,
  outputTokens: 0,
};

export const combineCounts = (
  left: TokenCounts,
  right: TokenCounts,
  combine: (left: number, right: number) => number,
): TokenCounts => ({
  uncachedInputTokens: combine(left.uncachedInputTokens, right.uncachedInputTokens),
  cachedInputTokens: combine(left.cachedInputTokens, right.cachedInputTokens),
  cacheCreationTokens: combine(left.cacheCreationTokens, right.cacheCreationTokens),
  cacheCreation1hTokens: combine(left.cacheCreation1hTokens, right.cacheCreation1hTokens),
  outputTokens: combine(left.outputTokens, right.outputTokens),
});

export const addCounts = (left: TokenCounts, right: TokenCounts) =>
  combineCounts(left, right, (a, b) => a + b);

/** What `left` holds beyond `right`, never below zero. */
export const countsBeyond = (left: TokenCounts, right: TokenCounts) =>
  combineCounts(left, right, (a, b) => Math.max(0, a - b));

export const inputOf = (counts: TokenCounts) =>
  counts.uncachedInputTokens + counts.cachedInputTokens + counts.cacheCreationTokens;

export const hasTokens = (counts: TokenCounts) => inputOf(counts) + counts.outputTokens > 0;

/**
 * Every prompt size above which the rate table prices some model's whole request differently.
 * Requests between two steps share a tier at any model, so their average prompt is in it too.
 */
const PROMPT_PRICE_STEPS = [32_000, 100_000, 128_000, 200_000, 256_000, 272_000, 512_000] as const;

/** Steps of a rate table that requests are not told apart by, so theirs may be priced a tier off. */
export const uncoveredPriceSteps = (table: RateTable): ReadonlyArray<number> => {
  const steps = new Set(
    [...table.values()].flatMap((rate) => rate.contextTiers.map((tier) => tier.thresholdTokens)),
  );
  for (const step of PROMPT_PRICE_STEPS) steps.delete(step);
  return [...steps].sort((a, b) => a - b);
};

const promptBand = (prompt: number) => PROMPT_PRICE_STEPS.filter((step) => prompt > step).length;

export interface ModelRequest {
  readonly model: string;
  readonly speed: UsageSpeed;
  readonly counts: TokenCounts;
}

interface RequestGroup extends ModelRequest {
  readonly calls: number;
}

/** Requests summed per model, speed and prompt-size band. */
export type RequestGroups = Map<string, RequestGroup>;

export function addRequest(groups: RequestGroups, { model, speed, counts }: ModelRequest): void {
  if (!hasTokens(counts)) return;
  const key = `${model} ${speed} ${promptBand(inputOf(counts))}`;
  const group = groups.get(key);
  groups.set(key, {
    model,
    speed,
    counts: addCounts(group?.counts ?? NO_TOKENS, counts),
    calls: (group?.calls ?? 0) + 1,
  });
}

/**
 * `modelUsage` rows for the grouped requests, then for `rest`: use by model that no single request
 * accounts for.
 */
export function modelUsageRows(
  groups: RequestGroups,
  rest: ReadonlyMap<string, TokenCounts> = new Map(),
): ReadonlyArray<ModelUsageRow> {
  const row = (model: string, counts: TokenCounts) => {
    const { cacheCreation1hTokens, ...others } = counts;
    return { model, ...others, ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}) };
  };
  return [
    ...[...groups.values()].map(({ model, speed, counts, calls }) => ({
      ...row(model, counts),
      modelCalls: calls,
      ...(speed === "standard" ? {} : { speed }),
    })),
    ...[...rest]
      .filter(([, counts]) => hasTokens(counts))
      .map(([model, counts]) => row(model, counts)),
  ];
}
