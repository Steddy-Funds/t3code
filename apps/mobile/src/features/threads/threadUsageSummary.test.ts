import { EnvironmentId, type ThreadUsage, type ThreadUsageScope } from "@t3tools/contracts";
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

  it("sums the thread and what is under it, not its whole lineage, and marks a missing machine", () => {
    const usage = makeUsage({
      lineage: makeScope({ threads: 9, costUsd: 900 }),
      tree: makeScope({ threads: 2, costUsd: 5 }),
    });
    expect(formatThreadUsageSummary(usage)).toMatchObject({
      line: "$5 · 412K · 18 turns · 23m",
      threads: 2,
    });
    const uncounted = [{ environmentId: EnvironmentId.make("box"), label: "Box", threads: 1 }];
    expect(formatThreadUsageSummary({ ...usage, uncounted })?.line).toBe(
      "$5+ · 412K · 18 turns · 23m\n1 thread on Box could not be counted",
    );
  });

  it("falls back to the lineage of an older server and formats short durations in seconds", () => {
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

  it("marks partial costs with a trailing plus and says what they leave out", () => {
    const lineage = makeScope({ unpricedTurns: 1, unmeasuredTurns: 2, costUsd: 0.12 });
    expect(formatThreadUsageSummary(makeUsage({ lineage }))?.line).toBe(
      [
        "$0.12+ · 412K · 18 turns · 23m",
        "1 turn from an unpriced model is not counted",
        "2 turns reported no token counts",
      ].join("\n"),
    );
  });
});

describe("app calls", () => {
  const app = (label: string, usd: number, unpricedModels: ReadonlyArray<string> = []) => ({
    label,
    usd,
    calls: 4,
    unpricedModels,
  });

  it("gives the dearest a line each and adds up the others", () => {
    const tree = makeScope({
      costUsd: 21.42,
      apps: [app("shell", 8), app("a", 5), app("b", 4), app("c", 2), app("d", 1)],
    });
    expect(formatThreadUsageSummary(makeUsage({ tree }))?.line).toBe(
      [
        "$21.42 · 412K · 18 turns · 23m",
        "App calls · $8",
        "App calls: a · $5",
        "App calls: b · $4",
        "Other app calls · $3",
      ].join("\n"),
    );
  });

  it("have a cost where no turn has one, and name a model without a price", () => {
    const tree = makeScope({
      unmeasuredTurns: 18,
      costUsd: 2,
      apps: [app("shell", 2, ["new-model"])],
    });
    expect(formatThreadUsageSummary(makeUsage({ tree }))).toMatchObject({
      priced: true,
      line: expect.stringContaining("$2+ "),
    });
    expect(formatThreadUsageSummary(makeUsage({ tree }))?.line).toContain(
      "App calls to new-model have no price",
    );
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
