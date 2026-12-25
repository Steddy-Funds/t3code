import type {
  ThreadBudget,
  ThreadBudgetAmounts,
  ThreadBudgetId,
  ThreadBudgetsSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export class BudgetFigures extends Context.Service<
  BudgetFigures,
  {
    readonly usedUsd: (budget: Pick<ThreadBudget, "id" | "usedUsd">) => Effect.Effect<number>;
    readonly amounts: (id: ThreadBudgetId) => Effect.Effect<ThreadBudgetAmounts | undefined>;
    readonly keep: (budgets: ReadonlyArray<ThreadBudgetAmounts>) => Effect.Effect<void>;
    readonly askToLook: Effect.Effect<void>;
    readonly wasAskedToLook: Effect.Effect<boolean>;
    readonly changes: Stream.Stream<ThreadBudgetsSnapshot>;
  }
>()("t3/budget/BudgetFigures") {}

const isSame = (a: ThreadBudgetAmounts, b: ThreadBudgetAmounts | undefined) =>
  b !== undefined &&
  a.threadId === b.threadId &&
  a.usedUsd === b.usedUsd &&
  a.usedIsPartial === b.usedIsPartial &&
  a.stopUsd === b.stopUsd &&
  a.stopAt?.epochMilliseconds === b.stopAt?.epochMilliseconds;

export const make = Effect.gen(function* () {
  const snapshot = yield* SubscriptionRef.make<ThreadBudgetsSnapshot>({
    readAt: yield* DateTime.now,
    budgets: [],
  });
  const amounts = Effect.fn("BudgetFigures.amounts")(function* (id: ThreadBudgetId) {
    const { budgets } = yield* SubscriptionRef.get(snapshot);
    return budgets.find(({ budgetId }) => budgetId === id);
  });
  const asked = yield* Ref.make(false);
  return BudgetFigures.of({
    askToLook: Ref.set(asked, true),
    wasAskedToLook: Ref.getAndSet(asked, false),
    amounts,
    usedUsd: Effect.fn("BudgetFigures.usedUsd")(function* ({ id, usedUsd }) {
      const known = yield* amounts(id);
      return Math.max(usedUsd, known?.usedUsd ?? 0);
    }),
    keep: Effect.fn("BudgetFigures.keep")(function* (budgets) {
      const before = new Map(
        (yield* SubscriptionRef.get(snapshot)).budgets.map((one) => [one.budgetId, one]),
      );
      if (
        before.size === budgets.length &&
        budgets.every((one) => isSame(one, before.get(one.budgetId)))
      )
        return;
      yield* SubscriptionRef.set(snapshot, { readAt: yield* DateTime.now, budgets });
    }),
    changes: SubscriptionRef.changes(snapshot),
  });
});

export const layer = Layer.effect(BudgetFigures, make);
