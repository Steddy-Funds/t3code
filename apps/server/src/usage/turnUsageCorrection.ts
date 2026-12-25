import type { TurnTokenUsage } from "@t3tools/contracts";
import type { UsageRecord, UsageSpeed } from "@t3tools/provider-core/server/usage";

import {
  addCounts,
  addRequest,
  combineCounts,
  countsBeyond,
  hasTokens,
  inputOf,
  type ModelRequest,
  modelUsageRows,
  NO_TOKENS,
  type RequestGroups,
  type TokenCounts,
} from "./turnModelUsage.ts";

export interface SessionLog {
  readonly path: string;
  /** The session's own log, not one of a subagent it started. */
  readonly main: boolean;
  readonly records: ReadonlyArray<UsageRecord>;
}

export interface LoggedRequest extends ModelRequest {
  readonly timestampMs: number;
  readonly reasoningTokens: number;
  readonly main: boolean;
  readonly log: string;
}

/**
 * A session's requests in time order, each once with the highest count any copy of it shows. Those a
 * fork's log copied from the session it was forked off count there.
 */
export function loggedRequests(
  logs: ReadonlyArray<SessionLog>,
  speeds: ReadonlyMap<UsageRecord, UsageSpeed> = new Map(),
): ReadonlyArray<LoggedRequest> {
  const requests = new Map<string, LoggedRequest>();
  for (const { path, main, records } of logs) {
    for (const record of records) {
      if (record.copied === true) continue;
      const { reasoningTokens, ...totals } = record.totals;
      const counts = { ...totals, cacheCreation1hTokens: record.cacheCreation1hTokens ?? 0 };
      const key = record.dedupeKey ?? JSON.stringify([record.timestampMs, record.model, counts]);
      const same = requests.get(key);
      requests.set(key, {
        model: record.model,
        speed: speeds.get(record) ?? record.speed,
        main: same?.main ?? main,
        log: same?.log ?? path,
        timestampMs: Math.min(record.timestampMs, same?.timestampMs ?? record.timestampMs),
        reasoningTokens: Math.max(reasoningTokens, same?.reasoningTokens ?? 0),
        counts: combineCounts(counts, same?.counts ?? NO_TOKENS, Math.max),
      });
    }
  }
  return [...requests.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

export interface SessionTurn {
  readonly id: string;
  readonly startedMs: number;
  /** Null while it runs. */
  readonly endedMs: number | null;
  readonly usage: TurnTokenUsage | null;
}

const sumCounts = (requests: ReadonlyArray<ModelRequest>) =>
  requests.reduce((total, { counts }) => addCounts(total, counts), NO_TOKENS);

const byModel = (requests: ReadonlyArray<ModelRequest>) => {
  const models = new Map<string, TokenCounts>();
  for (const { model, counts } of requests) {
    models.set(model, addCounts(models.get(model) ?? NO_TOKENS, counts));
  }
  return models;
};

/** A suggestion or compaction prompt is the conversation so far and a short instruction. */
const UNLOGGED_PROMPT_MARGIN = 1.1;

/**
 * What a turn recorded beyond the requests logged since the turn before it ended. The logs leave out
 * prompt suggestions and compactions, and each re-reads the conversation so far, so this holds at
 * most one such prompt for the turn, one per compaction (the prompt then drops) and one per
 * subagent. Older turns recorded a resumed session's whole history here again; the limit cuts that.
 */
function unloggedUse(
  usage: TurnTokenUsage | null,
  logged: ReadonlyArray<LoggedRequest>,
  compactions: number,
  lastPrompt: LoggedRequest | undefined,
): ReadonlyMap<string, TokenCounts> {
  const main = logged.filter((request) => request.main);
  const prompts = [...main, ...(lastPrompt === undefined ? [] : [lastPrompt])];
  const largest = prompts.toSorted((a, b) => inputOf(b.counts) - inputOf(a.counts))[0];
  if (usage === null || largest === undefined) return new Map();

  const rest = new Map<string, TokenCounts>();
  if (usage.modelUsage !== undefined && usage.modelUsage.length > 0) {
    const seen = byModel(logged);
    const recorded = byModel(
      usage.modelUsage.map(({ model, ...counts }) => ({
        model,
        speed: "standard" as const,
        counts: { ...counts, cacheCreation1hTokens: counts.cacheCreation1hTokens ?? 0 },
      })),
    );
    for (const [model, counts] of recorded) {
      rest.set(model, countsBeyond(counts, seen.get(model) ?? NO_TOKENS));
    }
  } else if (usage.otherUsage !== undefined) {
    const seen = sumCounts(logged);
    const { inputTokens, outputTokens } = usage.otherUsage;
    rest.set(largest.model, {
      ...NO_TOKENS,
      cachedInputTokens: Math.max(0, (usage.inputTokens ?? 0) + inputTokens - inputOf(seen)),
      outputTokens: Math.max(0, (usage.outputTokens ?? 0) + outputTokens - seen.outputTokens),
    });
  }

  const subagents = new Set(logged.filter(({ main }) => !main).map(({ log }) => log)).size;
  const limit = (1 + compactions + subagents) * inputOf(largest.counts) * UNLOGGED_PROMPT_MARGIN;
  const input = [...rest.values()].reduce((total, counts) => total + inputOf(counts), 0);
  if (input <= limit) return rest;
  return new Map(
    [...rest].map(([model, counts]) => [
      model,
      combineCounts(counts, NO_TOKENS, (count) => Math.round((count * limit) / input)),
    ]),
  );
}

/** Usage of a turn whose recorded tokens are in requests the session's other turns hold. */
const COUNTED_ELSEWHERE: TurnTokenUsage = {
  usageStatus: "partial",
  usageScope: "main_agent",
  inputTokens: 0,
  outputTokens: 0,
  hasSubagents: false,
};

const recordedTokens = (usage: TurnTokenUsage | null) =>
  (usage?.inputTokens ?? 0) +
  (usage?.outputTokens ?? 0) +
  (usage?.otherUsage?.inputTokens ?? 0) +
  (usage?.otherUsage?.outputTokens ?? 0);

/** The last consecutive requests of `main` before a turn ended that add up to exactly its record. */
function recordedRun(
  main: ReadonlyArray<LoggedRequest>,
  endedMs: number,
  usage: TurnTokenUsage,
): ReadonlyArray<LoggedRequest> {
  let end = main.findLastIndex((request) => request.timestampMs <= endedMs) + 1;
  let input = 0;
  let output = 0;
  for (let start = end - 1; start >= 0; start -= 1) {
    input += inputOf(main[start]!.counts);
    output += main[start]!.counts.outputTokens;
    while (input > usage.inputTokens!) {
      end -= 1;
      input -= inputOf(main[end]!.counts);
      output -= main[end]!.counts.outputTokens;
    }
    if (input === usage.inputTokens && output === usage.outputTokens) return main.slice(start, end);
  }
  return [];
}

/**
 * What each ended turn of one session used by its logs, or null where they lack it and its record
 * stands. A request goes to the turn it was made in, or to the one that started the subagent, or to
 * the last before it. Requests older than the first turn are of no turn here.
 */
export function correctSessionTurns(
  sessionTurns: ReadonlyArray<SessionTurn>,
  sessionRequests: ReadonlyArray<LoggedRequest>,
): ReadonlyMap<string, TurnTokenUsage | null> {
  const turns = sessionTurns.toSorted((a, b) => a.startedMs - b.startedMs);
  const firstMs = turns[0]?.startedMs ?? Number.POSITIVE_INFINITY;
  const requests = sessionRequests.filter((request) => request.timestampMs >= firstMs);

  const starters = new Map<string, number>();
  const own = turns.map((): LoggedRequest[] => []);
  let at = 0;
  for (const request of requests) {
    while (at + 1 < turns.length && turns[at + 1]!.startedMs <= request.timestampMs) at += 1;
    if (!request.main && !starters.has(request.log)) starters.set(request.log, at);
    const inside = request.timestampMs <= (turns[at]!.endedMs ?? Number.POSITIVE_INFINITY);
    own[inside || request.main ? at : starters.get(request.log)!]!.push(request);
  }

  // A Claude wake that waited for its run was stored as of its replay, after the requests it made.
  const mainRequests = requests.filter((request) => request.main);
  const runs = new Map<number, ReadonlySet<LoggedRequest>>();
  const moved = new Set<LoggedRequest>();
  for (const [index, { endedMs, usage }] of turns.entries()) {
    if (endedMs === null || usage === null || (usage.inputTokens ?? 0) === 0) continue;
    if (own[index]!.some((request) => request.main)) continue;
    const run = recordedRun(mainRequests, endedMs, usage);
    if (run.length === 0 || run.some((request) => moved.has(request))) continue;
    runs.set(index, new Set(run));
    for (const request of run) moved.add(request);
  }

  const corrected = new Map<string, TurnTokenUsage | null>();
  // Each log's prompt size and the session's last main request, as of the turn being counted.
  const promptSizes = new Map<string, number>();
  let lastPrompt: LoggedRequest | undefined;
  let windowStart = 0;
  // Main input the turns so far got beyond their records.
  let surplus = 0;
  for (const [index, { id, endedMs, usage }] of turns.entries()) {
    const run = runs.get(index);
    const mine = own[index]!.filter((request) => !moved.has(request)).concat(...(run ?? []));
    const main = mine.filter((request) => request.main);
    const recordedInput = usage?.inputTokens ?? 0;
    surplus += Math.max(0, inputOf(sumCounts(main)) - recordedInput);
    if (endedMs === null) continue;
    let windowEnd = windowStart;
    while (windowEnd < requests.length && requests[windowEnd]!.timestampMs <= endedMs) {
      windowEnd += 1;
    }
    const logged = requests.slice(windowStart, windowEnd);
    windowStart = windowEnd;
    let compactions = 0;
    for (const { log, counts } of logged) {
      if (inputOf(counts) < (promptSizes.get(log) ?? 0) / 2) compactions += 1;
      promptSizes.set(log, inputOf(counts));
    }
    // A turn around this one has already taken this one's requests out of the window.
    const seen = mine.filter(
      (request) => run?.has(request) === true || request.timestampMs <= endedMs,
    );
    const unlogged = unloggedUse(
      usage,
      [...new Set([...logged, ...seen])],
      compactions,
      lastPrompt,
    );
    lastPrompt = logged.findLast((request) => request.main) ?? lastPrompt;

    const groups: RequestGroups = new Map();
    for (const request of mine) addRequest(groups, request);
    if (main.length === 0 && recordedInput > 0) {
      // The turns before it got its requests by time, so they hold that much beyond their records.
      const held = surplus >= recordedInput;
      if (held) surplus -= recordedInput;
      corrected.set(
        id,
        held
          ? {
              ...COUNTED_ELSEWHERE,
              hasSubagents: mine.length > 0,
              modelUsage: modelUsageRows(groups),
            }
          : null,
      );
      continue;
    }
    const modelUsage = modelUsageRows(groups, unlogged);
    if (modelUsage.length === 0) {
      const held = recordedTokens(usage) > 0 && lastPrompt !== undefined;
      corrected.set(id, held ? COUNTED_ELSEWHERE : null);
      continue;
    }
    const counts = sumCounts(main);
    const { otherUsage: _replaced, ...recorded } = usage ?? {
      usageStatus: "partial" as const,
      usageScope: "main_agent" as const,
      hasSubagents: false,
    };
    corrected.set(id, {
      ...recorded,
      ...(recorded.inputTokens === undefined && hasTokens(counts)
        ? {
            usageStatus: "partial" as const,
            inputTokens: inputOf(counts),
            cachedInputTokens: counts.cachedInputTokens,
            cacheCreationTokens: counts.cacheCreationTokens,
            outputTokens: counts.outputTokens,
            reasoningTokens: main.reduce((total, request) => total + request.reasoningTokens, 0),
            models: [...new Set(main.map((request) => request.model))],
          }
        : {}),
      hasSubagents: recorded.hasSubagents || mine.length > main.length,
      modelUsage,
    });
  }
  return corrected;
}

/**
 * Tokens a corrected session counts beyond its log: the requests its turns were given, and the
 * records kept where the log lacks a turn, less one unlogged prompt each. Anything here with a whole
 * log was counted twice.
 */
export function countedBeyondLog(
  turns: ReadonlyArray<SessionTurn>,
  requests: ReadonlyArray<LoggedRequest>,
  corrected: ReadonlyMap<string, TurnTokenUsage | null>,
): number {
  const total = (counts: TokenCounts) => inputOf(counts) + counts.outputTokens;
  const firstMs = Math.min(...turns.map((turn) => turn.startedMs));
  let beyond = 0;
  let largest = 0;
  for (const { main, timestampMs, counts } of requests) {
    if (timestampMs < firstMs) continue;
    beyond -= total(counts);
    if (main) largest = Math.max(largest, inputOf(counts));
  }
  for (const { id, usage } of turns) {
    const correction = corrected.get(id);
    if (correction === undefined) continue;
    if (correction === null) {
      const own = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
      beyond +=
        own +
        Math.max(0, recordedTokens(usage) - own - Math.round(largest * UNLOGGED_PROMPT_MARGIN));
      continue;
    }
    for (const { modelCalls, ...counts } of correction.modelUsage ?? []) {
      if (modelCalls === undefined) continue;
      beyond += total({ ...counts, cacheCreation1hTokens: counts.cacheCreation1hTokens ?? 0 });
    }
  }
  return Math.max(0, beyond);
}
