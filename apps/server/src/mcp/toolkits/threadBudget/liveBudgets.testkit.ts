import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadAppUsage from "../../../appKeys/ThreadAppUsage.ts";
import * as BudgetCounting from "../../../budget/BudgetCounting.ts";
import * as BudgetFigures from "../../../budget/BudgetFigures.ts";
import * as BudgetMessages from "../../../budget/BudgetMessages.ts";
import { BudgetPauses } from "../../../budget/BudgetPauses.ts";
import * as BudgetStore from "../../../budget/BudgetStore.ts";
import * as ThreadBudgetsLive from "../../../budget/ThreadBudgetsLive.ts";
import { ThreadBudgetWorker } from "../../../budget/ThreadBudgetWorker.ts";

const countOf = (usedUsd = 0): BudgetCounting.BudgetCount => ({
  usedUsd,
  ownUsd: usedUsd,
  isPartial: false,
  agents: [],
  unnamedAgents: 0,
  apps: [],
  machines: [],
  roots: [],
  unpricedModels: [],
  uncounted: [],
});

const pausesNothing = Layer.succeed(BudgetPauses, {
  stopped: Effect.succeed([]),
  stop: () => Effect.void,
  goOn: () => Effect.void,
});

export const liveBudgets = (usedUsd: ReadonlyMap<ThreadId, number>) => {
  const readAll: BudgetCounting.BudgetCounting["Service"]["readAll"] = (asks) =>
    Effect.sync(
      () => new Map(asks.map(({ threadId }) => [threadId, countOf(usedUsd.get(threadId))])),
    );
  return ThreadBudgetsLive.layer.pipe(
    Layer.provide(Layer.succeed(ThreadBudgetWorker, { refresh: Effect.void })),
    Layer.provide(pausesNothing),
    Layer.provide(BudgetMessages.layer),
    Layer.provide(IdAllocator.layer),
    Layer.provide(NodeCrypto.layerSecureRandom),
    Layer.provide(Layer.succeed(BudgetCounting.BudgetCounting, { readAll, readSoon: readAll })),
    Layer.provide(BudgetFigures.layer),
    Layer.provide(BudgetStore.layer.pipe(Layer.provide(ThreadAppUsage.layer))),
  );
};
