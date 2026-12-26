import {
  budgetPauseCauseOf,
  type BudgetStopReason,
  ThreadBudgetError,
  type ThreadBudgetId,
  type ThreadId,
} from "@t3tools/contracts";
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
  readonly reason: BudgetStopReason;
}

export class BudgetPauses extends Context.Service<
  BudgetPauses,
  {
    readonly stopped: Effect.Effect<ReadonlyArray<BudgetPausedThread>, ThreadBudgetError>;
    readonly stop: (
      at: BudgetStoppedThread,
      reason: BudgetStopReason,
    ) => Effect.Effect<void, ThreadBudgetError>;
    readonly restate: (
      at: BudgetStoppedThread,
      reason: BudgetStopReason,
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
    stop: Effect.fn("BudgetPauses.stop")(function* ({ threadId, budgetId }, reason) {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* pauses
        .add(threadId, budgetPauseCauseOf({ id: budgetId, at }, reason))
        .pipe(Effect.mapError(notDone("The thread could not be stopped.")));
    }),
    restate: Effect.fn("BudgetPauses.restate")(function* ({ threadId, budgetId }, reason) {
      yield* pauses
        .restate(threadId, budgetId, reason)
        .pipe(Effect.mapError(notDone("Why the thread is stopped could not be updated.")));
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
