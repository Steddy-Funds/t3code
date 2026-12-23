import type { ThreadUsage, ThreadUsageScope } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatThreadCost, formatThreadUsageSummary } from "./threadUsageSummary";

function makeScope(overrides: Partial<ThreadUsageScope> = {}): ThreadUsageScope {
  return {
    threads: 1,
    providerTurns: 18,
    unmeasuredTurns: 0,
    unpricedTurns: 0,
    toolCalls: 12,
    activeMs: 23 * 60_000,
    firstActivityAt: "2026-12-10T00:00:00.000Z",
    lastActivityAt: "2026-12-10T00:23:00.000Z",
    costUsd: 1.42,
    models: [],
    totals: {
      uncachedInputTokens: 100_000,
      cachedInputTokens: 250_000,
      cacheCreationTokens: 50_000,
      outputTokens: 12_000,
      reasoningTokens: 2_000,
    },
    ...overrides,
  };
}

function makeUsage(overrides: Partial<ThreadUsage> = {}): ThreadUsage {
  const scope = makeScope();
  return {
    pricing: {
      status: "fresh",
      source: "openrouter",
      fetchedAt: "2026-12-10T00:00:00.000Z",
      knownModels: 120,
    },
    thread: scope,
    lineage: scope,
    ...overrides,
  };
}

describe("formatThreadUsageSummary", () => {
  it("returns null when usage is absent or has zero turns", () => {
    expect(formatThreadUsageSummary(null)).toBeNull();
    expect(
      formatThreadUsageSummary(
        makeUsage({
          thread: makeScope({ providerTurns: 0 }),
          lineage: makeScope({ providerTurns: 0 }),
        }),
      ),
    ).toBeNull();
  });

  it("formats a priced single-thread summary", () => {
    const summary = formatThreadUsageSummary(makeUsage());
    expect(summary).toEqual({
      line: "$1.42 · 412K · 18 turns · 23m",
      threads: 1,
      priced: true,
    });
  });

  it("prefers the lineage scope when multiple threads exist and formats short durations in seconds", () => {
    const summary = formatThreadUsageSummary(
      makeUsage({
        lineage: makeScope({
          threads: 3,
          providerTurns: 1,
          activeMs: 14_400,
          costUsd: 0.05,
        }),
      }),
    );
    expect(summary).toEqual({
      line: "$0.05 · 412K · 1 turn · 14s",
      threads: 3,
      priced: true,
    });
  });

  it("labels unpriced threads when pricing is unavailable or turns are unpriced", () => {
    expect(
      formatThreadUsageSummary(
        makeUsage({
          pricing: { status: "unavailable", source: "openrouter", fetchedAt: null, knownModels: 0 },
        }),
      )?.line,
    ).toContain("Unpriced");

    expect(
      formatThreadUsageSummary(
        makeUsage({
          thread: makeScope({ providerTurns: 2, unpricedTurns: 2 }),
          lineage: makeScope({ providerTurns: 2, unpricedTurns: 2 }),
        }),
      )?.priced,
    ).toBe(false);
  });

  it("marks partial costs with a trailing plus when some turns are unpriced or unmeasured", () => {
    expect(
      formatThreadUsageSummary(
        makeUsage({
          thread: makeScope({ providerTurns: 2, unpricedTurns: 1, costUsd: 0.12 }),
          lineage: makeScope({ providerTurns: 2, unpricedTurns: 1, costUsd: 0.12 }),
        }),
      )?.line,
    ).toBe("$0.12+ · 412K · 2 turns · 23m");
  });
});

describe("formatThreadCost", () => {
  it.each([
    ["$1.42", {}],
    ["$1.42+", { unpricedTurns: 2 }],
    ["-", { unpricedTurns: 18 }],
    ["-", { unmeasuredTurns: 18 }],
    [null, { providerTurns: 0 }],
  ])("reads %s for a thread with %o", (cost, thread) => {
    expect(formatThreadCost(makeUsage({ thread: makeScope(thread) }))).toBe(cost);
  });
});
