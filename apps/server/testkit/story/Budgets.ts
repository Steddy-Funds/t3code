import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  type ThreadBudgetAmounts,
  type ThreadBudgetError,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { quickActionMessage } from "@t3tools/shared/quickActions";
import { budgetGoOnActions } from "@t3tools/shared/threadBudgetGoOn";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ThreadAppUsage from "../../src/appKeys/ThreadAppUsage.ts";
import * as LinkStops from "../../src/auth/LinkStops.ts";
import * as BudgetAppKeys from "../../src/budget/BudgetAppKeys.ts";
import * as BudgetCounting from "../../src/budget/BudgetCounting.ts";
import * as BudgetFigures from "../../src/budget/BudgetFigures.ts";
import * as BudgetLinesHere from "../../src/budget/BudgetLinesHere.ts";
import * as BudgetLinks from "../../src/budget/BudgetLinks.ts";
import * as BudgetMessages from "../../src/budget/BudgetMessages.ts";
import * as BudgetPauses from "../../src/budget/BudgetPauses.ts";
import * as BudgetQuickAction from "../../src/budget/BudgetQuickAction.ts";
import * as BudgetStore from "../../src/budget/BudgetStore.ts";
import * as BudgetTurnLine from "../../src/budget/BudgetTurnLine.ts";
import { childrenOf, threadsUnder } from "../../src/budget/budgetTree.ts";
import type { ThreadBudgets } from "../../src/budget/ThreadBudgets.ts";
import * as ThreadBudgetsLive from "../../src/budget/ThreadBudgetsLive.ts";
import * as ThreadBudgetWorker from "../../src/budget/ThreadBudgetWorker.ts";
import * as ServerEnvironment from "../../src/environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../src/orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../../src/orchestration-v2/runtimeLayer.ts";
import * as ThreadPauseService from "../../src/orchestration-v2/ThreadPauseService.ts";
import type * as SqlitePersistence from "../../src/persistence/Sqlite.ts";
import * as ServerSettings from "../../src/serverSettings.ts";
import * as UserClock from "../../src/userClock/UserClock.ts";
import { StepFailed } from "./Report.ts";
import type { Step } from "./Step.ts";
import { type CommandBuilder, projectionOf } from "./ThreadCommands.ts";

interface Cost {
  readonly threadId: ThreadId;
  readonly usd: number;
  readonly atMs: number;
}

export interface StoryBudgets {
  readonly budgets: ThreadBudgets["Service"];
  readonly costs: Array<Cost>;
}

const HERE = EnvironmentId.make("environment-story");

const layerCounting = (costs: ReadonlyArray<Cost>) =>
  Layer.effect(
    BudgetCounting.BudgetCounting,
    Effect.gen(function* () {
      const store = yield* BudgetStore.BudgetStore;
      return yield* BudgetCounting.rememberingLast(
        Effect.fnUntraced(function* (asks) {
          const tree = yield* store.treeOf(asks.map(({ threadId }) => threadId));
          const children = childrenOf(tree);
          return new Map(
            asks.map(({ threadId, since }): [ThreadId, BudgetCounting.BudgetCount] => {
              const counted = new Set([
                threadId,
                ...threadsUnder(children, threadId).map(({ id }) => id),
              ]);
              const sumOf = (isCounted: (id: ThreadId) => boolean) =>
                costs
                  .filter(
                    (cost) =>
                      isCounted(cost.threadId) &&
                      (since === null || cost.atMs >= since.epochMilliseconds),
                  )
                  .reduce((sum, { usd }) => sum + usd, 0);
              return [
                threadId,
                {
                  usedUsd: sumOf((id) => counted.has(id)),
                  ownUsd: sumOf((id) => id === threadId),
                  agents: [],
                  unnamedAgents: 0,
                  apps: [],
                  machines: [],
                  roots: [],
                  isPartial: false,
                  unpricedModels: [],
                  uncounted: [],
                },
              ];
            }),
          );
        }),
      );
    }),
  );

/** The budget as `server.ts` wires it, over a count of what the story spends. */
export const layers = (
  layerDatabase: typeof SqlitePersistence.layerMemory,
  costs: ReadonlyArray<Cost>,
) => {
  const layerReader = Layer.merge(ServerSettings.layerTest({}), UserClock.layerOf(null));
  const layerShared = Layer.mergeAll(
    BudgetFigures.layer,
    BudgetStore.layer.pipe(Layer.provide(ThreadAppUsage.layer)),
  ).pipe(Layer.provide(layerDatabase));
  return {
    overTheOrchestrator: ThreadBudgetsLive.layer.pipe(
      Layer.provide(ThreadBudgetWorker.layer),
      Layer.provide(
        Layer.mergeAll(
          BudgetLinesHere.layer.pipe(Layer.provide(LinkStops.layer)),
          BudgetLinks.layerNone,
          BudgetAppKeys.layerNone,
        ),
      ),
      Layer.provide(BudgetMessages.layer),
      Layer.provide(BudgetPauses.layer),
      Layer.provide(
        Layer.mergeAll(
          BudgetLinesHere.layer.pipe(Layer.provide(LinkStops.layer)),
          BudgetLinks.layerNone,
          BudgetAppKeys.layerNone,
        ),
      ),
      Layer.provide(layerCounting(costs)),
      Layer.provide(
        Layer.mergeAll(
          ThreadPauseService.layer,
          RuntimeLayer.layerEventSink,
          ProjectionStore.layer,
          IdAllocator.layer,
          layerReader,
          layerShared,
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(HERE),
            getDescriptor: Effect.die("no story asks what this machine can do"),
          }),
        ),
      ),
      Layer.provide(Layer.merge(layerDatabase, NodeCrypto.layer)),
    ),
    underTheOrchestrator: Layer.merge(BudgetTurnLine.layer, BudgetQuickAction.layer).pipe(
      Layer.provide(Layer.merge(layerShared, layerReader)),
    ),
  };
};

const change = (
  label: string,
  threadId: ThreadId,
  make: (
    world: StoryBudgets,
    threadId: ThreadId,
  ) => Effect.Effect<unknown, StepFailed | ThreadBudgetError>,
): Step => ({
  _tag: "Budget",
  label,
  threadId,
  act: (world, id) =>
    make(world, id).pipe(
      Effect.catchTags({
        ThreadBudgetError: ({ reason, detail }) =>
          Effect.fail(new StepFailed({ message: `${label}: ${reason}, ${detail ?? ""}` })),
      }),
      Effect.asVoid,
    ),
});

const user = { type: "user" } as const;

export const Budget = {
  set: (threadId: ThreadId, usd: number): Step =>
    change(`the user sets $${usd}`, threadId, ({ budgets }, id) =>
      budgets.set(user, { threadId: id, usd }),
    ),

  dueIn: (threadId: ThreadId, wait: Duration.Input): Step =>
    change("the user sets a due date", threadId, ({ budgets }, id) =>
      Effect.flatMap(DateTime.now, (now) =>
        budgets.set(user, { threadId: id, dueAt: DateTime.addDuration(now, wait) }),
      ),
    ),

  limitsInForce: (
    threadId: ThreadId,
    check: (now: ThreadBudgetAmounts | undefined, atMs: number) => void,
  ): Step =>
    change("the limits in force", threadId, ({ budgets }, id) =>
      Effect.gen(function* () {
        const snapshot = Option.getOrUndefined(yield* Stream.runHead(budgets.changes));
        const amounts = snapshot?.budgets.find((one) => one.threadId === id);
        const atMs = yield* Clock.currentTimeMillis;
        yield* Effect.try({
          try: () => check(amounts, atMs),
          catch: (cause) => new StepFailed({ message: String(cause) }),
        });
      }),
    ),

  takeOff: (threadId: ThreadId): Step =>
    change("the user takes the budget off", threadId, ({ budgets }, id) =>
      budgets.set(user, { threadId: id, usd: null, dueAt: null }),
    ),

  goOnTo: (threadId: ThreadId, usd: number): Step =>
    change(`the user lets it go on, to $${usd}`, threadId, ({ budgets }, id) =>
      budgets.goOn(user, { threadId: id, usd }),
    ),

  spend: (threadId: ThreadId, usd: number): Step =>
    change(`$${usd} is spent`, threadId, ({ costs }, id) =>
      Effect.map(Clock.currentTimeMillis, (atMs) => costs.push({ threadId: id, usd, atMs })),
    ),

  clickGoOn: (threadId: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "click Let it go on",
    threadId,
    build: Effect.fn("Story.Budget.clickGoOn")(function* (ctx, id) {
      const { thread, runs } = yield* projectionOf(ctx.orchestrator, id);
      const offer = budgetGoOnActions(thread, runs);
      const action = offer?.actions[0];
      if (offer === null || action === undefined)
        return yield* new StepFailed({ message: `${id} offers nothing to go on with` });
      return {
        type: "message.dispatch" as const,
        commandId: ctx.nextCommandId("go-on"),
        threadId: id,
        messageId: ctx.nextMessageId("go-on"),
        ...quickActionMessage(action, "", undefined),
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "user" as const,
        creationSource: "web" as const,
        quickActionClick: {
          actionId: action.id,
          text: "",
          from: { type: "socket" as const, offer },
        },
      };
    }),
  }),
};
