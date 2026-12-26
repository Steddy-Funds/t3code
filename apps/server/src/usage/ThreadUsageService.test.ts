// oxlint-disable effecttsgo/node-builtin-import -- Transcripts are read from a real temporary folder.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  OrchestratorMcpFailure,
  RunId,
  ThreadId,
  ThreadUsageRead,
  type TurnTokenUsage,
  type UsageReadError,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as KeyUse from "../appKeys/KeyUse.ts";
import * as ThreadUsageHandlers from "../mcp/toolkits/threadUsage/handlers.ts";
import { ThreadUsageToolkit } from "../mcp/toolkits/threadUsage/tools.ts";
import {
  type ProjectionThreadUsageRecords,
  type ProjectionUsageThread,
} from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import type { PersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { claudeUsageFormat } from "../provider/Drivers/claudeUsage.ts";
import type { OrderSenders } from "./ThreadOrders.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";
import {
  make as makeCorrections,
  TurnUsageCorrections,
  type TurnUsageCorrection,
} from "./TurnUsageCorrections.ts";
import {
  correctSessionTurns,
  countedBeyondLog,
  type LoggedRequest,
  type SessionTurn,
} from "./turnUsageCorrection.ts";
import {
  summarizeThreadUsage,
  type ThreadUsageSources,
  turnUsageByModel,
} from "./ThreadUsageService.ts";

const usage = (fields: {
  readonly usageStatus?: TurnTokenUsage["usageStatus"];
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly reasoningTokens?: number;
  readonly models?: ReadonlyArray<string>;
  readonly otherUsage?: { readonly inputTokens: number; readonly outputTokens: number };
}): TurnTokenUsage => {
  const { usageStatus = "complete", ...rest } = fields;
  return usageStatus === "complete"
    ? {
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 0,
        outputTokens: 0,
        ...rest,
        usageStatus,
      }
    : { usageScope: "main_agent", hasSubagents: false, ...rest, usageStatus };
};

// Whole-dollar token rates keep the expected costs readable.
const pricer = {
  price: (model: string, totals: UsageTokenTotals) =>
    model === "priced"
      ? totals.uncachedInputTokens +
        totals.cachedInputTokens * 0.1 +
        totals.cacheCreationTokens * 1.25 +
        totals.outputTokens * 5
      : null,
};

const usageThread = (
  id: string,
  fields: Partial<ProjectionUsageThread> = {},
): ProjectionUsageThread => ({
  id: ThreadId.make(id),
  title: id,
  parentThreadId: null,
  rootThreadId: ThreadId.make(id),
  launchedBy: null,
  delegatedFrom: null,
  model: null,
  isSettled: false,
  isSubagent: false,
  createdAt: "2026-11-01T09:00:00.000Z",
  ...fields,
});

const unrun = {
  id: "turn",
  startedAt: null,
  completedAt: null,
  workedUncounted: false,
  promptCacheTtlMs: null,
};

describe("thread usage", () => {
  it("takes an old record's cache writes at the lifetime the main agent wrote them with", () => {
    const hour = 3_600_000;
    const lasting = (record: TurnTokenUsage, ttl: number | null) =>
      turnUsageByModel(record, ttl)?.map((row) => row.detail?.cacheCreation1hTokens ?? 0);
    const old = usage({ inputTokens: 100, cacheCreationTokens: 60, models: ["main"] });
    expect(lasting(old, hour)).toEqual([60]);
    expect(lasting(old, 300_000)).toEqual([0]);
    expect(lasting(old, null)).toEqual([0]);

    const row = (model: string, cacheCreationTokens: number) => ({
      model,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens,
      outputTokens: 1,
    });
    const split = { ...old, modelUsage: [row("helper", 50), row("main", 80)] };
    expect(lasting(split, hour)).toEqual([0, 60]);
    // Requests counted one by one already say how much of theirs lasts an hour.
    const counted = { ...old, modelUsage: [{ ...row("main", 60), modelCalls: 1 }] };
    expect(lasting(counted, hour)).toEqual([0]);
  });

  it("prices side requests as cache reads, and subagents at the main agent's cache mix", () => {
    const measured = {
      inputTokens: 100,
      cachedInputTokens: 80,
      cacheCreationTokens: 10,
      outputTokens: 7,
      reasoningTokens: 3,
      models: ["main"],
      otherUsage: { inputTokens: 50, outputTokens: 2 },
    };
    const totals = { outputTokens: 9, reasoningTokens: 3 };
    expect(turnUsageByModel(usage(measured))).toEqual([
      {
        model: "main",
        totals: {
          ...totals,
          uncachedInputTokens: 10,
          cachedInputTokens: 130,
          cacheCreationTokens: 10,
        },
      },
    ]);
    expect(turnUsageByModel({ ...usage(measured), hasSubagents: true })).toEqual([
      {
        model: "main",
        totals: {
          ...totals,
          uncachedInputTokens: 15,
          cachedInputTokens: 120,
          cacheCreationTokens: 15,
        },
      },
    ]);
    expect(turnUsageByModel(usage({ usageStatus: "unavailable" }))).toBeNull();
  });

  it("prices each model of a turn at its own rate when the provider reports the split", () => {
    const thread = ThreadId.make("thread:a");
    const counts = { uncachedInputTokens: 10, cachedInputTokens: 0, cacheCreationTokens: 0 };
    const result = summarizeThreadUsage(
      {
        threads: new Map(),
        toolCalls: new Map(),
        providerTurns: [
          {
            ...unrun,
            threadId: thread,
            usage: {
              ...usage({ inputTokens: 999, outputTokens: 999, models: ["opus"] }),
              modelUsage: [
                { model: "opus", ...counts, outputTokens: 1 },
                { model: "haiku", ...counts, outputTokens: 2 },
              ],
            },
          },
        ],
      },
      new Set([thread]),
      { price: (model, totals) => totals.outputTokens * (model === "opus" ? 100 : 1) },
    );
    expect(result.models.map((model) => [model.model, model.costUsd])).toEqual([
      ["opus", 100],
      ["haiku", 2],
    ]);
    expect(result).toMatchObject({ costUsd: 102, providerTurns: 1, unpricedTurns: 0 });
  });

  it("prices each turn before summing model and lineage costs across a context tier", () => {
    const threadIds = [ThreadId.make("parent"), ThreadId.make("child")];
    const records = {
      threads: new Map(),
      toolCalls: new Map(),
      providerTurns: threadIds.map((threadId) => ({
        ...unrun,
        threadId,
        usage: usage({ inputTokens: 60_000, models: ["tiered"] }),
      })),
    };
    const result = summarizeThreadUsage(records, new Set(threadIds), {
      price: (_, totals) =>
        totals.uncachedInputTokens * (totals.uncachedInputTokens > 100_000 ? 2 : 1),
    });
    expect(result.costUsd).toBe(120_000);
    expect(result.models[0]?.costUsd).toBe(120_000);
  });

  it("keeps a model with one unpriced turn out of the total, as its row shows", () => {
    const thread = ThreadId.make("thread:a");
    const turn = (inputTokens: number) => ({
      ...unrun,
      threadId: thread,
      usage: usage({ inputTokens, models: ["capped"] }),
    });
    const result = summarizeThreadUsage(
      {
        threads: new Map(),
        toolCalls: new Map(),
        providerTurns: [turn(10), turn(500)],
      },
      new Set([thread]),
      {
        price: (_, totals) =>
          totals.uncachedInputTokens > 100 ? null : totals.uncachedInputTokens,
      },
    );
    expect(result.models.map((model) => [model.model, model.costUsd])).toEqual([["capped", null]]);
    expect(result.costUsd).toBe(0);
    expect(result.unpricedTurns).toBe(1);
  });

  it("scopes to the given threads and keeps unpriced and unmeasured turns out of the cost", () => {
    const thread = ThreadId.make("thread:a");
    const fork = ThreadId.make("thread:b");
    const records = {
      threads: new Map([[fork, usageThread("thread:b", { model: "priced" })]]),
      toolCalls: new Map([
        [thread, 4],
        [fork, 1],
      ]),
      providerTurns: [
        {
          ...unrun,
          threadId: thread,
          startedAt: "2026-11-01T10:00:00.000Z",
          completedAt: "2026-11-01T10:01:00.000Z",
          usage: usage({ inputTokens: 10, outputTokens: 1, models: ["priced"] }),
        },
        {
          ...unrun,
          threadId: thread,
          startedAt: "2026-11-01T10:05:00.000Z",
          completedAt: null,
          usage: usage({ inputTokens: 3, outputTokens: 0, models: ["mystery"] }),
        },
        {
          ...unrun,
          threadId: fork,
          startedAt: "2026-11-01T11:00:00.000Z",
          completedAt: "2026-11-01T11:00:30.000Z",
          workedUncounted: true,
          usage: null,
        },
        // Stopped or failed before a model did anything: known to have cost nothing.
        { ...unrun, threadId: fork, usage: null },
        { ...unrun, threadId: fork, usage: usage({ usageStatus: "partial", inputTokens: 0 }) },
        {
          ...unrun,
          threadId: fork,
          startedAt: "2026-11-01T11:01:00.000Z",
          completedAt: "2026-11-01T11:02:00.000Z",
          usage: usage({ inputTokens: 2, outputTokens: 2 }),
        },
      ],
    };

    const own = summarizeThreadUsage(records, new Set([thread]), pricer);
    expect(own).toMatchObject({
      threads: 1,
      costUsd: 15,
      providerTurns: 2,
      unmeasuredTurns: 0,
      unpricedTurns: 1,
      toolCalls: 4,
      activeMs: 60_000,
      firstActivityAt: "2026-11-01T10:00:00.000Z",
      lastActivityAt: "2026-11-01T10:05:00.000Z",
    });
    expect(own.totals.uncachedInputTokens).toBe(13);
    expect(own.models.map((model) => [model.model, model.costUsd])).toEqual([
      ["priced", 15],
      ["mystery", null],
    ]);

    const lineage = summarizeThreadUsage(records, new Set([thread, fork]), pricer);
    expect(lineage).toMatchObject({
      threads: 2,
      costUsd: 27,
      providerTurns: 6,
      unmeasuredTurns: 1,
      unpricedTurns: 1,
      toolCalls: 5,
      activeMs: 150_000,
      lastActivityAt: "2026-11-01T11:02:00.000Z",
    });
  });
});

describe("a thread's tree", () => {
  const here = descriptorOf("environment-here", "Here");
  const box = descriptorOf("environment-box", "Box", {
    threadUsageTree: true,
    threadUsageStartedBy: true,
  });
  const offline = EnvironmentId.make("environment-offline");
  const id = (name: string) => ThreadId.make(name);
  const child = (name: string, parent: string, root: string) =>
    usageThread(name, { parentThreadId: id(parent), rootThreadId: id(root) });

  type Linked = ProjectionThreadUsageRecords["remoteThreads"][number];
  const attic = EnvironmentId.make("environment-attic");
  const remote = (
    parent: string,
    threadId: string,
    there: EnvironmentId,
    relation: Linked["relation"] = "delegated",
  ) =>
    ({
      parentThreadId: id(parent),
      environmentId: there,
      threadId: id(threadId),
      label: there === offline ? "Offline" : "Box",
      relation,
      isOver: false,
      startedAt: null,
    }) satisfies Linked;

  const unreachable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "unreachable",
  });

  interface Message {
    readonly from: string;
    readonly fromMachine?: EnvironmentId;
    readonly to: string;
    readonly at: number;
    readonly turns?: ReadonlyArray<string>;
    readonly startsThread?: boolean;
  }

  const minute = (at: number) => `2026-11-01T10:${String(at).padStart(2, "0")}:00.000Z`;

  const ordersOver = (
    messages: ReadonlyArray<Message>,
    above: Readonly<Record<string, ReadonlyArray<string>>>,
  ): ThreadUsageSources["orders"] => {
    const sentBy = (senders: OrderSenders) =>
      messages.filter(
        ({ from, fromMachine }) =>
          senders.threadIds.includes(id(from)) && (fromMachine ?? null) === senders.environmentId,
      );
    const read: ThreadUsageSources["orders"]["read"] = ({ threadIds, from: senders }) =>
      Effect.succeed(
        [
          ...Map.groupBy(
            sentBy(senders).filter(({ to }) => threadIds.includes(id(to))),
            ({ from, to }) => `${from} ${to}`,
          ).values(),
        ].map((all) => ({
          from: { environmentId: senders.environmentId, threadId: id(all[0]!.from) },
          threadId: id(all[0]!.to),
          firstAt: minute(Math.min(...all.map(({ at }) => at))),
          startedThread: all.some(({ startsThread }) => startsThread === true),
          runIds: all.flatMap(({ turns }) => (turns ?? []).map((turn) => RunId.make(turn))),
        })),
      );
    return {
      read,
      timesOf: read,
      placesOf: (senders) =>
        Effect.succeed(
          sentBy(senders).map(({ from, to }) => ({ from: id(from), threadId: id(to) })),
        ),
      turnsOf: (runIds) => Effect.succeed(new Map(runIds.map((runId) => [runId, [runId]]))),
      managersOf: (threadIds) =>
        Effect.succeed(
          new Map(
            threadIds.map((threadId) => {
              const opener = messages.find(
                ({ to, startsThread }) => id(to) === threadId && startsThread === true,
              );
              return [
                threadId,
                {
                  here: new Set(
                    opener !== undefined && opener.fromMachine === undefined
                      ? [id(opener.from)]
                      : (above[threadId] ?? []).map(id),
                  ),
                  elsewhere:
                    opener?.fromMachine === undefined
                      ? []
                      : [{ environmentId: opener.fromMachine, threadId: id(opener.from) }],
                },
              ];
            }),
          ),
        ),
    };
  };

  /** Every thread runs one turn; its output tokens are its cost. */
  const serviceOver = (input: {
    readonly environmentId: EnvironmentId;
    readonly threads: ReadonlyArray<readonly [ProjectionUsageThread, cost: number]>;
    readonly remoteThreads?: ReadonlyArray<Linked>;
    readonly callPeer: ThreadUsageSources["callPeer"];
    readonly links?: ReadonlyArray<ExecutionEnvironmentDescriptor>;
    readonly messages?: ReadonlyArray<Message>;
    readonly above?: Readonly<Record<string, ReadonlyArray<string>>>;
    readonly turns?: ReadonlyArray<{
      readonly id: string;
      readonly thread: string;
      readonly cost: number;
      readonly from: number;
      readonly to: number;
    }>;
    readonly corrections?: ReadonlyMap<string, TurnUsageCorrection>;
    readonly apps?: Readonly<Record<string, readonly [label: string, usd: number]>>;
  }) =>
    ThreadUsageService.make({
      environmentId: input.environmentId,
      callPeer: input.callPeer,
      links: Effect.succeed(input.links ?? []),
      orders: ordersOver(input.messages ?? [], input.above ?? {}),
      corrections: () => Effect.succeed(input.corrections ?? new Map()),
      appCalls: () =>
        Effect.succeed(
          new Map(
            Object.entries(input.apps ?? {}).map(([threadId, [label, usd]]) => [
              id(threadId),
              [{ label, usd, calls: 1, unpricedModels: [`${label}-model`] }],
            ]),
          ),
        ),
      pricer: Effect.succeed({
        pricing: { status: "fresh", source: "openrouter", fetchedAt: null, knownModels: 1 },
        price: (_, totals) => totals.outputTokens,
      }),
      records: () =>
        Effect.succeed({
          threads: new Map(input.threads.map(([thread]) => [thread.id, thread])),
          toolCalls: new Map(),
          remoteThreads: input.remoteThreads ?? [],
          providerTurns: [
            ...input.threads.map(([thread, cost]) => ({
              ...unrun,
              id: `turn:${thread.id}`,
              threadId: thread.id,
              startedAt: "2026-11-01T10:00:00.000Z",
              completedAt: "2026-11-01T10:01:00.000Z",
              usage: usage({ outputTokens: cost, models: ["m"] }),
            })),
            ...(input.turns ?? []).map((turn) => ({
              ...unrun,
              id: turn.id,
              threadId: id(turn.thread),
              startedAt: minute(turn.from),
              completedAt: minute(turn.to),
              usage: usage({ outputTokens: turn.cost, models: ["m"] }),
            })),
          ],
        }),
    });

  it.effect("covers what is under the thread, not beside it, and names launched work apart", () =>
    Effect.gen(function* () {
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: () => Effect.fail(unreachable),
        threads: [
          [usageThread("root"), 1],
          [child("loop", "root", "root"), 10],
          [child("cell", "loop", "root"), 200],
          [child("helper", "cell", "root"), 0],
          [child("sibling", "root", "root"), 3000],
          [usageThread("launched", { launchedBy: id("cell") }), 40_000],
          [child("launched-cell", "launched", "launched"), 500_000],
        ],
        remoteThreads: [remote("launched-cell", "lost", offline)],
      });
      const loop = yield* service.read({ threadId: id("loop") });
      expect(loop.tree).toMatchObject({ costUsd: 210, threads: 3 });
      expect(loop.lineage.costUsd).toBe(3211);
      expect(loop.launched).toMatchObject({ costUsd: 540_000, threads: 2 });
      // The tree itself is complete; only the launched work misses something.
      expect(loop.uncounted).toEqual([]);
      expect(loop.launchedPartial).toBe(true);
      expect(loop.largest?.map((row) => [row.threadId, row.costUsd])).toEqual([
        ["cell", 200],
        ["loop", 10],
      ]);
      const trees = yield* service.readTrees({
        threads: [{ threadId: id("root") }, { threadId: id("cell") }, { threadId: id("gone") }],
      });
      expect(trees.map((entry) => entry.tree.costUsd)).toEqual([3211, 200]);
    }),
  );

  it.effect("counts a turn as the logs corrected it, unless it ran on since", () =>
    Effect.gen(function* () {
      const correction = (completedAt: string) => ({
        completedAt,
        usage: usage({ outputTokens: 500, models: ["m"] }),
      });
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: () => Effect.fail(unreachable),
        threads: [
          [usageThread("root"), 1],
          [child("cell", "root", "root"), 10],
        ],
        corrections: new Map([
          ["turn:root", correction("2026-11-01T10:01:00.000Z")],
          ["turn:cell", correction("2026-11-01T10:00:30.000Z")],
        ]),
      });
      expect((yield* service.read({ threadId: id("root") })).lineage.costUsd).toBe(510);
      const turnsUsd = (since: string) => service.turnsUsd({ threadIds: [id("cell")], since });
      expect(yield* turnsUsd("2026-11-01T10:00:59.000Z")).toBe(10);
      expect(yield* turnsUsd("2026-11-01T10:01:00.000Z")).toBe(0);
    }),
  );

  it.effect("adds delegated threads of linked machines, and says which it could not count", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The box answers with the real service, whose own work went on to a machine it can't reach.
        const boxContext = yield* Layer.build(layerLinkingEnvironment(box));
        const atticService = yield* serviceOver({
          environmentId: attic,
          callPeer: () => Effect.fail(unreachable),
          threads: [
            [usageThread("moved-there"), 0],
            ...["1", "2", "3", "4", "5"].map(
              (name) => [child(name, "moved-there", "moved-there"), 100_000] as const,
            ),
          ],
        });
        const boxService = yield* serviceOver({
          environmentId: box.environmentId,
          callPeer: (input) =>
            input.environmentId === attic
              ? atticService.readTrees({ threads: [{ threadId: id("moved-there") }] }).pipe(
                  Effect.map((threads) => ({ threads }) as never),
                  Effect.orDie,
                )
              : Context.get(boxContext, PeerMcpClient.PeerMcpClient).call(input),
          threads: [
            [
              usageThread("scout", {
                delegatedFrom: { environmentId: here.environmentId, threadId: id("cell") },
              }),
              1000,
            ],
            [child("scout-cell", "scout", "scout"), 20_000],
            [usageThread("neighbour"), 7_000_000],
          ],
          apps: { "scout-cell": ["shell", 2_000_000], neighbour: ["shell", 9_000_000] },
          remoteThreads: [
            remote("scout-cell", "lost-there", offline),
            remote("scout-cell", "moved-there", attic, "moved"),
          ],
        });
        const reads = yield* Ref.make(0);
        const layerBoxTool = McpHttpServer.toolkitRegistration(
          ThreadUsageToolkit,
          ThreadUsageHandlers.layer,
        ).pipe(
          Layer.provide(
            Layer.succeed(ThreadUsageService.ThreadUsageService, {
              ...boxService,
              readTrees: (input) =>
                Ref.update(reads, (count) => count + 1).pipe(
                  Effect.andThen(boxService.readTrees(input)),
                ),
            }),
          ),
          Layer.provide(
            Layer.succeed(ThreadManagementService, {} as ThreadManagementService["Service"]),
          ),
          Layer.provide(
            Layer.succeed(KeyUse.KeyUse, {
              here: ({ keyHash }) => Effect.succeed(keyHash === "hash" ? 12 : 0),
              everywhere: () => Effect.die("A linked machine asks about this one alone."),
            }),
          ),
        );
        const peer = yield* servePeer(box, layerBoxTool);

        const context = yield* Layer.build(layerLinkingEnvironment(here));
        yield* linkTo(Context.get(context, PeerLinks.PeerLinks), peer);
        const service = yield* serviceOver({
          environmentId: here.environmentId,
          callPeer: Context.get(context, PeerMcpClient.PeerMcpClient).call,
          threads: [
            [usageThread("root"), 1],
            [child("cell", "root", "root"), 10],
          ],
          apps: { root: ["eval", 3_000_000], cell: ["shell", 4_000_000] },
          remoteThreads: [
            remote("cell", "scout", box.environmentId),
            // Only messaged from here, so its work is another thread's.
            remote("cell", "neighbour", box.environmentId, "messaged"),
            remote("cell", "lost", offline),
          ],
        });

        const [root] = yield* service.readTrees({ threads: [{ threadId: id("root") }] });
        expect(root).toMatchObject({
          thread: { costUsd: 3_000_001 },
          tree: {
            costUsd: 9_521_011,
            threads: 10,
            apps: [
              { label: "shell", usd: 6_000_000, calls: 2, unpricedModels: ["shell-model"] },
              { label: "eval", usd: 3_000_000, calls: 1, unpricedModels: ["eval-model"] },
            ],
          },
          launched: null,
          uncounted: [{ environmentId: offline, label: "Offline", threads: 2 }],
          machines: [
            { environmentId: box.environmentId, label: "Box", costUsd: 2_021_000 },
            { environmentId: attic, label: "Box", costUsd: 500_000 },
          ],
        });
        expect(
          root?.counted.map((row) => [row.environmentId, row.threadId, row.title, row.usedUsd]),
        ).toEqual([
          [here.environmentId, "root", "root", 1],
          [here.environmentId, "cell", "cell", 10],
          [box.environmentId, "scout", "scout", 1000],
          [attic, "moved-there", undefined, 20_000],
          ...["1", "2", "3", "4", "5"].map((name) => [attic, name, undefined, 100_000]),
        ]);
        // The link is below full access, so the attic's threads count but stay unnamed.
        expect(root?.largest.map((row) => [row.environmentId, row.threadId])).toEqual([
          [here.environmentId, "cell"],
          [here.environmentId, "root"],
          [box.environmentId, "scout-cell"],
          [box.environmentId, "scout"],
        ]);
        // Another view of the same tree shares the linked machine's answer.
        yield* service.read({ threadId: id("root") });
        expect(yield* Ref.get(reads)).toBe(1);
        const onKey = yield* Context.get(context, PeerMcpClient.PeerMcpClient).call({
          environmentId: box.environmentId,
          tool: "t3_thread_usage",
          arguments: { threadIds: [], since: "2026-11-01T00:00:00.000Z", keyHash: "hash" },
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: ThreadUsageRead,
        });
        expect(onKey).toEqual({ threads: [], onKeyUsd: 12 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("reads threads with starts of their own at once, each from its own start", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: (input) =>
          Ref.update(asked, (all) => [...all, input.arguments["since"] as string | undefined]).pipe(
            Effect.andThen(Effect.fail(unreachable)),
          ),
        threads: [
          [usageThread("root"), 1],
          [child("cell", "root", "root"), 10],
          [usageThread("done", { isSettled: true, launchedBy: id("cell") }), 200],
        ],
        remoteThreads: [remote("cell", "lost", offline)],
      });
      const late = "2026-11-01T10:01:00.000Z";
      const trees = yield* service.readTrees({
        threads: [
          { threadId: id("root") },
          { threadId: id("cell"), since: late },
          { threadId: id("cell") },
        ],
      });
      expect(trees.map((entry) => [entry.threadId, entry.tree.costUsd])).toEqual([
        ["root", 11],
        ["cell", 0],
        ["cell", 10],
      ]);
      expect(trees[0]?.counted.map((row) => [row.threadId, row.usedUsd, row.isSettled])).toEqual([
        ["root", 1, false],
        ["cell", 10, false],
        ["done", 200, true],
      ]);
      expect([...(yield* Ref.get(asked))].sort()).toEqual([late, undefined]);
    }),
  );

  const partsOf = ({ all, counted, elsewhere }: ThreadUsageService.ThreadUsageTree) => ({
    used: all.costUsd,
    parts:
      counted.reduce((sum, row) => sum + row.usedUsd, 0) +
      elsewhere.reduce((sum, row) => sum + row.usedUsd, 0) +
      (all.apps ?? []).reduce((sum, row) => sum + row.usd, 0),
  });

  it.effect("counts the turns its threads opened elsewhere, with the children of those turns", () =>
    Effect.gen(function* () {
      const inOther = (name: string, at: number) =>
        [
          usageThread(name, {
            parentThreadId: id("other"),
            rootThreadId: id("other"),
            isSubagent: true,
            createdAt: minute(at),
          }),
          at * 1_000,
        ] as const;
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: () => Effect.fail(unreachable),
        threads: [
          [usageThread("boss"), 1_000_000],
          [usageThread("root", { launchedBy: id("boss") }), 1],
          [child("cell", "root", "root"), 10],
          [child("scribe", "root", "root"), 0],
          [usageThread("other"), 5_000_000],
          inOther("before", 4),
          inOther("during", 6),
          inOther("after", 9),
          [usageThread("asker"), 7_000_000],
          [
            usageThread("boss-cell", {
              parentThreadId: id("boss"),
              rootThreadId: id("boss"),
              isSubagent: true,
              createdAt: minute(6),
            }),
            8_000_000,
          ],
        ],
        turns: [
          { id: "opened", thread: "other", cost: 500, from: 5, to: 8 },
          { id: "opened-later", thread: "other", cost: 70, from: 12, to: 13 },
          { id: "briefed", thread: "boss-cell", cost: 600, from: 7, to: 8 },
          { id: "reported", thread: "boss", cost: 9_000_000, from: 5, to: 8 },
          { id: "answered", thread: "asker", cost: 9_000_000, from: 5, to: 8 },
          { id: "asked", thread: "cell", cost: 20, from: 2, to: 3 },
          { id: "replied", thread: "root", cost: 30, from: 8, to: 9 },
        ],
        messages: [
          { from: "boss", to: "root", at: 0, startsThread: true, turns: ["turn:root"] },
          { from: "cell", to: "other", at: 5, turns: ["opened"] },
          { from: "scribe", to: "other", at: 12, turns: ["opened-later"] },
          { from: "cell", to: "boss-cell", at: 7, turns: ["briefed"] },
          { from: "other", to: "root", at: 8, turns: ["replied"] },
          { from: "root", to: "boss", at: 5, turns: ["reported"] },
          { from: "asker", to: "cell", at: 2, turns: ["asked"] },
          { from: "cell", to: "asker", at: 5, turns: ["answered"] },
        ],
        apps: { root: ["shell", 40_000], other: ["shell", 3_000_000], during: ["eval", 50_000] },
      });
      const [root, asker] = yield* service.readTrees({
        threads: [{ threadId: id("root") }, { threadId: id("asker") }],
      });
      expect(root?.counted.map((row) => [row.threadId, row.usedUsd])).toEqual([
        ["root", 31],
        ["cell", 30],
        ["scribe", 0],
      ]);
      expect(root?.elsewhere).toEqual([
        { environmentId: here.environmentId, threadId: "other", title: "other", usedUsd: 6_570 },
        {
          environmentId: here.environmentId,
          threadId: "boss-cell",
          title: "boss-cell",
          usedUsd: 600,
        },
      ]);
      expect(partsOf(root!)).toEqual({ used: 97_231, parts: 97_231 });
      // The same turn counts in the budget of whoever asked for it, too.
      expect(asker?.elsewhere.map((row) => [row.threadId, row.usedUsd])).toEqual([["cell", 20]]);
      const { tree } = yield* service.read({ threadId: id("root") });
      expect(tree?.costUsd).toBe(40_061);
    }),
  );

  it.effect("counts what its threads started on linked machines once, and names the silent", () =>
    Effect.gen(function* () {
      const old = descriptorOf("environment-old", "Old");
      const asleep = descriptorOf("environment-asleep", "Asleep");
      type Service = ThreadUsageService.ThreadUsageService["Service"];
      const services = new Map<EnvironmentId, Service>();
      const callPeer: ThreadUsageSources["callPeer"] = ({
        environmentId,
        arguments: input,
        requires,
      }) => {
        const service = services.get(environmentId);
        const asked = input as {
          readonly threadIds: ReadonlyArray<ThreadId>;
          readonly startedBy?: OrderSenders & { readonly environmentId: EnvironmentId };
        };
        if (environmentId === old.environmentId)
          return requires?.capability === "threadUsageTree" && !("startedBy" in input)
            ? service!
                .readTrees({ threads: asked.threadIds.map((threadId) => ({ threadId })) })
                .pipe(
                  Effect.map(
                    (threads) =>
                      ({
                        threads: threads.map((one) =>
                          Struct.omit(one, ["counted", "elsewhere", "machines", "roots", "all"]),
                        ),
                      }) as never,
                  ),
                  Effect.orDie,
                )
            : Effect.fail(
                new OrchestratorMcpFailure({ code: "invalid_request", message: "Too old." }),
              );
        if (service === undefined || asked.startedBy === undefined) return Effect.fail(unreachable);
        return service
          .answerLink({
            threads: asked.threadIds.map((threadId) => ({ threadId })),
            startedBy: asked.startedBy,
          })
          .pipe(
            Effect.map((answer) => answer as never),
            Effect.orDie,
          );
      };
      const fromHere = { fromMachine: here.environmentId };
      const fromBox = { fromMachine: box.environmentId };
      services.set(
        box.environmentId,
        yield* serviceOver({
          environmentId: box.environmentId,
          callPeer,
          links: [here],
          threads: [
            [
              usageThread("scout", {
                delegatedFrom: { environmentId: here.environmentId, threadId: id("cell") },
              }),
              100,
            ],
            [
              usageThread("assist", {
                delegatedFrom: { environmentId: here.environmentId, threadId: id("helped") },
              }),
              2_000_000,
            ],
            [usageThread("far"), 1_000],
            [child("far-cell", "far", "far"), 2_000],
            [usageThread("friend"), 8_000_000],
            [usageThread("neighbour"), 9_000_000],
          ],
          turns: [
            { id: "friendly", thread: "friend", cost: 30_000, from: 5, to: 6 },
            { id: "neighbourly", thread: "neighbour", cost: 400_000, from: 5, to: 6 },
          ],
          messages: [
            { from: "cell", ...fromHere, to: "scout", at: 1, startsThread: true },
            { from: "cell", ...fromHere, to: "far", at: 1, startsThread: true },
            { from: "far-cell", to: "friend", at: 5, turns: ["friendly"] },
            { from: "root", ...fromHere, to: "neighbour", at: 5, turns: ["neighbourly"] },
            { from: "root", ...fromHere, to: "far-cell", at: 7, turns: [] },
          ],
        }),
      );
      services.set(
        old.environmentId,
        yield* serviceOver({
          environmentId: old.environmentId,
          callPeer,
          threads: [
            [
              usageThread("veteran", {
                delegatedFrom: { environmentId: here.environmentId, threadId: id("cell") },
              }),
              4_000_000,
            ],
            [child("veteran-cell", "veteran", "veteran"), 6_000_000],
          ],
        }),
      );
      services.set(
        here.environmentId,
        yield* serviceOver({
          environmentId: here.environmentId,
          callPeer,
          links: [box, old, asleep],
          above: { cell: ["root"] },
          threads: [
            [usageThread("root"), 1],
            [child("cell", "root", "root"), 10],
            [usageThread("back"), 5_000],
            [usageThread("helped"), 6_000_000],
          ],
          turns: [
            { id: "report", thread: "root", cost: 2, from: 8, to: 9 },
            { id: "thanks", thread: "root", cost: 3, from: 10, to: 11 },
            { id: "help", thread: "helped", cost: 1_000_000, from: 12, to: 14 },
          ],
          messages: [
            { from: "far", ...fromBox, to: "root", at: 8, turns: ["report"] },
            { from: "neighbour", ...fromBox, to: "root", at: 10, turns: ["thanks"] },
            { from: "far-cell", ...fromBox, to: "back", at: 4, startsThread: true },
            { from: "cell", to: "helped", at: 12, turns: ["help"] },
          ],
          remoteThreads: [
            remote("cell", "scout", box.environmentId),
            { ...remote("cell", "veteran", old.environmentId), label: "Old" },
            { ...remote("helped", "assist", box.environmentId), startedAt: minute(13) },
          ],
        }),
      );
      const readOne = (machine: EnvironmentId, name: string) =>
        services
          .get(machine)!
          .readTrees({ threads: [{ threadId: id(name) }] })
          .pipe(Effect.map(([entry]) => entry!));

      const root = yield* readOne(here.environmentId, "root");
      expect(root.counted.map((row) => [row.environmentId, row.threadId, row.usedUsd])).toEqual([
        [here.environmentId, "root", 6],
        [here.environmentId, "cell", 10],
        [box.environmentId, "scout", 100],
        [old.environmentId, "veteran", 10_000_000],
        [box.environmentId, "far", 1_000],
        [box.environmentId, "far-cell", 2_000],
        [here.environmentId, "back", 5_000],
      ]);
      expect(root.elsewhere.map((row) => [row.threadId, row.usedUsd])).toEqual([
        ["friend", 30_000],
        ["neighbour", 400_000],
        ["helped", 3_000_000],
      ]);
      expect(partsOf(root)).toEqual({ used: 13_438_116, parts: 13_438_116 });
      expect(root.tree.costUsd).toBe(10_000_116);
      expect(root.missing).toEqual([
        { environmentId: old.environmentId, label: "Old" },
        { environmentId: asleep.environmentId, label: "Asleep" },
      ]);
      expect(root.machines).toEqual([
        { environmentId: box.environmentId, label: "Box", costUsd: 2_438_100 },
        { environmentId: old.environmentId, label: "Old", costUsd: 10_000_000 },
      ]);
      expect(root.roots).toEqual([
        { environmentId: box.environmentId, threadId: "scout", costUsd: 100 },
        { environmentId: old.environmentId, threadId: "veteran", costUsd: 10_000_000 },
        { environmentId: box.environmentId, threadId: "far", costUsd: 38_000 },
      ]);
      const itself = yield* readOne(box.environmentId, "far");
      expect(itself.all.costUsd).toBe(38_000);

      // Neither a report to a thread above its launcher nor an answer is billed to the sender.
      const far = yield* readOne(box.environmentId, "far");
      expect(far.elsewhere.map((row) => row.threadId)).toEqual(["friend"]);
      expect(far.all.costUsd).toBe(38_000);
      const neighbour = yield* readOne(box.environmentId, "neighbour");
      expect(neighbour.elsewhere).toEqual([]);
    }),
  );

  it.effect("counts a moved thread's work on both machines in one row", () =>
    Effect.gen(function* () {
      const boxService = yield* serviceOver({
        environmentId: box.environmentId,
        callPeer: () => Effect.fail(unreachable),
        threads: [
          [usageThread("landed"), 100],
          [child("landed-cell", "landed", "landed"), 1_000],
        ],
      });
      const online = yield* Ref.make(true);
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: () =>
          Effect.flatMap(Ref.get(online), (isOnline) =>
            isOnline
              ? boxService
                  .answerLink({
                    threads: [{ threadId: id("landed") }],
                    startedBy: { environmentId: here.environmentId, threadIds: [] },
                  })
                  .pipe(
                    Effect.map((answer) => answer as never),
                    Effect.orDie,
                  )
              : Effect.fail(unreachable),
          ),
        links: [box],
        threads: [
          [usageThread("root"), 1],
          [child("cell", "root", "root"), 10],
        ],
        remoteThreads: [remote("root", "landed", box.environmentId, "moved")],
      });
      const readRoot = service
        .readTrees({ threads: [{ threadId: id("root") }] })
        .pipe(Effect.map(([entry]) => entry!));
      const moved = yield* readRoot;
      expect(moved.counted.map((row) => [row.threadId, row.usedUsd])).toEqual([
        ["cell", 10],
        ["landed", 101],
        ["landed-cell", 1_000],
      ]);
      expect(partsOf(moved)).toEqual({ used: 1_111, parts: 1_111 });

      yield* Ref.set(online, false);
      yield* TestClock.adjust("1 minute");
      const silent = yield* readRoot;
      expect(silent.counted.map((row) => [row.threadId, row.usedUsd])).toEqual([
        ["root", 1],
        ["cell", 10],
      ]);
      expect(silent.machines).toEqual([]);
      expect(silent.missing.map((row) => row.label)).toEqual(["Box"]);
    }),
  );

  it.effect("follows a thread over two moves, and says what each machine on the way cost", () =>
    Effect.gen(function* () {
      const asleep = new Set<EnvironmentId>();
      const services = new Map<EnvironmentId, ThreadUsageService.ThreadUsageService["Service"]>();
      const callPeer: ThreadUsageSources["callPeer"] = ({ environmentId, arguments: input }) => {
        const service = services.get(environmentId);
        const asked = input as unknown as {
          readonly threadIds: ReadonlyArray<ThreadId>;
          readonly startedBy: OrderSenders & { readonly environmentId: EnvironmentId };
        };
        if (service === undefined || asleep.has(environmentId)) return Effect.fail(unreachable);
        return service
          .answerLink({
            threads: asked.threadIds.map((threadId) => ({ threadId })),
            startedBy: asked.startedBy,
          })
          .pipe(
            Effect.map((answer) => answer as never),
            Effect.orDie,
          );
      };
      const atticLink = descriptorOf("environment-attic", "Attic");
      services.set(
        attic,
        yield* serviceOver({
          environmentId: attic,
          callPeer,
          links: [box],
          threads: [[usageThread("third"), 1_000]],
          turns: [{ id: "landed-attic", thread: "third", cost: 5_000, from: 8, to: 9 }],
          messages: [
            {
              from: "second",
              fromMachine: box.environmentId,
              to: "third",
              at: 8,
              turns: ["landed-attic"],
            },
          ],
        }),
      );
      services.set(
        box.environmentId,
        yield* serviceOver({
          environmentId: box.environmentId,
          callPeer,
          links: [here, atticLink],
          threads: [
            [usageThread("second"), 100],
            [
              usageThread("scout", {
                delegatedFrom: { environmentId: here.environmentId, threadId: id("root") },
              }),
              20_000,
            ],
          ],
          turns: [{ id: "landed-box", thread: "second", cost: 500, from: 5, to: 6 }],
          messages: [
            {
              from: "first",
              fromMachine: here.environmentId,
              to: "second",
              at: 5,
              turns: ["landed-box"],
            },
          ],
          remoteThreads: [{ ...remote("second", "third", attic, "moved"), label: "Attic" }],
        }),
      );
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer,
        links: [box],
        threads: [
          [usageThread("root"), 1],
          [usageThread("first", { launchedBy: id("root") }), 10],
        ],
        turns: [{ id: "asked", thread: "first", cost: 300_000, from: 3, to: 4 }],
        messages: [
          { from: "root", to: "first", at: 0, startsThread: true, turns: ["turn:first"] },
          {
            from: "scout",
            fromMachine: box.environmentId,
            to: "first",
            at: 3,
            turns: ["asked"],
          },
        ],
        remoteThreads: [
          remote("root", "scout", box.environmentId),
          remote("first", "second", box.environmentId, "moved"),
        ],
      });
      services.set(here.environmentId, service);
      const readRoot = service
        .readTrees({ threads: [{ threadId: id("root") }] })
        .pipe(Effect.map(([entry]) => entry!));

      const root = yield* readRoot;
      expect(root.counted.map((row) => [row.threadId, row.usedUsd])).toEqual([
        ["root", 1],
        ["scout", 20_000],
        ["third", 306_610],
      ]);
      expect(root.elsewhere).toEqual([]);
      expect(partsOf(root)).toEqual({ used: 326_611, parts: 326_611 });
      expect(root.machines.map((row) => [row.environmentId, row.costUsd])).toEqual([
        [box.environmentId, 20_600],
        [attic, 6_000],
      ]);

      asleep.add(attic);
      yield* TestClock.adjust("1 minute");
      const without = yield* readRoot;
      expect(without.machines.map((row) => [row.environmentId, row.costUsd])).toEqual([
        [box.environmentId, 20_600],
      ]);
      expect(without.missing.map((row) => row.environmentId)).toEqual([attic]);
    }),
  );

  it.effect("reads any number of starts in the time of one while a machine sleeps", () =>
    Effect.gen(function* () {
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: () => Effect.never,
        links: [box],
        threads: [[usageThread("root"), 1]],
      });
      const reading = yield* Effect.forkChild(
        service.readTrees({
          threads: Array.from({ length: 12 }, (_, at) => ({
            threadId: id("root"),
            since: minute(at),
          })),
        }),
      );
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(reading)).toHaveLength(12);
    }),
  );

  it.effect("a machine that sleeps two links away doesn't hide the one in front of it", () =>
    Effect.gen(function* () {
      const boxService = yield* serviceOver({
        environmentId: box.environmentId,
        callPeer: () => Effect.never,
        threads: [
          [
            usageThread("scout", {
              delegatedFrom: { environmentId: here.environmentId, threadId: id("root") },
            }),
            1000,
          ],
        ],
        remoteThreads: [remote("scout", "asleep", offline)],
      });
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: ({ arguments: input }) =>
          boxService.readTrees({ ...input, threads: [{ threadId: id("scout") }] }).pipe(
            Effect.map((threads) => ({ threads }) as never),
            Effect.orDie,
          ),
        threads: [[usageThread("root"), 1]],
        remoteThreads: [remote("root", "scout", box.environmentId)],
      });
      const reading = yield* Effect.forkChild(
        service.readTrees({ threads: [{ threadId: id("root") }] }),
      );
      yield* TestClock.adjust("10 seconds");
      const [root] = yield* Fiber.join(reading);
      expect(root?.tree.costUsd).toBe(1001);
      expect(root?.uncounted.map((row) => row.label)).toEqual(["Offline"]);
    }),
  );
});

describe("usage corrected from a session's logs", () => {
  const logged = (
    timestampMs: number,
    cachedInputTokens: number,
    fields: Partial<LoggedRequest> = {},
  ): LoggedRequest => ({
    model: "opus",
    speed: "standard",
    main: true,
    log: "main",
    timestampMs,
    reasoningTokens: 0,
    counts: {
      uncachedInputTokens: 0,
      cachedInputTokens,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
      outputTokens: 1,
    },
    ...fields,
  });
  const turn = (
    id: string,
    startedMs: number,
    endedMs: number,
    recorded: TurnTokenUsage | null,
  ) => ({
    id,
    startedMs,
    endedMs,
    usage: recorded,
  });
  const rows = (corrected: TurnTokenUsage | null | undefined) =>
    corrected?.modelUsage?.map((row) => [row.cachedInputTokens, row.modelCalls]);

  it("gives each request to one turn: its own, or the one that started the subagent", () => {
    const helper = { main: false, log: "helper" };
    const corrected = correctSessionTurns(
      [turn("first", 100, 200, null), turn("second", 300, 400, null)],
      [
        // Copied from the session this one was forked off.
        logged(50, 900),
        logged(150, 10),
        logged(160, 20, helper),
        logged(250, 30, helper),
        logged(350, 40),
        logged(360, 50, helper),
        logged(450, 60, helper),
      ],
    );
    expect(rows(corrected.get("first"))).toEqual([[120, 4]]);
    expect(rows(corrected.get("second"))).toEqual([[90, 2]]);
    expect(corrected.get("first")).toMatchObject({
      usageStatus: "partial",
      inputTokens: 10,
      hasSubagents: true,
    });
  });

  it("keeps plausible side work of an old record, not a resumed session's history", () => {
    const corrected = (otherInput: number) =>
      rows(
        correctSessionTurns(
          [
            turn(
              "turn",
              100,
              200,
              usage({
                inputTokens: 1_000,
                outputTokens: 1,
                otherUsage: { inputTokens: otherInput, outputTokens: 0 },
              }),
            ),
          ],
          [logged(150, 1_000)],
        ).get("turn"),
      );
    expect(corrected(0)).toEqual([[1_000, 1]]);
    expect(corrected(900)).toEqual([
      [1_000, 1],
      [900, undefined],
    ]);
    expect(corrected(5_000_000)).toEqual([
      [1_000, 1],
      [1_100, undefined],
    ]);
  });

  it("leaves a turn as recorded when the log lacks its requests", () => {
    const recorded = usage({ inputTokens: 1_000, outputTokens: 1 });
    expect(correctSessionTurns([turn("turn", 100, 200, recorded)], []).get("turn")).toBeNull();
  });

  it("counts a wake stored after its requests once, whether or not its record finds them", () => {
    const wake = (recorded: number) => {
      const turns = [
        turn("before", 100, 200, usage({ inputTokens: 1_000, outputTokens: 1 })),
        turn("wake", 900, 900, usage({ inputTokens: recorded, outputTokens: 2 })),
      ];
      const requests = [logged(150, 1_000), logged(300, 400), logged(310, 500), logged(320, 600)];
      const corrected = correctSessionTurns(turns, requests);
      const beyond = [corrected, new Map(corrected).set("wake", null)].map((counted) =>
        countedBeyondLog(turns, requests, counted),
      );
      return { rows: [...corrected.values()].map(rows), beyond };
    };
    expect(wake(900)).toEqual({ rows: [[[1_600, 2]], [[900, 2]]], beyond: [0, 0] });
    expect(wake(950)).toEqual({ rows: [[[2_500, 4]], []], beyond: [0, 952] });
    const lost = [
      turn("before", 100, 200, usage({ inputTokens: 1_000, outputTokens: 1 })),
      turn("lost", 900, 900, usage({ inputTokens: 950, outputTokens: 2 })),
    ];
    expect(correctSessionTurns(lost, [logged(150, 1_000)]).get("lost")).toBeNull();
  });

  it("counts a turn inside another turn's time once", () => {
    const recorded = (inputTokens: number, outputTokens: number) =>
      usage({ inputTokens, outputTokens, otherUsage: { inputTokens: 0, outputTokens: 0 } });
    const total = (turns: ReadonlyArray<SessionTurn>, requests: ReadonlyArray<LoggedRequest>) =>
      [...correctSessionTurns(turns, requests).values()]
        .flatMap((corrected) => corrected?.modelUsage ?? [])
        .reduce((sum, row) => sum + row.cachedInputTokens, 0);
    // One run replayed the wakes from both sides of a user's turn.
    const around = [
      turn("before", 0, 100, recorded(1_000, 1)),
      turn("wakes", 250, 870, recorded(4_100, 2)),
      turn("user", 300, 800, recorded(3_000, 1)),
    ];
    const requests = [logged(50, 1_000), logged(260, 2_000), logged(500, 3_000)];
    expect(total(around, [...requests, logged(860, 2_100)])).toBe(8_100);
    const inside = [
      turn("before", 0, 100, recorded(1_000, 1)),
      turn("user", 250, 870, recorded(3_000, 2)),
      turn("wake", 300, 800, recorded(2_000, 1)),
    ];
    const nested = [logged(50, 1_000), logged(260, 1_000), logged(500, 2_000), logged(860, 2_000)];
    expect(total(inside, nested)).toBe(6_000);
  });

  /** One Claude session: its turns, its logs in a real folder, and the job that corrects them. */
  const withSession = <A, E>(
    body: (session: {
      readonly log: (
        file: "main" | "helper",
        id: string,
        minute: number,
        usage: { readonly [field: string]: unknown },
      ) => Effect.Effect<void>;
      readonly turn: (
        id: string,
        started: number,
        ended: number,
        recorded: TurnTokenUsage | null,
      ) => Effect.Effect<void, SqlError>;
      readonly allow: (allowed: boolean) => Effect.Effect<void>;
      readonly sweepAt: (
        minute: number,
      ) => Effect.Effect<number, PersistenceSqlError | UsageReadError>;
      readonly corrected: Effect.Effect<
        ReadonlyMap<string, TurnUsageCorrection>,
        PersistenceSqlError
      >;
      /** Cache reads by turn, as recorded where nothing was corrected. */
      readonly reads: Effect.Effect<Record<string, number>, PersistenceSqlError>;
      readonly storedTurns: Effect.Effect<number, SqlError>;
      /** Leaves a turn's correction as the first counting rule stored one it found nothing for. */
      readonly keptByOldRule: (id: string) => Effect.Effect<void, SqlError>;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "turn-usage-corrections-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
      );
      const project = NodePath.join(root, "projects", "project");
      const files = {
        main: NodePath.join(project, "session.jsonl"),
        helper: NodePath.join(project, "session", "subagents", "agent-1.jsonl"),
      };
      const at = (minute: number) =>
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse("2026-12-01T12:00:00.000Z") + minute * 60_000),
        );
      const allowed = yield* Ref.make(true);
      const layerCorrections = Layer.effect(
        TurnUsageCorrections,
        makeCorrections(
          Effect.map(Ref.get(allowed), (granted) => [
            {
              driver: "claudeAgent",
              provider: "claude" as const,
              instanceIds: new Set(granted ? ["claudeAgent"] : []),
              dirs: granted ? [NodePath.join(root, "projects")] : [],
              format: claudeUsageFormat,
              resolveSpeeds: () => Effect.succeed(new Map()),
            },
          ]),
        ),
      );
      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const corrections = yield* TurnUsageCorrections;
        const recorded = new Map<string, TurnTokenUsage | null>();
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, provider, driver, provider_instance_id, status,
            updated_at, payload_json
          ) VALUES ('provider-thread', 'thread', 'claudeAgent', 'claudeAgent', 'claudeAgent',
            'active', ${at(0)}, ${JSON.stringify({ nativeThreadRef: { nativeId: "session" } })})`;
        const corrected = corrections.forThreads([ThreadId.make("thread")]);
        return yield* body({
          log: (file, id, minute, fields) =>
            Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.dirname(files[file]), { recursive: true });
              await NodeFSP.appendFile(
                files[file],
                `${JSON.stringify({
                  type: "assistant",
                  timestamp: at(minute),
                  sessionId: "session",
                  requestId: id,
                  message: {
                    id,
                    model: "claude-opus-5-6",
                    usage: { input_tokens: 0, output_tokens: 1, ...fields },
                  },
                })}\n`,
              );
            }),
          turn: (id, started, ended, usageRecord) =>
            Effect.suspend(() => {
              recorded.set(id, usageRecord);
              return sql`
                INSERT INTO orchestration_v2_projection_provider_turns (
                  provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status,
                  started_at, completed_at, payload_json
                ) VALUES (${id}, 'thread', 'provider-thread', ${`node:${id}`}, ${recorded.size},
                  'completed', ${at(started)}, ${at(ended)},
                  ${JSON.stringify(usageRecord === null ? {} : { turnTokenUsage: usageRecord })})`;
            }).pipe(Effect.asVoid),
          allow: (granted) => Ref.set(allowed, granted),
          sweepAt: Effect.fnUntraced(function* (minute) {
            yield* TestClock.setTime(Date.parse(at(minute)));
            const running = yield* Effect.forkChild(corrections.sweep);
            yield* TestClock.adjust("1 minute");
            return yield* Fiber.join(running);
          }),
          corrected,
          reads: Effect.map(corrected, (found) =>
            Object.fromEntries(
              [...recorded].map(([id, record]) => [
                id,
                ((found.get(id)?.usage ?? record)?.modelUsage ?? []).reduce(
                  (total, row) => total + row.cachedInputTokens,
                  0,
                ),
              ]),
            ),
          ),
          storedTurns: sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM turn_usage_corrections
          `.pipe(Effect.map(([row]) => row?.count ?? 0)),
          keptByOldRule: (id) =>
            sql`
              UPDATE turn_usage_corrections SET usage_json = NULL, counting_rule = 1
              WHERE provider_turn_id = ${id}
            `.pipe(Effect.asVoid),
        });
      }).pipe(
        Effect.provide(
          layerCorrections.pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.scoped);
  const read = (tokens: number) => ({ cache_read_input_tokens: tokens });
  /** A finished turn's record: cache reads of its own requests, then of the rest. */
  const measured = (own: number, calls: number, rest = 0, hasSubagents = false): TurnTokenUsage => {
    const row = {
      model: "claude-opus-5-6",
      uncachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 1,
    };
    return {
      usageStatus: "complete",
      usageScope: "main_agent",
      inputTokens: own,
      cachedInputTokens: own,
      outputTokens: 1,
      hasSubagents,
      models: ["claude-opus-5-6"],
      modelUsage: [
        { ...row, cachedInputTokens: own, modelCalls: calls },
        ...(rest > 0 ? [{ ...row, cachedInputTokens: rest }] : []),
      ],
    };
  };

  it.effect("corrects a stopped turn once, from logs the user allowed", () =>
    withSession((session) =>
      Effect.gen(function* () {
        const write = {
          input_tokens: 1,
          cache_creation_input_tokens: 8,
          cache_creation: { ephemeral_1h_input_tokens: 8 },
        };
        yield* session.log("main", "main", 1, { ...write, output_tokens: 5 });
        yield* session.log("helper", "helper", 2, { ...write, output_tokens: 7 });
        yield* session.turn("stopped", 0, 5, null);

        expect(yield* session.sweepAt(10)).toBe(0);
        yield* session.allow(false);
        expect(yield* session.sweepAt(60)).toBe(0);
        yield* session.allow(true);
        expect(yield* session.sweepAt(90)).toBe(1);
        expect(yield* session.sweepAt(120)).toBe(0);
        expect((yield* session.corrected).get("stopped")).toMatchObject({
          completedAt: "2026-12-01T12:05:00.000Z",
          usage: {
            usageStatus: "partial",
            inputTokens: 9,
            outputTokens: 5,
            hasSubagents: true,
            modelUsage: [
              {
                model: "claude-opus-5-6",
                uncachedInputTokens: 2,
                cacheCreationTokens: 16,
                cacheCreation1hTokens: 16,
                outputTokens: 12,
                modelCalls: 2,
              },
            ],
          },
        });
      }),
    ),
  );

  it.effect("counts a helper's requests once when a later turn's record holds them too", () =>
    withSession((session) =>
      Effect.gen(function* () {
        yield* session.log("main", "a1", 5, read(1_000));
        yield* session.log("helper", "s1", 8, read(100));
        yield* session.log("helper", "s2", 20, read(200));
        yield* session.log("helper", "s3", 35, read(300));
        yield* session.turn("first", 0, 10, measured(1_100, 2, 0, true));
        yield* session.sweepAt(45);
        yield* session.log("main", "b1", 61, read(2_000));
        yield* session.turn("second", 60, 65, measured(2_000, 1, 500));
        yield* session.sweepAt(100);
        expect(yield* session.reads).toEqual({ first: 1_600, second: 2_000 });
      }),
    ),
  );

  it.effect("counts a helper that goes on after its turn was corrected", () =>
    withSession((session) =>
      Effect.gen(function* () {
        yield* session.log("main", "a1", 5, read(1_000));
        yield* session.log("helper", "s1", 8, read(100));
        yield* session.turn("turn", 0, 10, measured(1_100, 2, 0, true));
        yield* session.sweepAt(45);
        yield* session.log("helper", "s2", 300, read(4_000));
        yield* session.sweepAt(301);
        expect(yield* session.reads).toEqual({ turn: 5_100 });
        expect(yield* session.sweepAt(600)).toBe(0);
      }),
    ),
  );

  it.effect("gives a request back to the turn that was stored after the logs were read", () =>
    withSession((session) =>
      Effect.gen(function* () {
        yield* session.log("main", "a1", 5, read(1_000));
        yield* session.log("helper", "s1", 8, read(100));
        yield* session.turn("first", 0, 10, measured(1_100, 2, 0, true));
        yield* session.log("main", "b1", 45, read(2_000));
        yield* session.sweepAt(45);
        yield* session.turn("second", 44.9, 46, measured(2_000, 1));
        yield* session.sweepAt(100);
        expect(yield* session.reads).toEqual({ first: 1_100, second: 2_000 });
      }),
    ),
  );

  it.effect("counts a session again that an older rule counted twice, once", () =>
    withSession((session) =>
      Effect.gen(function* () {
        yield* session.log("main", "a1", 5, read(1_000));
        yield* session.turn("turn", 0, 10, measured(1_000, 1, 0, true));
        yield* session.log("main", "w1", 20, read(2_000));
        yield* session.turn("wake", 90, 90, measured(2_000, 1));
        yield* session.sweepAt(130);
        yield* session.keptByOldRule("wake");
        expect((yield* session.corrected).has("wake")).toBe(false);
        expect(yield* session.sweepAt(160)).toBe(2);
        expect((yield* session.corrected).has("wake")).toBe(true);
        expect(yield* session.reads).toEqual({ turn: 1_000, wake: 2_000 });
        expect(yield* session.sweepAt(190)).toBe(0);
      }),
    ),
  );

  it.effect("stores that a provider without a folder logged nothing, until it does", () =>
    withSession((session) =>
      Effect.gen(function* () {
        yield* session.turn("turn", 0, 10, null);
        yield* session.sweepAt(45);
        expect(yield* session.storedTurns).toBe(1);
        yield* session.log("main", "a1", 5, read(1_000));
        yield* session.sweepAt(90);
        expect(yield* session.reads).toEqual({ turn: 1_000 });
      }),
    ),
  );
});
