import type { ThreadBudgetError, ThreadBudgetId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface BudgetStoppedThread {
  readonly threadId: ThreadId;
  readonly budgetId: ThreadBudgetId;
}

export class BudgetPauses extends Context.Service<
  BudgetPauses,
  {
    readonly stopped: Effect.Effect<ReadonlyArray<BudgetStoppedThread>, ThreadBudgetError>;
    readonly stop: (at: BudgetStoppedThread) => Effect.Effect<void, ThreadBudgetError>;
    readonly goOn: (at: BudgetStoppedThread) => Effect.Effect<void, ThreadBudgetError>;
  }
>()("t3/budget/BudgetPauses") {}

export const layerNone = Layer.succeed(BudgetPauses, {
  stopped: Effect.succeed([]),
  stop: Effect.fn("BudgetPauses.stop")(() => Effect.void),
  goOn: Effect.fn("BudgetPauses.goOn")(() => Effect.void),
});
