import { describe, expect, it } from "vite-plus/test";
import {
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeTurnTokenUsage,
  withoutEarlierClaudeUsage,
  type ClaudeTurnRequests,
  recordClaudeTurnRequest,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it("adds each Codex response once and excludes the prior resumed history", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const first = update(breakdown(1010, 505, 102), breakdown(10, 5, 2));
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(1030, 515, 108), breakdown(20, 10, 6)),
    );
    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 15,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("does not count a response twice after a late Codex snapshot from the previous turn", () => {
    const state = makeCodexTurnTokenUsageState();
    const previous = update(breakdown(100, 40, 20));
    state.activeTurnId = "current";
    // A restored report can still provide the first baseline, before this turn reports usage.
    accumulateCodexTurnTokenUsage(state, "previous", previous);
    accumulateCodexTurnTokenUsage(
      state,
      "current",
      update(breakdown(140, 60, 25), breakdown(30, 15, 4)),
    );
    accumulateCodexTurnTokenUsage(state, "previous", previous);
    accumulateCodexTurnTokenUsage(
      state,
      "current",
      update(breakdown(170, 75, 29), breakdown(30, 15, 4)),
    );
    expect(completeCodexTurnTokenUsage(state, "current", true)).toMatchObject({
      usageStatus: "complete",
      inputTokens: 70,
      cachedInputTokens: 35,
      outputTokens: 9,
    });
  });

  it("keeps previous responses when compaction resets Codex cumulative counters", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(20, 5, 3)));
    getCodexTurnAccumulator(state, "turn").hasSubagents = true;
    expect(completeCodexTurnTokenUsage(state, "turn", false)).toMatchObject({
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 120,
      cachedInputTokens: 45,
      outputTokens: 23,
    });
  });

  it("counts Claude cached input inside total input and bounds thinking output", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it.each(["failed", "interrupted", "completed"] as const)(
    "retains measured Claude steering usage as partial after %s without final usage",
    (status) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          status === "completed" ? { subtype: "success" } : undefined,
          true,
          status,
          [
            { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
            { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 },
          ],
        ),
      ).toEqual({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: true,
        inputTokens: 147,
        cachedInputTokens: 42,
        outputTokens: 23,
      });
    },
  );

  it.each([undefined])(
    "keeps unavailable Claude usage unavailable without measured segments (%s)",
    (usage) => {
      expect(
        normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed")
          .usageStatus,
      ).toBe("unavailable");
    },
  );

  it("measures Claude ledger growth only from a known, nondecreasing baseline", () => {
    const ledger = (output: number) =>
      claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 100, outputTokens: output } });
    expect(claudeLedgerDelta(ledger(10), ledger(25))).toMatchObject({
      inputTokens: 0,
      outputTokens: 15,
    });
    expect(claudeLedgerDelta(ledger(25), ledger(10))).toBeUndefined();
    expect(claudeLedgerDelta(undefined, ledger(10))).toBeUndefined();
    expect(claudeModelLedger({})).toBeUndefined();
  });

  it("stores Claude's ledger growth per model, cache reads and writes apart", () => {
    const entry = (input: number, read: number, write: number, output: number) => ({
      inputTokens: input,
      cacheReadInputTokens: read,
      cacheCreationInputTokens: write,
      outputTokens: output,
    });
    const growth = claudeLedgerDelta(
      claudeModelLedger({
        "claude-opus-5-5[1m]": entry(1, 10, 100, 5),
        "claude-haiku-4-5": entry(9, 9, 9, 9),
      }),
      claudeModelLedger({
        "claude-opus-5-5[1m]": entry(3, 50, 300, 25),
        "claude-opus-5-5": entry(4, 0, 0, 1),
        "claude-haiku-4-5": entry(9, 9, 9, 9),
      }),
    )!;
    const usage = { input_tokens: 2, cache_read_input_tokens: 40, output_tokens: 20 };
    const stored = (ledger: typeof growth) =>
      normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed", [], {
        ledger,
      });
    const row = {
      model: "claude-opus-5-5",
      uncachedInputTokens: 6,
      cachedInputTokens: 40,
      cacheCreationTokens: 200,
      outputTokens: 21,
    };
    expect(stored(growth)).toMatchObject({
      inputTokens: 42,
      outputTokens: 20,
      otherUsage: { inputTokens: 204, outputTokens: 1 },
      modelUsage: [row],
    });

    const { model, ...counts } = row;
    const earlier = (cacheCreationTokens: number, cachedInputTokens: number) =>
      new Map([
        [
          model,
          {
            ...counts,
            uncachedInputTokens: 0,
            cachedInputTokens,
            cacheCreationTokens,
            cacheCreation1hTokens: 0,
            outputTokens: 0,
          },
        ],
      ]);
    // An earlier stopped turn stored 150 of the cache writes; the other counts stay as reported.
    expect(stored(withoutEarlierClaudeUsage(growth, earlier(150, 0), usage))).toMatchObject({
      otherUsage: { inputTokens: 204, outputTokens: 1 },
      modelUsage: [{ ...row, cacheCreationTokens: 50 }],
    });
    // Less than the main agent's own counts would remain, so the ledger never held them.
    expect(withoutEarlierClaudeUsage(growth, earlier(200, 40), usage)).toBe(growth);
  });

  it("keeps the subagent use a Claude turn showed when the ledger has no baseline", () => {
    const requests: ClaudeTurnRequests = new Map();
    const record = (messageId: string, model: string, root: boolean, input_tokens: number) =>
      recordClaudeTurnRequest(requests, {
        messageId,
        model,
        root,
        usage: { input_tokens, output_tokens: 1 },
        source: "snapshot",
      });
    record("main", "opus", true, 5);
    record("helper", "haiku", false, 70);
    const result = { subtype: "success", usage: { input_tokens: 5, output_tokens: 1 } } as const;
    const stored = normalizeClaudeTurnTokenUsage(result, true, "completed", [], { requests });
    expect(stored).toMatchObject({ usageStatus: "complete", inputTokens: 5 });
    expect(stored.modelUsage?.map((row) => [row.model, row.uncachedInputTokens])).toEqual([
      ["opus", 5],
      ["haiku", 70],
    ]);
  });

  it("keeps what a Claude request's price depends on, and use no request shows apart", () => {
    const requests: ClaudeTurnRequests = new Map();
    const record = (messageId: string, read: number, hour: number, speed?: "fast") =>
      recordClaudeTurnRequest(requests, {
        messageId,
        model: "claude-haiku-5-5",
        root: true,
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: read,
          cache_creation_input_tokens: 1_000,
          cache_creation: { ephemeral_1h_input_tokens: hour },
          output_tokens: 10,
          speed,
        },
        source: "snapshot",
      });
    record("short", 60_000, 1_000);
    record("short-too", 70_000, 0);
    record("long", 150_000, 1_000);
    record("fast", 60_000, 1_000, "fast");
    const used = { inputTokens: 0, cacheReadInputTokens: 500_000, outputTokens: 50 };
    const ledger = claudeLedgerDelta(
      claudeModelLedger({ "claude-haiku-5-5": { inputTokens: 0, outputTokens: 0 } }),
      claudeModelLedger({ "claude-haiku-5-5": { ...used, cacheCreationInputTokens: 4_000 } }),
    );
    const usage = {
      input_tokens: 0,
      cache_read_input_tokens: 340_000,
      cache_creation_input_tokens: 4_000,
      output_tokens: 40,
    };
    const row = { model: "claude-haiku-5-5", uncachedInputTokens: 0 };
    expect(
      normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed", [], {
        ledger,
        requests,
      }).modelUsage,
    ).toEqual([
      {
        ...row,
        cachedInputTokens: 130_000,
        cacheCreationTokens: 2_000,
        cacheCreation1hTokens: 1_000,
        outputTokens: 20,
        modelCalls: 2,
      },
      {
        ...row,
        cachedInputTokens: 150_000,
        cacheCreationTokens: 1_000,
        cacheCreation1hTokens: 1_000,
        outputTokens: 10,
        modelCalls: 1,
      },
      {
        ...row,
        cachedInputTokens: 60_000,
        cacheCreationTokens: 1_000,
        cacheCreation1hTokens: 1_000,
        outputTokens: 10,
        modelCalls: 1,
        speed: "fast",
      },
      { ...row, cachedInputTokens: 160_000, cacheCreationTokens: 0, outputTokens: 10 },
    ]);
  });

  it("splits a Codex turn's short and long prompts, and use of unreported responses", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const add = (total: number, last: number) =>
      accumulateCodexTurnTokenUsage(
        state,
        "turn",
        update(breakdown(total, 0, 0), breakdown(last, 0, 0)),
      );
    add(200_000, 200_000);
    add(500_000, 300_000);
    // The next two responses arrive as one update that names only the newest.
    add(900_000, 210_000);
    const usage = completeCodexTurnTokenUsage(state, "turn", true, "gpt");
    expect(usage.inputTokens).toBe(900_000);
    expect(usage.modelUsage?.map((row) => [row.uncachedInputTokens, row.modelCalls])).toEqual([
      [200_000, 1],
      [300_000, 1],
      [210_000, 1],
      [190_000, undefined],
    ]);
  });

  it("adds Claude steering segments to the final measured result once", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: "complete", inputTokens: 9, outputTokens: 5 });
  });
});
