import { ThreadBudgetError, type ThreadBudgetId, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadPauseService from "../orchestration-v2/ThreadPauseService.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import * as BudgetStore from "./BudgetStore.ts";

export interface BudgetStoppedThread {
  readonly threadId: ThreadId;
  readonly budgetId: ThreadBudgetId;
}

export interface BudgetPausedThread extends BudgetStoppedThread {
  readonly isHeldByLoad: boolean;
}

export class BudgetPauses extends Context.Service<
  BudgetPauses,
  {
    readonly stopped: Effect.Effect<ReadonlyArray<BudgetPausedThread>, ThreadBudgetError>;
    readonly stop: (
      at: BudgetStoppedThread & { readonly isAtDueDate: boolean },
    ) => Effect.Effect<void, ThreadBudgetError>;
    readonly goOn: (at: BudgetStoppedThread) => Effect.Effect<void, ThreadBudgetError>;
  }
>()("t3/budget/BudgetPauses") {}

const notDone = (detail: string) => (cause: unknown) =>
  new ThreadBudgetError({ reason: "failed", detail, cause });

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const pauses = yield* ThreadPauseService.ThreadPauseService;
  return BudgetPauses.of({
    stopped: store.stopped,
    stop: Effect.fn("BudgetPauses.stop")(function* ({ threadId, budgetId, isAtDueDate }) {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* pauses
        .add(threadId, {
          type: "budget",
          id: budgetId,
          at,
          ...(isAtDueDate && { stoppedAtDueDate: true }),
        })
        .pipe(Effect.mapError(notDone("The thread could not be stopped.")));
    }),
    goOn: Effect.fn("BudgetPauses.goOn")(function* ({ threadId, budgetId }) {
      yield* figures.letGoOn(threadId);
      yield* pauses
        .drop(threadId, budgetId)
        .pipe(Effect.mapError(notDone("The thread could not go on.")));
    }),
  });
});

export const layer = Layer.effect(BudgetPauses, make);
