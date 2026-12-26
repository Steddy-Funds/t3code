import {
  EnvironmentId,
  THREAD_USAGE_LARGEST_LIMIT,
  THREAD_USAGE_READ_MAX_THREADS,
  THREAD_USAGE_STARTED_BY_MAX_THREADS,
  ThreadId,
  type ThreadUsage,
  type ThreadUsageApp,
  type ThreadUsageCounted,
  type ThreadUsageElsewhere,
  type ThreadUsageEntry,
  type ThreadUsageInput,
  type ThreadUsageLargest,
  type ThreadUsageMachine,
  type ThreadUsageMissing,
  type ThreadUsageModel,
  type ThreadUsageMoved,
  ThreadUsageRead,
  type ThreadUsageScope,
  type ThreadUsageStarted,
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
  type ProjectionUsageRemoteThread,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ThreadOrders from "./ThreadOrders.ts";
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
    startedBy: Schema.optional(Schema.Array(ThreadId)),
    launchers: Schema.optional(Schema.Array(ThreadId)),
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

const appsByLabel = (rows: ReadonlyArray<ThreadUsageApp>) => {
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

type ThreadUsagePlace = ThreadUsageMoved["to"];

const placeKey = (at: ThreadUsagePlace) => `${at.environmentId} ${at.threadId}`;

const lastPlaceOf = (moved: ReadonlyMap<string, ThreadUsageMoved>, place: ThreadUsagePlace) => {
  const passed = new Set<string>();
  let last = place;
  for (let next = moved.get(placeKey(last)); next !== undefined;) {
    passed.add(placeKey(last));
    if (passed.has(placeKey(next.to))) break;
    last = next.to;
    next = moved.get(placeKey(last));
  }
  return last;
};

const entryCostUsd = ({ tree, launched }: ThreadUsageEntry) =>
  tree.costUsd + (launched?.costUsd ?? 0);

const mergeMissing = (rows: ReadonlyArray<ThreadUsageMissing>): Array<ThreadUsageMissing> => [
  ...new Map(
    rows.map(({ environmentId, label }) => [environmentId, { environmentId, label }]),
  ).values(),
];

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
  readonly treeOnly?: boolean | undefined;
  readonly costOnly?: boolean | undefined;
}

export interface ThreadUsageLinkInput extends ThreadUsageTreesInput {
  readonly startedBy: {
    readonly environmentId: EnvironmentId;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly launchers?: ReadonlyArray<ThreadId> | undefined;
    readonly since?: string | undefined;
  };
}

export interface ThreadUsageRoot {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly costUsd: number;
}

export interface ThreadUsageTree extends Omit<ThreadUsageEntry, "elsewhere" | "moved"> {
  readonly counted: ReadonlyArray<ThreadUsageCounted>;
  readonly elsewhere: ReadonlyArray<Omit<ThreadUsageCounted, "isSettled">>;
  readonly machines: ReadonlyArray<ThreadUsageMachine>;
  readonly roots: ReadonlyArray<ThreadUsageRoot>;
  readonly missing: ReadonlyArray<ThreadUsageMissing>;
  readonly all: ThreadUsageScope;
}

export class ThreadUsageService extends Context.Service<
  ThreadUsageService,
  {
    readonly read: (input: ThreadUsageInput) => Effect.Effect<ThreadUsage, UsageReadError>;
    /** Each thread with everything under it, linked environments included. Missing ones are left out. */
    readonly readTrees: (
      input: ThreadUsageTreesInput,
    ) => Effect.Effect<ReadonlyArray<ThreadUsageTree>, UsageReadError>;
    readonly answerLink: (input: ThreadUsageLinkInput) => Effect.Effect<
      {
        readonly threads: ReadonlyArray<ThreadUsageEntry>;
        readonly started: ThreadUsageStarted;
      },
      UsageReadError
    >;
    readonly turnsUsd: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly since: string;
    }) => Effect.Effect<number, UsageReadError>;
  }
>()("t3/usage/ThreadUsageService") {}

interface LinkedAnswer {
  readonly entries: ReadonlyMap<ThreadId, ThreadUsageEntry>;
  readonly started: ThreadUsageStarted | undefined;
}

type UsageRecords = ProjectionThreadUsageRecords;

const mergeRecords = (a: UsageRecords, b: UsageRecords): UsageRecords => ({
  threads: new Map([...b.threads, ...a.threads]),
  toolCalls: new Map([...b.toolCalls, ...a.toolCalls]),
  providerTurns: [
    ...a.providerTurns,
    ...b.providerTurns.filter(({ threadId }) => !a.threads.has(threadId)),
  ],
  remoteThreads: [
    ...a.remoteThreads,
    ...b.remoteThreads.filter(({ parentThreadId }) => !a.threads.has(parentThreadId)),
  ],
});

const mergeStarted = (all: ReadonlyArray<ThreadUsageStarted>): ThreadUsageStarted => ({
  launched: all.flatMap((one) => one.launched),
  elsewhere: all.flatMap((one) => one.elsewhere),
  missing: all.flatMap((one) => one.missing),
});

const withoutAnswers = <
  Given extends { readonly firstAt: string } | { readonly row: { readonly firstAt: string } },
>(
  given: ReadonlyArray<Given>,
  answers: ReadonlyArray<Omit<ThreadOrders.ThreadOrder, "runIds">>,
  pairOf: (one: Given) => { readonly sender: ThreadId; readonly receiver: ThreadId },
) => {
  const wroteAt = new Map(
    answers.map((one) => [`${one.from.threadId} ${one.threadId}`, Date.parse(one.firstAt)]),
  );
  return given.filter((one) => {
    const { sender, receiver } = pairOf(one);
    const earlier = wroteAt.get(`${receiver} ${sender}`);
    const firstAt = "row" in one ? one.row.firstAt : one.firstAt;
    return earlier === undefined || Date.parse(firstAt) < earlier;
  });
};

const launchersOf = (
  trees: ReadonlyArray<{ readonly managers: ThreadOrders.ThreadManagers }>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadId>> => {
  const above = trees.flatMap(({ managers }) => managers.elsewhere);
  return new Map(
    [...Map.groupBy(above, ({ environmentId }) => environmentId)].map(([environmentId, all]) => [
      environmentId,
      [...new Set(all.map(({ threadId }) => threadId))].sort(),
    ]),
  );
};

const headOf = (environmentId: EnvironmentId, entry: ThreadUsageEntry): ThreadUsageCounted => ({
  environmentId,
  threadId: entry.threadId,
  title: entry.title,
  usedUsd: turnsCostUsd(entry.tree) + (entry.launched === null ? 0 : turnsCostUsd(entry.launched)),
  isSettled: false,
});

export interface ThreadUsageSources {
  readonly environmentId: EnvironmentId;
  readonly records: ProjectionStoreV2["Service"]["getThreadUsageRecords"];
  readonly corrections: TurnUsageCorrections["Service"]["forThreads"];
  readonly appCalls: ThreadAppUsage.ThreadAppUsage["Service"]["forThreads"];
  readonly pricer: UsageService["Service"]["pricer"];
  readonly orders: ThreadOrders.ThreadOrders["Service"];
  readonly links: Effect.Effect<ReadonlyArray<ThreadUsageMissing>>;
  readonly callPeer: PeerMcpClient.PeerMcpClient["Service"]["call"];
}

export const make = Effect.fn("ThreadUsageService.make")(function* (sources: ThreadUsageSources) {
  const hereId = sources.environmentId;

  const machinesOf = (
    { environmentId, label }: ThreadUsageMissing,
    costUsd: number,
    behindIt: ReadonlyArray<ThreadUsageMachine> = [],
  ): ReadonlyArray<ThreadUsageMachine> => {
    const others = behindIt.filter(
      (one) => one.environmentId !== hereId && one.environmentId !== environmentId,
    );
    const itsOwnUsd = others.reduce((left, one) => left - one.costUsd, costUsd);
    return [{ environmentId, label, costUsd: Math.max(0, itsOwnUsd) }, ...others];
  };

  // A failure is an answer here: the threads it hid are reported as not counted.
  const linkedReads = yield* Cache.make({
    capacity: 256,
    timeToLive: LINKED_READ_TTL,
    lookup: Effect.fn("ThreadUsageService.readLink")((key: string) => {
      const { environmentId, threadIds, since, timeoutMs, startedBy, launchers } =
        decodeLinkedReadKey(key);
      const read = (part: {
        readonly threadIds: ReadonlyArray<ThreadId>;
        readonly startedBy: ReadonlyArray<ThreadId> | undefined;
      }) =>
        sources.callPeer({
          environmentId,
          tool: "t3_thread_usage",
          arguments: {
            threadIds: part.threadIds,
            withinMs: Math.floor(timeoutMs * NEXT_HOP_SHARE),
            ...(since === undefined ? {} : { since }),
            ...(part.startedBy === undefined
              ? {}
              : { startedBy: { environmentId: hereId, threadIds: part.startedBy, launchers } }),
          },
          limits: READ_ONLY_LIMITS,
          success: ThreadUsageRead,
          requires: {
            capability: part.startedBy === undefined ? "threadUsageTree" : "threadUsageStartedBy",
            refused: "runs a T3 Code version that does not report its threads' usage.",
          },
        });
      const readAlsoOlder = (part: Parameters<typeof read>[0]) =>
        part.startedBy === undefined
          ? read(part)
          : read(part).pipe(
              Effect.catchIf(
                ({ code }) => code === "invalid_request",
                () =>
                  part.threadIds.length === 0
                    ? Effect.succeed<ThreadUsageRead>({ threads: [] })
                    : read({ ...part, startedBy: undefined }),
              ),
            );
      const trees = Arr.chunksOf(threadIds, THREAD_USAGE_READ_MAX_THREADS);
      const senders = Arr.chunksOf(startedBy ?? [], THREAD_USAGE_STARTED_BY_MAX_THREADS);
      return Effect.forEach(
        Array.from({ length: Math.max(trees.length, senders.length) }, (_, index) => ({
          threadIds: trees[index] ?? [],
          startedBy: startedBy === undefined ? undefined : (senders[index] ?? []),
        })),
        readAlsoOlder,
        { concurrency: 2 },
      ).pipe(
        Effect.map((reads): LinkedAnswer => {
          const started = reads.flatMap((one) => (one.started === undefined ? [] : [one.started]));
          return {
            entries: new Map(
              reads.flatMap((one) => one.threads).map((entry) => [entry.threadId, entry]),
            ),
            started: started.length === reads.length ? mergeStarted(started) : undefined,
          };
        }),
        Effect.timeout(Duration.millis(timeoutMs)),
        Effect.tapError((error) =>
          Effect.logDebug("A linked environment's thread usage could not be read.").pipe(
            Effect.annotateLogs({ environmentId, error: error._tag }),
          ),
        ),
        Effect.option,
      );
    }),
  });

  const readLinked = Effect.fnUntraced(function* (
    remoteThreads: ProjectionThreadUsageRecords["remoteThreads"],
    startedBy: ReadonlyArray<ThreadId> | undefined,
    launchers: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadId>>,
    links: ReadonlyArray<ThreadUsageMissing>,
    since: string | undefined,
    timeoutMs: number,
  ) {
    if (timeoutMs < MIN_LINKED_READ_MS) return new Map<EnvironmentId, LinkedAnswer>();
    const byEnvironment = new Map<EnvironmentId, Set<ThreadId>>(
      startedBy === undefined ? [] : links.map(({ environmentId }) => [environmentId, new Set()]),
    );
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
          encodeLinkedReadKey({
            environmentId,
            threadIds: [...ids].sort(),
            since,
            timeoutMs,
            startedBy,
            launchers: startedBy === undefined ? undefined : launchers.get(environmentId),
          }),
        ).pipe(Effect.map((answer) => [environmentId, answer] as const)),
      { concurrency: "unbounded" },
    );
    return new Map<EnvironmentId, LinkedAnswer>(
      answers.flatMap(([environmentId, answer]) =>
        Option.isNone(answer) ? [] : [[environmentId, answer.value] as const],
      ),
    );
  });

  /** The threads' records, each turn with what the provider's logs corrected of its usage. */
  const correctedRecords = Effect.fnUntraced(function* (
    threadIds: ReadonlyArray<ThreadId>,
    options?: { readonly alone?: boolean; readonly costOnly?: boolean },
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
    options?: { readonly alone?: boolean; readonly costOnly?: boolean },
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

  const loadRecords = Effect.fnUntraced(function* (input: ThreadUsageTreesInput) {
    const { startedBy: asked } = input as Partial<ThreadUsageLinkInput>;
    const options = { costOnly: input.costOnly === true };
    const askedOrders =
      asked === undefined
        ? []
        : yield* sources.orders.read({
            threadIds: [
              ...new Set((yield* sources.orders.placesOf(asked)).map(({ threadId }) => threadId)),
            ],
            from: asked,
          });
    const [first, pricer] = yield* Effect.all(
      [
        correctedRecords(
          [
            ...new Set([
              ...input.threads.map(({ threadId }) => threadId),
              ...askedOrders.map(({ threadId }) => threadId),
            ]),
          ],
          options,
        ),
        sources.pricer,
      ],
      { concurrency: 2 },
    );
    const startsTopLevel = ({ startedThread, threadId }: ThreadOrders.ThreadOrder) =>
      startedThread && first.threads.get(threadId)?.parentThreadId === null;
    const askedTurns = askedOrders.filter((order) => !startsTopLevel(order));
    const roots = [
      ...input.threads.map((one) => ({ ...one, startedBy: undefined })),
      ...askedOrders
        .filter(
          (order) =>
            startsTopLevel(order) && first.threads.get(order.threadId)?.delegatedFrom === null,
        )
        .map(({ threadId, from }) => ({
          threadId,
          since: asked?.since,
          startedBy: from.threadId,
        })),
    ].filter(({ threadId }) => first.threads.has(threadId));
    const managers =
      input.treeOnly === true
        ? new Map<ThreadId, ThreadOrders.ThreadManagers>()
        : yield* sources.orders.managersOf([
            ...new Set([...roots.map(({ threadId }) => threadId), ...(asked?.launchers ?? [])]),
          ]);
    const trees = roots.map(({ threadId: id, since, startedBy }) => {
      const { tree, launched } = usageTree(first.threads, id);
      return {
        id,
        since,
        startedBy,
        tree,
        launched,
        members: new Set([...tree, ...launched]),
        managers: managers.get(id) ?? { here: new Set<ThreadId>(), elsewhere: [] },
      };
    });
    const orders = input.treeOnly === true ? [] : yield* ordersGivenHere(trees);
    const outside = orders
      .map(({ threadId }) => threadId)
      .filter((threadId) => !first.threads.has(threadId));
    const records =
      outside.length === 0
        ? first
        : mergeRecords(first, yield* correctedRecords([...new Set(outside)], options));
    const turnsOfRun = yield* sources.orders.turnsOf([
      ...new Set([...orders, ...askedTurns].flatMap(({ runIds }) => runIds)),
    ]);
    return { records, pricer, trees, managers, orders, asked, askedTurns, turnsOfRun };
  });

  const ordersGivenHere = Effect.fnUntraced(function* (
    trees: ReadonlyArray<{
      readonly members: ReadonlySet<ThreadId>;
      readonly managers: ThreadOrders.ThreadManagers;
    }>,
  ) {
    const places = yield* sources.orders.placesOf({
      environmentId: null,
      threadIds: [...new Set(trees.flatMap(({ members }) => [...members]))],
    });
    const outside = places.filter(({ from, threadId }) =>
      trees.some(
        ({ members, managers }) =>
          members.has(from) && !members.has(threadId) && !managers.here.has(threadId),
      ),
    );
    const senders = [...new Set(outside.map(({ from }) => from))];
    const receivers = [...new Set(outside.map(({ threadId }) => threadId))];
    const given = yield* sources.orders.read({
      threadIds: receivers,
      from: { environmentId: null, threadIds: senders },
    });
    return withoutAnswers(
      given,
      yield* sources.orders.timesOf({
        threadIds: senders,
        from: { environmentId: null, threadIds: receivers },
      }),
      ({ from, threadId }) => ({ sender: from.threadId, receiver: threadId }),
    );
  });

  const load = Effect.fnUntraced(function* (input: ThreadUsageTreesInput) {
    const startedMs = yield* Clock.currentTimeMillis;
    const { records, pricer, trees, managers, orders, asked, askedTurns, turnsOfRun } =
      yield* loadRecords(input).pipe(
        Effect.mapError((cause) => (cause._tag === "UsageReadError" ? cause : scanFailed(cause))),
      );
    const links = input.treeOnly === true ? [] : yield* sources.links;
    // What reading here took comes off the time the asking environment waits. Rounded, so reads share.
    const timeoutMs =
      input.withinMs === undefined
        ? LINKED_READ_TIMEOUT_MS
        : Math.min(
            Math.floor((input.withinMs - ((yield* Clock.currentTimeMillis) - startedMs)) / 250) *
              250,
            LINKED_READ_TIMEOUT_MS,
          );

    const allTurns = Map.groupBy(records.providerTurns, (turn) => turn.threadId);
    const workOf = (order: ThreadOrders.ThreadOrder) => {
      const turnIds = new Set(order.runIds.flatMap((runId) => turnsOfRun.get(runId) ?? []));
      const turns = (allTurns.get(order.threadId) ?? []).filter(({ id }) => turnIds.has(id));
      const isDuring = (at: string | null) =>
        at !== null &&
        turns.some(
          ({ startedAt, completedAt }) =>
            startedAt !== null &&
            Date.parse(startedAt) <= Date.parse(at) &&
            (completedAt === null || Date.parse(at) <= Date.parse(completedAt)),
        );
      const under = new Set<ThreadId>();
      for (const thread of records.threads.values()) {
        const isChild = thread.parentThreadId === order.threadId && thread.isSubagent;
        if (!isChild && thread.launchedBy !== order.threadId) continue;
        if (under.has(thread.id) || !isDuring(thread.createdAt)) continue;
        const { tree, launched } = usageTree(records.threads, thread.id);
        for (const id of [...tree, ...launched]) under.add(id);
      }
      under.delete(order.threadId);
      const remotes = records.remoteThreads.filter(
        ({ parentThreadId, startedAt }) =>
          under.has(parentThreadId) || (parentThreadId === order.threadId && isDuring(startedAt)),
      );
      return { order, turnIds, under, remotes };
    };
    const orderedWork = orders.map(workOf);
    const askedWork = askedTurns.map(workOf);

    const periodSince = Effect.fnUntraced(function* (since: string | undefined) {
      const here = trees.filter((one) => one.since === since);
      const members = new Set(here.flatMap((one) => [...one.members]));
      const work = [
        ...orderedWork.filter(({ order }) => members.has(order.from.threadId)),
        ...(asked !== undefined && asked.since === since ? askedWork : []),
      ];
      const remotes = new Set([
        ...records.remoteThreads.filter((remote) => members.has(remote.parentThreadId)),
        ...work.flatMap((one) => one.remotes),
      ]);
      const [apps, linked] = yield* Effect.all(
        [
          appCallsOf([...records.threads.keys()], since),
          readLinked(
            [...remotes],
            input.treeOnly === true ? undefined : [...members].sort(),
            launchersOf(here),
            members.size === 0 ? [] : links,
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
      const entryOf = (remote: ProjectionUsageRemoteThread) => {
        const entry = linked.get(remote.environmentId)?.entries.get(remote.threadId);
        if (entry === undefined) return remote.relation === "messaged" ? "another's" : "silent";
        // A thread there that was only messaged from here works for someone else.
        return remote.relation === "moved" ||
          (entry.delegatedFrom?.environmentId === hereId &&
            entry.delegatedFrom.threadId === remote.parentThreadId)
          ? entry
          : "another's";
      };
      const elsewhereOf = ({ order, turnIds, under, remotes }: ReturnType<typeof workOf>) => {
        const missing: Array<ThreadUsageMissing> = [];
        const machines: ThreadUsageMachine[] = [];
        const places: Array<{ environmentId: EnvironmentId; threadId: ThreadId }> = [...under].map(
          (threadId) => ({ environmentId: hereId, threadId }),
        );
        let usage = summarizeThreadUsage(
          {
            threads: records.threads,
            toolCalls: new Map(),
            providerTurns: (turns.get(order.threadId) ?? []).filter(({ id }) => turnIds.has(id)),
          },
          new Set([order.threadId]),
          pricer,
        );
        if (under.size > 0) usage = addThreadUsageScopes(usage, summarize(under));
        for (const remote of remotes) {
          const entry = entryOf(remote);
          if (entry === "another's") continue;
          if (entry === "silent") {
            missing.push(remote);
            continue;
          }
          missing.push(...entry.uncounted, ...(entry.missing ?? []));
          places.push(...(entry.counted ?? [headOf(remote.environmentId, entry)]));
          for (const scope of [entry.tree, entry.launched])
            if (scope !== null) usage = addThreadUsageScopes(usage, scope);
          machines.push(...machinesOf(remote, entryCostUsd(entry), entry.machines));
        }
        const row: ThreadUsageElsewhere = {
          environmentId: hereId,
          threadId: order.threadId,
          title: records.threads.get(order.threadId)?.title ?? "",
          startedBy: order.from.threadId,
          managerOf: (asked?.launchers ?? []).filter(
            (launcher) => managers.get(launcher)?.here.has(order.threadId) === true,
          ),
          firstAt: order.firstAt,
          usage,
          under: places.map(({ environmentId, threadId }) => ({ environmentId, threadId })),
        };
        return { row: { ...row, machines: mergeMachines(machines) }, missing, machines };
      };
      return { linked, summarize, summarizeAlone, entryOf, elsewhereOf, work };
    });
    const periods = new Map(
      yield* Effect.forEach(
        new Set([
          ...trees.map(({ since }) => since),
          ...(asked === undefined ? [] : [asked.since]),
        ]),
        (since) => Effect.map(periodSince(since), (period) => [since, period] as const),
        { concurrency: "unbounded" },
      ),
    );

    const linkedRows = [...periods.values()].flatMap(({ linked }) =>
      [...linked].flatMap(([environmentId, { started }]) =>
        (started?.elsewhere ?? []).map((row) => ({ via: environmentId, row })),
      ),
    );
    const answered = yield* Effect.forEach(
      Map.groupBy(linkedRows, ({ row }) => row.environmentId),
      ([environmentId, rows]) =>
        sources.orders.timesOf({
          threadIds: [...new Set(rows.map(({ row }) => row.startedBy))],
          from: { environmentId, threadIds: [...new Set(rows.map(({ row }) => row.threadId))] },
        }),
    ).pipe(
      Effect.map((all) => all.flat()),
      Effect.mapError(scanFailed),
    );
    const ordered = new Set(
      withoutAnswers(linkedRows, answered, ({ row }) => ({
        sender: row.startedBy,
        receiver: row.threadId,
      })).map(({ row }) => row),
    );

    const entries = trees.flatMap((one) => {
      const { id, since, tree, launched, members } = one;
      const period = periods.get(since);
      if (period === undefined) return [];
      const { linked, summarize, summarizeAlone, entryOf, elsewhereOf, work } = period;
      const titleOf = (threadId: ThreadId) => records.threads.get(threadId)?.title ?? "";
      const uncounted: ThreadUsageUncounted[] = [];
      const missing: Array<ThreadUsageMissing> = [];
      const largest = [...tree].map((threadId) => ({
        environmentId: hereId,
        threadId,
        title: titleOf(threadId),
        costUsd: summarizeAlone(threadId).costUsd,
      }));
      const counted = new Map<string, ThreadUsageCounted>();
      const count = (row: ThreadUsageCounted) => counted.set(placeKey(row), row);
      const moved = new Map<string, ThreadUsageMoved>();
      const isInside = (place: ThreadUsagePlace) =>
        counted.has(placeKey(place)) || moved.has(placeKey(place));
      for (const threadId of members)
        count({
          environmentId: hereId,
          threadId,
          title: titleOf(threadId),
          usedUsd: turnsCostUsd(summarizeAlone(threadId)),
          isSettled: records.threads.get(threadId)?.isSettled === true,
        });
      const machines: ThreadUsageMachine[] = [];
      const roots: ThreadUsageRoot[] = [];
      const orderRows: Array<{
        readonly row: ThreadUsageElsewhere;
        readonly machines: ReadonlyArray<ThreadUsageMachine>;
      }> = [];
      const addOrder = (environmentId: EnvironmentId, label: string, row: ThreadUsageElsewhere) =>
        orderRows.push({
          row,
          machines: machinesOf({ environmentId, label }, row.usage.costUsd, row.machines),
        });
      let treeScope = summarize(tree);
      let launchedScope = launched.size === 0 ? null : summarize(launched);
      let launchedPartial = false;
      const addLaunched = (scope: ThreadUsageScope | null) => {
        if (scope === null) return;
        launchedScope = launchedScope === null ? scope : addThreadUsageScopes(launchedScope, scope);
      };
      const addEntry = (environmentId: EnvironmentId, label: string, entry: ThreadUsageEntry) => {
        const costUsd = entryCostUsd(entry);
        machines.push(...machinesOf({ environmentId, label }, costUsd, entry.machines));
        roots.push({
          environmentId,
          threadId: entry.threadId,
          costUsd: (entry.elsewhere ?? []).reduce((sum, row) => sum + row.usage.costUsd, costUsd),
        });
        for (const row of entry.counted ?? [headOf(environmentId, entry)]) count(row);
        for (const one of entry.moved ?? []) moved.set(placeKey(one.from), one);
        for (const row of entry.elsewhere ?? []) addOrder(environmentId, label, row);
        missing.push(...entry.uncounted, ...(entry.missing ?? []));
        addLaunched(entry.launched);
      };
      for (const remote of records.remoteThreads) {
        const inTree = tree.has(remote.parentThreadId);
        if (!inTree && !launched.has(remote.parentThreadId)) continue;
        const { environmentId, label } = remote;
        const entry = entryOf(remote);
        if (entry === "another's") continue;
        if (entry === "silent") {
          missing.push(remote);
          if (inTree) uncounted.push({ environmentId, label, threads: 1 });
          else launchedPartial = true;
          continue;
        }
        addEntry(environmentId, label, entry);
        const arrived = { environmentId, threadId: entry.threadId };
        const there = counted.get(placeKey(lastPlaceOf(moved, arrived)));
        const departed = { environmentId: hereId, threadId: remote.parentThreadId };
        const before = counted.get(placeKey(departed));
        if (there !== undefined && remote.isOver) count({ ...there, isSettled: true });
        if (there !== undefined && before !== undefined && remote.relation === "moved") {
          counted.delete(placeKey(before));
          moved.set(placeKey(departed), { from: departed, to: arrived });
          count({ ...there, usedUsd: there.usedUsd + before.usedUsd });
        }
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
      if (input.treeOnly !== true)
        for (const { environmentId, label } of links) {
          const started = linked.get(environmentId)?.started;
          if (started === undefined) {
            missing.push({ environmentId, label });
            continue;
          }
          missing.push(...started.missing);
          for (const { startedBy, ...entry } of started.launched) {
            if (!members.has(startedBy)) continue;
            if (isInside({ environmentId, threadId: entry.threadId })) continue;
            addEntry(environmentId, label, entry);
            addLaunched(entry.tree);
          }
          for (const row of started.elsewhere)
            if (members.has(row.startedBy) && ordered.has(row)) addOrder(environmentId, label, row);
        }
      for (const given of work) {
        if (!members.has(given.order.from.threadId)) continue;
        if (given.order.from.environmentId !== null) continue;
        const { missing: silent, ...order } = elsewhereOf(given);
        orderRows.push(order);
        missing.push(...silent);
      }
      const isManager = ({ environmentId, threadId, managerOf }: ThreadUsageElsewhere) =>
        environmentId === hereId
          ? one.managers.here.has(threadId)
          : one.managers.elsewhere.some(
              (manager) =>
                manager.environmentId === environmentId &&
                (manager.threadId === threadId || managerOf?.includes(manager.threadId) === true),
            );
      const outside = orderRows.filter(
        ({ row }) =>
          !isInside(row) &&
          !isManager(row) &&
          (row.usage.providerTurns > 0 || row.under.length > 0),
      );
      const under = new Set(outside.flatMap(({ row }) => row.under.map(placeKey)));
      const elsewhere = outside.filter(({ row }) => !under.has(placeKey(row)));
      const thread = records.threads.get(id);
      const withNames = <Row extends { environmentId: EnvironmentId; title?: string }>(
        rows: ReadonlyArray<Row>,
      ) =>
        rows.map((row) =>
          input.ownNamesOnly === true && row.environmentId !== hereId
            ? Struct.omit(row, ["title"])
            : row,
        );
      const all = [
        ...(launchedScope === null ? [] : [launchedScope]),
        ...elsewhere.map(({ row }) => row.usage),
      ].reduce(addThreadUsageScopes, treeScope);
      const countedRows = withNames([...counted.values()]);
      const elsewhereRows = withNames(
        elsewhere.map((order) => ({ ...order.row, machines: mergeMachines(order.machines) })),
      );
      const entry = {
        threadId: id,
        title: thread?.title ?? "",
        ...(thread?.delegatedFrom == null ? {} : { delegatedFrom: thread.delegatedFrom }),
        thread: summarizeAlone(id),
        tree: treeScope,
        launched: launchedScope,
        launchedPartial,
        largest: dearest(largest),
        uncounted: mergeUncounted(uncounted),
        counted: countedRows,
        missing: mergeMissing(missing),
      };
      return [
        {
          startedBy: one.startedBy,
          wire: {
            ...entry,
            moved: [...moved.values()],
            elsewhere: elsewhereRows,
            machines: mergeMachines(machines),
          } satisfies ThreadUsageEntry,
          tree: {
            ...entry,
            elsewhere: [...Map.groupBy(elsewhereRows, placeKey).values()].flatMap(
              ([row, ...more]) =>
                row === undefined
                  ? []
                  : [
                      {
                        environmentId: row.environmentId,
                        threadId: row.threadId,
                        ...("title" in row &&
                          typeof row.title === "string" && { title: row.title }),
                        usedUsd: [row, ...more].reduce(
                          (sum, { usage }) => sum + turnsCostUsd(usage),
                          0,
                        ),
                      },
                    ],
            ),
            machines: mergeMachines([...machines, ...elsewhere.flatMap((order) => order.machines)]),
            roots,
            all,
          } satisfies ThreadUsageTree,
        },
      ];
    });
    const askedPeriod = asked === undefined ? undefined : periods.get(asked.since);
    const askedRows =
      askedPeriod === undefined ? [] : askedWork.map((one) => askedPeriod.elsewhereOf(one));
    return {
      records,
      pricer,
      entries,
      summarize: periods.get(undefined)?.summarize,
      started: {
        launched: entries.flatMap(({ startedBy, wire }) =>
          startedBy === undefined ? [] : [{ ...wire, startedBy }],
        ),
        elsewhere: askedRows.map(({ row }) => row),
        missing: mergeMissing(askedRows.flatMap(({ missing }) => missing)),
      } satisfies ThreadUsageStarted,
    };
  });

  const readTrees = Effect.fn("ThreadUsageService.readTrees")(function* (
    input: ThreadUsageTreesInput,
  ) {
    return (yield* load(input)).entries.map(({ tree }) => tree);
  });

  const answerLink = Effect.fn("ThreadUsageService.answerLink")(function* (
    input: ThreadUsageLinkInput,
  ) {
    const { entries, started } = yield* load(input);
    return {
      threads: entries.flatMap(({ startedBy, wire }) => (startedBy === undefined ? [wire] : [])),
      started,
    };
  });

  const turnsUsd = Effect.fn("ThreadUsageService.turnsUsd")(function* ({
    threadIds,
    since,
  }: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly since: string;
  }) {
    if (threadIds.length === 0) return 0;
    const [records, pricer] = yield* readRecords(threadIds, { alone: true, costOnly: true });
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
      treeOnly: true,
    });
    const entry = entries[0]?.tree;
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

  return ThreadUsageService.of({ read, readTrees, answerLink, turnsUsd });
});

export const layer = Layer.effect(
  ThreadUsageService,
  Effect.gen(function* () {
    const projections = yield* ProjectionStoreV2;
    const usage = yield* UsageService;
    const corrections = yield* TurnUsageCorrections;
    const appUsage = yield* ThreadAppUsage.ThreadAppUsage;
    const peers = yield* PeerMcpClient.PeerMcpClient;
    const orders = yield* ThreadOrders.ThreadOrders;
    const links = yield* PeerLinks.PeerLinks;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return yield* make({
      environmentId: yield* environment.getEnvironmentId,
      records: projections.getThreadUsageRecords,
      corrections: corrections.forThreads,
      appCalls: appUsage.forThreads,
      pricer: usage.pricer,
      orders,
      links: links.names.pipe(Effect.orElseSucceed(() => [])),
      callPeer: peers.call,
    });
  }),
);
