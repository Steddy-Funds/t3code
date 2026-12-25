import {
  EnvironmentId,
  THREAD_USAGE_LARGEST_LIMIT,
  THREAD_USAGE_READ_MAX_THREADS,
  ThreadId,
  type ThreadUsage,
  type ThreadUsageApp,
  type ThreadUsageCounted,
  type ThreadUsageEntry,
  type ThreadUsageInput,
  type ThreadUsageLargest,
  type ThreadUsageModel,
  ThreadUsageRead,
  type ThreadUsageScope,
  type ThreadUsageUncounted,
  type TurnTokenUsage,
  UsageReadError,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ThreadAppUsage from "../appKeys/ThreadAppUsage.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  type ProjectionThreadUsageRecords,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { TurnUsageCorrections } from "./TurnUsageCorrections.ts";
import { type UsagePriceDetail, type UsagePricer, UsageService } from "./UsageService.ts";

const UNKNOWN_MODEL = "unknown";
const ONE_HOUR_MS = 3_600_000;

const LinkedReadKey = Schema.fromJsonString(
  Schema.Struct({
    environmentId: EnvironmentId,
    threadIds: Schema.Array(ThreadId),
    since: Schema.optional(Schema.String),
    timeoutMs: Schema.Number,
  }),
);
const encodeLinkedReadKey = Schema.encodeSync(LinkedReadKey);
const decodeLinkedReadKey = Schema.decodeSync(LinkedReadKey);

const emptyTotals = (): UsageTokenTotals => ({
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

const addTotals = (a: UsageTokenTotals, b: UsageTokenTotals): UsageTokenTotals => ({
  uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  reasoningTokens: a.reasoningTokens + b.reasoningTokens,
});

const sumOf = (totals: UsageTokenTotals) =>
  totals.uncachedInputTokens +
  totals.cachedInputTokens +
  totals.cacheCreationTokens +
  totals.outputTokens;

export const appsByLabel = (rows: ReadonlyArray<ThreadUsageApp>) => {
  const apps = new Map<string, ThreadUsageApp>();
  for (const row of rows) {
    const same = apps.get(row.label);
    apps.set(row.label, same === undefined ? row : ThreadAppUsage.addAppCalls(same, row));
  }
  return [...apps.values()].sort((a, b) => b.usd - a.usd);
};

interface ModelTotals {
  readonly model: string | null;
  readonly totals: UsageTokenTotals;
  readonly detail?: UsagePriceDetail;
}

/**
 * What a turn used, by model. The provider's own per-model split wins. Without one, input holds the
 * cache reads and writes, and work beyond the main agent reports only input and output: prompt
 * suggestions and compaction re-read the main agent's cached prefix, so their input counts as cache
 * reads, while native subagents build prefixes of their own and take the main agent's cache mix.
 */
export function turnUsageByModel(
  usage: TurnTokenUsage,
  promptCacheTtlMs: number | null = null,
): ReadonlyArray<ModelTotals> | null {
  // An older record does not split its cache writes by lifetime. The main agent's have the one of its
  // last request.
  const mainWrites1h = promptCacheTtlMs === ONE_HOUR_MS ? (usage.cacheCreationTokens ?? 0) : 0;
  if (usage.modelUsage !== undefined && usage.modelUsage.length > 0) {
    const split = usage.modelUsage.some((row) => row.modelCalls !== undefined);
    let unassigned = split ? 0 : mainWrites1h;
    return usage.modelUsage.map(
      ({ model, cacheCreation1hTokens, modelCalls, speed, ...counts }, index) => {
        const older = usage.models?.includes(model)
          ? Math.min(unassigned, counts.cacheCreationTokens)
          : 0;
        unassigned -= older;
        return {
          model,
          totals: { ...counts, reasoningTokens: index === 0 ? (usage.reasoningTokens ?? 0) : 0 },
          detail: { cacheCreation1hTokens: cacheCreation1hTokens ?? older, modelCalls, speed },
        };
      },
    );
  }
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return null;
  const input = usage.inputTokens ?? 0;
  const cached = Math.min(usage.cachedInputTokens ?? 0, input);
  const creation = Math.min(usage.cacheCreationTokens ?? 0, input - cached);
  const otherInput = usage.otherUsage?.inputTokens ?? 0;
  const mixed = usage.hasSubagents && input > 0;
  const otherCached = mixed ? Math.round((otherInput * cached) / input) : otherInput;
  const otherCreation = mixed ? Math.round((otherInput * creation) / input) : 0;
  return [
    {
      model: usage.models?.[0] ?? null,
      totals: {
        uncachedInputTokens: input - cached - creation + (otherInput - otherCached - otherCreation),
        cachedInputTokens: cached + otherCached,
        cacheCreationTokens: creation + otherCreation,
        outputTokens: (usage.outputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0),
        reasoningTokens: usage.reasoningTokens ?? 0,
      },
      ...(mainWrites1h > 0
        ? { detail: { cacheCreation1hTokens: Math.min(mainWrites1h, creation) } }
        : {}),
    },
  ];
}

/**
 * Sums one set of threads' provider turns. Work with no reported model is priced at the thread's
 * selected one.
 */
export function summarizeThreadUsage(
  records: Pick<ProjectionThreadUsageRecords, "threads" | "providerTurns" | "toolCalls"> & {
    readonly apps?: ReadonlyMap<ThreadId, ReadonlyArray<ThreadUsageApp>>;
  },
  threadIds: ReadonlySet<ThreadId>,
  pricer: Pick<UsagePricer, "price">,
): ThreadUsageScope {
  const byModel = new Map<string, UsageTokenTotals>();
  let providerTurns = 0;
  let unmeasuredTurns = 0;
  let unpricedTurns = 0;
  let costUsd = 0;
  let activeMs = 0;
  let first: { readonly ms: number; readonly at: string } | null = null;
  let last: { readonly ms: number; readonly at: string } | null = null;
  const costs = new Map<string, number | null>();

  for (const turn of records.providerTurns) {
    if (!threadIds.has(turn.threadId)) continue;
    providerTurns += 1;
    const startedMs = turn.startedAt === null ? Number.NaN : Date.parse(turn.startedAt);
    const completedMs = turn.completedAt === null ? Number.NaN : Date.parse(turn.completedAt);
    if (turn.startedAt !== null && Number.isFinite(startedMs)) {
      if (first === null || startedMs < first.ms) first = { ms: startedMs, at: turn.startedAt };
      if (last === null || startedMs > last.ms) last = { ms: startedMs, at: turn.startedAt };
      if (Number.isFinite(completedMs)) activeMs += Math.max(0, completedMs - startedMs);
    }
    if (turn.completedAt !== null && Number.isFinite(completedMs)) {
      if (last === null || completedMs > last.ms) last = { ms: completedMs, at: turn.completedAt };
    }

    const used = (
      turn.usage === null ? null : turnUsageByModel(turn.usage, turn.promptCacheTtlMs)
    )?.filter(({ totals }) => sumOf(totals) > 0);
    if (used === undefined || used.length === 0) {
      // One that did nothing, such as a turn stopped before it reached a model, cost nothing.
      if (turn.workedUncounted) unmeasuredTurns += 1;
      continue;
    }
    let priced = true;
    for (const { model: reported, totals, detail } of used) {
      const model = reported ?? records.threads.get(turn.threadId)?.model ?? UNKNOWN_MODEL;
      byModel.set(model, addTotals(byModel.get(model) ?? emptyTotals(), totals));
      const cost = model === UNKNOWN_MODEL ? null : pricer.price(model, totals, detail);
      if (cost === null) {
        priced = false;
        costs.set(model, null);
      } else if (costs.get(model) !== null) {
        costs.set(model, (costs.get(model) ?? 0) + cost);
      }
    }
    if (!priced) unpricedTurns += 1;
  }

  const models: ThreadUsageModel[] = [];
  let totals = emptyTotals();
  for (const [model, modelTotals] of byModel) {
    const modelCost = costs.get(model) ?? null;
    totals = addTotals(totals, modelTotals);
    if (modelCost !== null) costUsd += modelCost;
    models.push({ model, totals: modelTotals, costUsd: modelCost });
  }
  models.sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));

  const apps = appsByLabel([...threadIds].flatMap((id) => records.apps?.get(id) ?? []));
  for (const { usd } of apps) costUsd += usd;

  let toolCalls = 0;
  for (const threadId of threadIds) toolCalls += records.toolCalls.get(threadId) ?? 0;

  return {
    threads: threadIds.size,
    totals,
    costUsd,
    models,
    ...(apps.length === 0 ? {} : { apps }),
    providerTurns,
    unmeasuredTurns,
    unpricedTurns,
    toolCalls,
    activeMs,
    firstActivityAt: first?.at ?? null,
    lastActivityAt: last?.at ?? null,
  };
}

const earliest = (a: string | null, b: string | null) =>
  a === null || (b !== null && Date.parse(b) < Date.parse(a)) ? b : a;
const latest = (a: string | null, b: string | null) =>
  a === null || (b !== null && Date.parse(b) > Date.parse(a)) ? b : a;

/** Adds what a linked environment counted and priced itself. */
function addThreadUsageScopes(a: ThreadUsageScope, b: ThreadUsageScope): ThreadUsageScope {
  const models = new Map(a.models.map((model) => [model.model, model]));
  for (const model of b.models) {
    const same = models.get(model.model);
    models.set(
      model.model,
      same === undefined
        ? model
        : {
            model: model.model,
            totals: addTotals(same.totals, model.totals),
            costUsd:
              same.costUsd === null || model.costUsd === null ? null : same.costUsd + model.costUsd,
          },
    );
  }
  const rows = [...models.values()].sort((x, y) => (y.costUsd ?? 0) - (x.costUsd ?? 0));
  const apps = appsByLabel([...(a.apps ?? []), ...(b.apps ?? [])]);
  return {
    threads: a.threads + b.threads,
    totals: addTotals(a.totals, b.totals),
    costUsd: a.costUsd + b.costUsd,
    models: rows,
    ...(apps.length === 0 ? {} : { apps }),
    providerTurns: a.providerTurns + b.providerTurns,
    unmeasuredTurns: a.unmeasuredTurns + b.unmeasuredTurns,
    unpricedTurns: a.unpricedTurns + b.unpricedTurns,
    toolCalls: a.toolCalls + b.toolCalls,
    activeMs: a.activeMs + b.activeMs,
    firstActivityAt: earliest(a.firstActivityAt, b.firstActivityAt),
    lastActivityAt: latest(a.lastActivityAt, b.lastActivityAt),
  };
}

/** The thread and all under it here, then the top-level threads those started and all under them. */
function usageTree(
  threads: ProjectionThreadUsageRecords["threads"],
  threadId: ThreadId,
): { readonly tree: ReadonlySet<ThreadId>; readonly launched: ReadonlySet<ThreadId> } {
  const below = new Map<ThreadId, ThreadId[]>();
  const started = new Map<ThreadId, ThreadId[]>();
  const push = (map: Map<ThreadId, ThreadId[]>, key: ThreadId, id: ThreadId) => {
    const ids = map.get(key);
    if (ids === undefined) map.set(key, [id]);
    else ids.push(id);
  };
  for (const thread of threads.values()) {
    if (thread.parentThreadId !== null) push(below, thread.parentThreadId, thread.id);
    if (thread.launchedBy !== null) push(started, thread.launchedBy, thread.id);
  }
  const tree = new Set([threadId]);
  for (const id of tree) for (const child of below.get(id) ?? []) tree.add(child);
  const launched = new Set<ThreadId>();
  for (const id of tree) for (const other of started.get(id) ?? []) launched.add(other);
  for (const id of launched) {
    for (const child of below.get(id) ?? []) launched.add(child);
    for (const other of started.get(id) ?? []) launched.add(other);
  }
  // A thread is never its own work's child, whatever a record says.
  for (const id of tree) launched.delete(id);
  return { tree, launched };
}

const dearest = (rows: ReadonlyArray<ThreadUsageLargest>) =>
  rows
    .filter((row) => row.costUsd > 0)
    .sort((a, b) => b.costUsd - a.costUsd)
    .slice(0, THREAD_USAGE_LARGEST_LIMIT);

const mergeCounted = (rows: ReadonlyArray<ThreadUsageCounted>) => {
  const byThread = new Map<string, ThreadUsageCounted>();
  for (const row of rows) byThread.set(`${row.environmentId} ${row.threadId}`, row);
  return [...byThread.values()];
};

const mergeMachines = (rows: ReadonlyArray<ThreadUsageMachine>) => {
  const byEnvironment = new Map<EnvironmentId, ThreadUsageMachine>();
  for (const row of rows) {
    const costUsd = row.costUsd + (byEnvironment.get(row.environmentId)?.costUsd ?? 0);
    byEnvironment.set(row.environmentId, { ...row, costUsd });
  }
  return [...byEnvironment.values()];
};

const mergeUncounted = (rows: ReadonlyArray<ThreadUsageUncounted>) => {
  const byEnvironment = new Map<string, ThreadUsageUncounted>();
  for (const row of rows) {
    const same = byEnvironment.get(row.environmentId);
    byEnvironment.set(row.environmentId, {
      ...row,
      threads: row.threads + (same?.threads ?? 0),
    });
  }
  return [...byEnvironment.values()];
};

/** The narrowest modes a call can carry; the linked environment admits the read at any mode. */
const READ_ONLY_LIMITS = { runtimeMode: "approval-required", interactionMode: "plan" } as const;
const LINKED_READ_TIMEOUT_MS = 5_000;
/** What a linked environment gets of that for its own links, so it answers before this one gives up. */
const NEXT_HOP_SHARE = 0.75;
/** With less than this no further environment is asked, which also ends any circle of links. */
const MIN_LINKED_READ_MS = 1_000;
/** Every view and sweep of a tree shares one read of a linked environment for this long. */
const LINKED_READ_TTL = Duration.seconds(30);

const endedAfter = (
  turns: ProjectionThreadUsageRecords["providerTurns"],
  since: string | undefined,
) => {
  if (since === undefined) return turns;
  const sinceMs = Date.parse(since);
  return turns.filter(
    ({ completedAt }) => completedAt === null || Date.parse(completedAt) > sinceMs,
  );
};

const turnsCostUsd = ({ costUsd, apps = [] }: ThreadUsageScope) =>
  Math.max(
    0,
    apps.reduce((left, app) => left - app.usd, costUsd),
  );

export interface ThreadUsageTreesInput {
  /**
   * With `since`, an ISO time, a thread's figures count turns that ended after it or still run; a
   * turn that spans it counts whole.
   */
  readonly threads: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly since?: string | undefined;
  }>;
  /** How long linked environments may take, when this read is itself one of a linked environment. */
  readonly withinMs?: number | undefined;
  /** Names no thread of another environment; the totals still hold their use. */
  readonly ownNamesOnly?: boolean | undefined;
}

export interface ThreadUsageMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly costUsd: number;
}

export interface ThreadUsageTree extends ThreadUsageEntry {
  readonly counted: ReadonlyArray<ThreadUsageCounted>;
  readonly machines: ReadonlyArray<ThreadUsageMachine>;
}

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly read: (input: ThreadUsageInput) => Effect.Effect<ThreadUsage, UsageReadError>;
    /** Each thread with everything under it, linked environments included. Missing ones are left out. */
    readonly readTrees: (
      input: ThreadUsageTreesInput,
    ) => Effect.Effect<ReadonlyArray<ThreadUsageTree>, UsageReadError>;
    readonly turnsUsd: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly since: string;
    }) => Effect.Effect<number, UsageReadError>;
  }
>()("t3/usage/ThreadUsageService") {}

type LinkedAnswer = ReadonlyMap<ThreadId, ThreadUsageEntry>;

export interface ThreadUsageSources {
  readonly environmentId: EnvironmentId;
  readonly records: ProjectionStoreV2["Service"]["getThreadUsageRecords"];
  readonly corrections: TurnUsageCorrections["Service"]["forThreads"];
  readonly appCalls: ThreadAppUsage.ThreadAppUsage["Service"]["forThreads"];
  readonly pricer: UsageService["Service"]["pricer"];
  readonly callPeer: PeerMcpClient.PeerMcpClient["Service"]["call"];
}

export const make = Effect.fn("ThreadUsageService.make")(function* (sources: ThreadUsageSources) {
  const hereId = sources.environmentId;

  // A failure is an answer here: the threads it hid are reported as not counted.
  const linkedReads = yield* Cache.make({
    capacity: 256,
    timeToLive: LINKED_READ_TTL,
    lookup: (key: string) => {
      const { environmentId, threadIds, since, timeoutMs } = decodeLinkedReadKey(key);
      return Effect.forEach(
        Arr.chunksOf(threadIds, THREAD_USAGE_READ_MAX_THREADS),
        (ids) =>
          sources.callPeer({
            environmentId,
            tool: "t3_thread_usage",
            arguments: {
              threadIds: ids,
              withinMs: Math.floor(timeoutMs * NEXT_HOP_SHARE),
              ...(since === undefined ? {} : { since }),
            },
            limits: READ_ONLY_LIMITS,
            success: ThreadUsageRead,
            requires: {
              capability: "threadUsageTree",
              refused: "runs a T3 Code version that does not report its threads' usage.",
            },
          }),
        { concurrency: 2 },
      ).pipe(
        Effect.map((reads) => reads.flatMap((read) => read.threads)),
        Effect.timeout(Duration.millis(timeoutMs)),
        Effect.tapError((error) =>
          Effect.logDebug("A linked environment's thread usage could not be read.").pipe(
            Effect.annotateLogs({ environmentId, error: error._tag }),
          ),
        ),
        Effect.option,
      );
    },
  });

  const readLinked = Effect.fnUntraced(function* (
    remoteThreads: ProjectionThreadUsageRecords["remoteThreads"],
    since: string | undefined,
    timeoutMs: number,
  ) {
    if (timeoutMs < MIN_LINKED_READ_MS) return new Map<EnvironmentId, LinkedAnswer>();
    const byEnvironment = new Map<EnvironmentId, Set<ThreadId>>();
    for (const { environmentId, threadId } of remoteThreads) {
      const ids = byEnvironment.get(environmentId);
      if (ids === undefined) byEnvironment.set(environmentId, new Set([threadId]));
      else ids.add(threadId);
    }
    const answers = yield* Effect.forEach(
      byEnvironment,
      ([environmentId, ids]) =>
        Cache.get(
          linkedReads,
          encodeLinkedReadKey({ environmentId, threadIds: [...ids].sort(), since, timeoutMs }),
        ).pipe(Effect.map((answer) => [environmentId, answer] as const)),
      { concurrency: "unbounded" },
    );
    return new Map<EnvironmentId, LinkedAnswer>(
      answers.map(([environmentId, answer]) => [
        environmentId,
        new Map(Option.getOrElse(answer, () => []).map((entry) => [entry.threadId, entry])),
      ]),
    );
  });

  /** The threads' records, each turn with what the provider's logs corrected of its usage. */
  const correctedRecords = Effect.fnUntraced(function* (
    threadIds: ReadonlyArray<ThreadId>,
    options?: { readonly alone?: boolean },
  ) {
    const records = yield* sources.records(threadIds, options);
    const corrections = yield* sources.corrections([...records.threads.keys()]);
    if (corrections.size === 0) return records;
    return {
      ...records,
      providerTurns: records.providerTurns.map((turn) => {
        const correction = corrections.get(turn.id);
        return correction === undefined || correction.completedAt !== turn.completedAt
          ? turn
          : { ...turn, usage: correction.usage };
      }),
    };
  });

  const scanFailed = (cause: unknown) =>
    new UsageReadError({ reason: "scanFailed", detail: "Thread usage could not be read.", cause });

  const readRecords = Effect.fnUntraced(function* (
    threadIds: ReadonlyArray<ThreadId>,
    options?: { readonly alone?: boolean },
  ) {
    return yield* Effect.all(
      [correctedRecords(threadIds, options).pipe(Effect.mapError(scanFailed)), sources.pricer],
      { concurrency: 2 },
    );
  });

  const appCallsOf = (threadIds: ReadonlyArray<ThreadId>, since?: string) =>
    sources
      .appCalls(
        threadIds,
        since === undefined ? undefined : Option.getOrUndefined(DateTime.make(since)),
      )
      .pipe(Effect.mapError(scanFailed));

  const load = Effect.fnUntraced(function* (input: ThreadUsageTreesInput) {
    const startedMs = yield* Clock.currentTimeMillis;
    const [records, pricer] = yield* readRecords([
      ...new Set(input.threads.map(({ threadId }) => threadId)),
    ]);
    const trees = input.threads.flatMap(({ threadId: id, since }) =>
      records.threads.has(id) ? [{ id, since, ...usageTree(records.threads, id) }] : [],
    );
    // What reading here took comes off the time the asking environment waits. Rounded, so reads share.
    const timeoutMs =
      input.withinMs === undefined
        ? LINKED_READ_TIMEOUT_MS
        : Math.min(
            Math.floor((input.withinMs - ((yield* Clock.currentTimeMillis) - startedMs)) / 250) *
              250,
            LINKED_READ_TIMEOUT_MS,
          );

    const periodSince = Effect.fnUntraced(function* (since: string | undefined) {
      const wanted = new Set(
        trees.flatMap((one) => (one.since === since ? [...one.tree, ...one.launched] : [])),
      );
      const [apps, linked] = yield* Effect.all(
        [
          appCallsOf([...records.threads.keys()], since),
          readLinked(
            records.remoteThreads.filter((remote) => wanted.has(remote.parentThreadId)),
            since,
            timeoutMs,
          ),
        ],
        { concurrency: 2 },
      );
      const turns = Map.groupBy(endedAfter(records.providerTurns, since), (turn) => turn.threadId);
      const summarize = (ids: ReadonlySet<ThreadId>) =>
        summarizeThreadUsage(
          { ...records, apps, providerTurns: [...ids].flatMap((id) => turns.get(id) ?? []) },
          ids,
          pricer,
        );
      const alone = new Map<ThreadId, ThreadUsageScope>();
      const summarizeAlone = (id: ThreadId) => {
        const known = alone.get(id) ?? summarize(new Set([id]));
        alone.set(id, known);
        return known;
      };
      return { linked, summarize, summarizeAlone };
    });
    const periods = new Map(
      yield* Effect.forEach(
        new Set(trees.map(({ since }) => since)),
        (since) => Effect.map(periodSince(since), (period) => [since, period] as const),
        { concurrency: 4 },
      ),
    );

    const entries = trees.flatMap(({ id, since, tree, launched }): Array<ThreadUsageTree> => {
      const period = periods.get(since);
      if (period === undefined) return [];
      const { linked, summarize, summarizeAlone } = period;
      const uncounted: ThreadUsageUncounted[] = [];
      const largest = [...tree].map((threadId) => ({
        environmentId: hereId,
        threadId,
        title: records.threads.get(threadId)?.title ?? "",
        costUsd: summarizeAlone(threadId).costUsd,
      }));
      const counted = [...tree, ...launched].map((threadId): ThreadUsageCounted => ({
        environmentId: hereId,
        threadId,
        title: records.threads.get(threadId)?.title ?? "",
        usedUsd: turnsCostUsd(summarizeAlone(threadId)),
        isSettled: records.threads.get(threadId)?.isSettled === true,
      }));
      const machines: ThreadUsageMachine[] = [];
      let treeScope = summarize(tree);
      let launchedScope = launched.size === 0 ? null : summarize(launched);
      let launchedPartial = false;
      const addLaunched = (scope: ThreadUsageScope | null) => {
        if (scope === null) return;
        launchedScope = launchedScope === null ? scope : addThreadUsageScopes(launchedScope, scope);
      };
      for (const remote of records.remoteThreads) {
        const inTree = tree.has(remote.parentThreadId);
        if (!inTree && !launched.has(remote.parentThreadId)) continue;
        const { environmentId, label } = remote;
        const entry = linked.get(environmentId)?.get(remote.threadId);
        if (entry === undefined) {
          if (remote.relation === "messaged") continue;
          if (inTree) uncounted.push({ environmentId, label, threads: 1 });
          else launchedPartial = true;
          continue;
        }
        // A thread there that was only messaged from here works for someone else.
        if (
          remote.relation !== "moved" &&
          (entry.delegatedFrom?.environmentId !== hereId ||
            entry.delegatedFrom.threadId !== remote.parentThreadId)
        )
          continue;
        machines.push({
          environmentId,
          label,
          costUsd: entry.tree.costUsd + (entry.launched?.costUsd ?? 0),
        });
        const head = {
          environmentId,
          threadId: entry.threadId,
          title: entry.title,
          usedUsd: turnsCostUsd(entry.thread),
          isSettled: false,
        };
        counted.push(
          ...(entry.counted ?? [head]).map((row) =>
            remote.isOver && row.environmentId === environmentId && row.threadId === entry.threadId
              ? { ...row, isSettled: true }
              : row,
          ),
        );
        addLaunched(entry.launched);
        if (entry.launchedPartial) launchedPartial = true;
        if (inTree) {
          uncounted.push(...entry.uncounted);
          treeScope = addThreadUsageScopes(treeScope, entry.tree);
          if (input.ownNamesOnly !== true) largest.push(...entry.largest);
        } else {
          addLaunched(entry.tree);
          if (entry.uncounted.length > 0) launchedPartial = true;
        }
      }
      const thread = records.threads.get(id);
      return [
        {
          threadId: id,
          title: thread?.title ?? "",
          ...(thread?.delegatedFrom == null ? {} : { delegatedFrom: thread.delegatedFrom }),
          thread: summarizeAlone(id),
          tree: treeScope,
          launched: launchedScope,
          launchedPartial,
          largest: dearest(largest),
          uncounted: mergeUncounted(uncounted),
          machines: mergeMachines(machines),
          counted: mergeCounted(counted).map((row) =>
            input.ownNamesOnly === true && row.environmentId !== hereId
              ? Struct.omit(row, ["title"])
              : row,
          ),
        },
      ];
    });
    return { records, pricer, entries, summarize: periods.get(undefined)?.summarize };
  });

  const readTrees = Effect.fn("ThreadUsageService.readTrees")(function* (
    input: ThreadUsageTreesInput,
  ) {
    return (yield* load(input)).entries;
  });

  const turnsUsd = Effect.fn("ThreadUsageService.turnsUsd")(function* ({
    threadIds,
    since,
  }: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly since: string;
  }) {
    if (threadIds.length === 0) return 0;
    const [records, pricer] = yield* readRecords(threadIds, { alone: true });
    const turns = { ...records, providerTurns: endedAfter(records.providerTurns, since) };
    return summarizeThreadUsage(turns, new Set(threadIds), pricer).costUsd;
  });

  const notFound = (threadId: ThreadId) =>
    new UsageReadError({
      reason: "threadNotFound",
      detail: `Thread '${threadId}' was not found.`,
    });

  const read = Effect.fn("ThreadUsageService.read")(function* ({
    threadId,
    threadOnly,
  }: ThreadUsageInput) {
    if (threadOnly === true) {
      const [records, pricer] = yield* readRecords([threadId], { alone: true });
      if (!records.threads.has(threadId)) return yield* notFound(threadId);
      const apps = yield* appCallsOf([threadId]);
      const thread = summarizeThreadUsage({ ...records, apps }, new Set([threadId]), pricer);
      return { thread, lineage: thread, pricing: pricer.pricing } satisfies ThreadUsage;
    }
    const { records, pricer, entries, summarize } = yield* load({
      threads: [{ threadId }],
    });
    const entry = entries[0];
    const root = records.threads.get(threadId)?.rootThreadId;
    if (entry === undefined || summarize === undefined) return yield* notFound(threadId);
    const family = [...records.threads.values()].filter((thread) => thread.rootThreadId === root);
    return {
      thread: entry.thread,
      lineage: summarize(new Set(family.map((thread) => thread.id))),
      tree: entry.tree,
      launched: entry.launched,
      launchedPartial: entry.launchedPartial,
      largest: entry.largest,
      uncounted: entry.uncounted,
      pricing: pricer.pricing,
    } satisfies ThreadUsage;
  });

  return ThreadUsageService.of({ read, readTrees, turnsUsd });
});

export const layer = Layer.effect(
  ThreadUsageService,
  Effect.gen(function* () {
    const projections = yield* ProjectionStoreV2;
    const usage = yield* UsageService;
    const corrections = yield* TurnUsageCorrections;
    const appUsage = yield* ThreadAppUsage.ThreadAppUsage;
    const peers = yield* PeerMcpClient.PeerMcpClient;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return yield* make({
      environmentId: yield* environment.getEnvironmentId,
      records: projections.getThreadUsageRecords,
      corrections: corrections.forThreads,
      appCalls: appUsage.forThreads,
      pricer: usage.pricer,
      callPeer: peers.call,
    });
  }),
);
