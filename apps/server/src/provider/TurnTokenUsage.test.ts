import { describe, expect, it } from "vite-plus/test";
import {
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeTurnTokenUsage,
  withoutEarlierClaudeUsage,
  type ClaudeTurnRequests,
  recordClaudeTurnRequest,
  runningClaudeTurnTokenUsage,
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
    const running = runningClaudeTurnTokenUsage(requests, true);
    const stored = (hasSubagents: boolean) =>
      normalizeClaudeTurnTokenUsage(result, hasSubagents, "completed", [], { running });
    expect(stored(true)).toMatchObject({ usageStatus: "complete", inputTokens: 5 });
    expect(stored(true).modelUsage?.map((row) => [row.model, row.uncachedInputTokens])).toEqual([
      ["opus", 5],
      ["haiku", 70],
    ]);
    expect(stored(false).modelUsage).toBeUndefined();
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
