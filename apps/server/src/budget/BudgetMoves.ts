import {
  type ThreadBudget,
  ThreadBudgetError,
  type ThreadId,
  type ThreadManagedFrom,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { managersOf } from "./budgetTree.ts";
import { writeBudgetWith } from "./budgetWrites.ts";
import * as ThreadBudgets from "./ThreadBudgets.ts";

export interface BudgetLuggage {
  readonly budget?: ThreadBudget;
  readonly managedFrom?: ThreadManagedFrom;
}

export const BudgetMoves = Context.Reference<{
  readonly pack: (threadId: ThreadId) => Effect.Effect<BudgetLuggage, ThreadBudgetError>;
  readonly leave: (threadId: ThreadId) => Effect.Effect<void>;
}>("t3/budget/BudgetMoves", {
  defaultValue: () => ({
    pack: () => Effect.succeed({}),
    leave: () => Effect.void,
  }),
});

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const budgets = yield* ThreadBudgets.ThreadBudgets;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const write = writeBudgetWith(yield* Orchestrator.OrchestratorV2);

  const budgetOf = (threadId: ThreadId) =>
    store.treeOf([threadId]).pipe(Effect.map((tree) => tree.get(threadId)?.budget ?? null));

  return {
    pack: Effect.fn("BudgetMoves.pack")(function* (threadId: ThreadId) {
      const tree = yield* store.treeOf([threadId]);
      const thread = tree.get(threadId);
      if (thread === undefined) return {};
      const manager = managersOf(tree, threadId)[0];
      const managedFrom =
        manager === undefined
          ? thread.remoteManager
          : { environmentId: hereId, threadId: manager.id };
      const { budget } = thread;
      if (budget === null) return managedFrom === null ? {} : { managedFrom };
      const counted = (yield* budgets.read(threadId)).budget?.usedUsd ?? 0;
      const usedUsd = Math.max(counted, yield* figures.usedUsd(budget));
      return {
        budget: { ...budget, offsetUsd: usedUsd, usedUsd, linked: [] },
        ...(managedFrom !== null && { managedFrom }),
      };
    }),
    leave: Effect.fn("BudgetMoves.leave")(
      function* (threadId: ThreadId) {
        yield* budgetOf(threadId).pipe(
          Effect.flatMap((budget) =>
            budget === null ? Effect.void : write(threadId, budget, null),
          ),
          Effect.retry({ times: 3 }),
        );
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread-budget.kept-after-move", { threadId, cause }),
          ),
        ),
    ),
  };
});

export const layer = Layer.effect(BudgetMoves, make);
