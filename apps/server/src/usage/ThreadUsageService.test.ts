import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
  type TurnTokenUsage,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as ThreadUsageHandlers from "../mcp/toolkits/threadUsage/handlers.ts";
import { ThreadUsageToolkit } from "../mcp/toolkits/threadUsage/tools.ts";
import {
  type ProjectionThreadUsageRecords,
  type ProjectionUsageThread,
} from "../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";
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
  ...fields,
});

describe("thread usage", () => {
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
            threadId: thread,
            startedAt: null,
            completedAt: null,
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
        threadId,
        startedAt: null,
        completedAt: null,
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
      threadId: thread,
      startedAt: null,
      completedAt: null,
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
          threadId: thread,
          startedAt: "2026-11-01T10:00:00.000Z",
          completedAt: "2026-11-01T10:01:00.000Z",
          usage: usage({ inputTokens: 10, outputTokens: 1, models: ["priced"] }),
        },
        {
          threadId: thread,
          startedAt: "2026-11-01T10:05:00.000Z",
          completedAt: null,
          usage: usage({ inputTokens: 3, outputTokens: 0, models: ["mystery"] }),
        },
        {
          threadId: fork,
          startedAt: "2026-11-01T11:00:00.000Z",
          completedAt: "2026-11-01T11:00:30.000Z",
          usage: null,
        },
        {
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
      providerTurns: 4,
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
  const box = descriptorOf("environment-box", "Box", { threadUsageTree: true });
  const offline = EnvironmentId.make("environment-offline");
  const id = (name: string) => ThreadId.make(name);
  const child = (name: string, parent: string, root: string) =>
    usageThread(name, { parentThreadId: id(parent), rootThreadId: id(root) });

  type Linked = ProjectionThreadUsageRecords["remoteThreads"][number];
  const remote = (parent: string, threadId: string, there: EnvironmentId, delegated = true) =>
    ({
      parentThreadId: id(parent),
      environmentId: there,
      threadId: id(threadId),
      label: there === offline ? "Offline" : "Box",
      delegated,
    }) satisfies Linked;

  /** Every thread runs one turn; its output tokens are its cost. */
  const serviceOver = (input: {
    readonly environmentId: EnvironmentId;
    readonly threads: ReadonlyArray<readonly [ProjectionUsageThread, cost: number]>;
    readonly remoteThreads?: ReadonlyArray<Linked>;
    readonly callPeer: ThreadUsageSources["callPeer"];
  }) =>
    ThreadUsageService.make({
      environmentId: input.environmentId,
      callPeer: input.callPeer,
      pricer: Effect.succeed({
        pricing: { status: "fresh", source: "openrouter", fetchedAt: null, knownModels: 1 },
        price: (_, totals) => totals.outputTokens,
      }),
      records: () =>
        Effect.succeed({
          threads: new Map(input.threads.map(([thread]) => [thread.id, thread])),
          toolCalls: new Map(),
          remoteThreads: input.remoteThreads ?? [],
          providerTurns: input.threads.map(([thread, cost]) => ({
            threadId: thread.id,
            startedAt: "2026-11-01T10:00:00.000Z",
            completedAt: "2026-11-01T10:01:00.000Z",
            usage: usage({ outputTokens: cost, models: ["m"] }),
          })),
        }),
    });

  it.effect("covers what is under the thread, not beside it, and names launched work apart", () =>
    Effect.gen(function* () {
      const service = yield* serviceOver({
        environmentId: here.environmentId,
        callPeer: () => Effect.die("nothing is linked"),
        threads: [
          [usageThread("root"), 1],
          [child("loop", "root", "root"), 10],
          [child("cell", "loop", "root"), 200],
          [child("helper", "cell", "root"), 0],
          [child("sibling", "root", "root"), 3000],
          [usageThread("launched", { launchedBy: id("cell") }), 40_000],
          [child("launched-cell", "launched", "launched"), 500_000],
        ],
      });
      const loop = yield* service.read(id("loop"));
      expect(loop.tree).toMatchObject({ costUsd: 210, threads: 3 });
      expect(loop.lineage.costUsd).toBe(3211);
      expect(loop.launched).toMatchObject({ costUsd: 540_000, threads: 2 });
      expect(loop.largest?.map((row) => [row.threadId, row.costUsd])).toEqual([
        ["cell", 200],
        ["loop", 10],
      ]);
      const trees = yield* service.readTrees({ threadIds: [id("root"), id("cell"), id("gone")] });
      expect(trees.map((entry) => entry.tree.costUsd)).toEqual([3211, 200]);
    }),
  );

  it.effect("adds delegated threads of linked machines, and says which it could not count", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The box answers with the real service, whose own work went on to a machine it can't reach.
        const boxContext = yield* Layer.build(layerLinkingEnvironment(box));
        const boxService = yield* serviceOver({
          environmentId: box.environmentId,
          callPeer: Context.get(boxContext, PeerMcpClient.PeerMcpClient).call,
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
          remoteThreads: [remote("scout-cell", "lost-there", offline)],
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
          remoteThreads: [
            remote("cell", "scout", box.environmentId),
            // Only messaged from here, so its work is another thread's.
            remote("cell", "neighbour", box.environmentId, false),
            remote("cell", "lost", offline),
          ],
        });

        const [root] = yield* service.readTrees({ threadIds: [id("root")] });
        expect(root).toMatchObject({
          thread: { costUsd: 1 },
          tree: { costUsd: 21_011, threads: 4 },
          launched: null,
          uncounted: [{ environmentId: offline, label: "Offline", threads: 2 }],
        });
        expect(root?.largest.map((row) => [row.environmentId, row.threadId])).toEqual([
          [box.environmentId, "scout-cell"],
          [box.environmentId, "scout"],
          [here.environmentId, "cell"],
          [here.environmentId, "root"],
        ]);
        // Another view of the same tree shares the linked machine's answer.
        yield* service.read(id("root"));
        expect(yield* Ref.get(reads)).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
