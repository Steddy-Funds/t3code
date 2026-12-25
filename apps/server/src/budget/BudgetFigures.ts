import type {
  ThreadBudget,
  ThreadBudgetAmounts,
  ThreadBudgetId,
  ThreadBudgetsSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { type BudgetCount, LONGEST_WAIT } from "./BudgetCounting.ts";
import { costsOf, costsStoredIn, highestCosts, linkedWithCosts } from "./budgetMachines.ts";
import type { MachineCosts } from "./budgetMachines.ts";

export interface BudgetUse {
  readonly usedUsd: number;
  readonly linked: ThreadBudget["linked"];
  readonly isCountShort: boolean;
}

export class BudgetFigures extends Context.Service<
  BudgetFigures,
  {
    readonly usedUsd: (budget: Pick<ThreadBudget, "id" | "usedUsd">) => Effect.Effect<number>;
    readonly useOf: (
      budget: Pick<ThreadBudget, "id" | "usedUsd" | "offsetUsd" | "linked">,
      count: Pick<BudgetCount, "usedUsd" | "machines"> | undefined,
    ) => Effect.Effect<BudgetUse>;
    readonly amounts: (id: ThreadBudgetId) => Effect.Effect<ThreadBudgetAmounts | undefined>;
    readonly keep: (budgets: ReadonlyArray<ThreadBudgetAmounts>) => Effect.Effect<void>;
    readonly askToLook: Effect.Effect<void>;
    readonly wasAskedToLook: Effect.Effect<boolean>;
    readonly letGoOn: (threadId: ThreadId) => Effect.Effect<void>;
    readonly beforeTurn: (threadId: ThreadId) => Effect.Effect<void>;
    readonly turnsWaiting: Stream.Stream<Deferred.Deferred<void>>;
    readonly letTurnsStart: (
      waiting: ReadonlyArray<Deferred.Deferred<void>>,
    ) => Effect.Effect<void>;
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
  const goingOn = new Set<ThreadId>();
  let hasLookedSinceStart = false;
  const turnsWaiting = yield* Queue.unbounded<Deferred.Deferred<void>>();
  const machineCosts = yield* Ref.make<ReadonlyMap<ThreadBudgetId, MachineCosts>>(new Map());
  const usedUsd = Effect.fn("BudgetFigures.usedUsd")(function* (
    budget: Pick<ThreadBudget, "id" | "usedUsd">,
  ) {
    const known = yield* amounts(budget.id);
    return Math.max(budget.usedUsd, known?.usedUsd ?? 0);
  });
  return BudgetFigures.of({
    askToLook: Ref.set(asked, true),
    wasAskedToLook: Ref.getAndSet(asked, false),
    letGoOn: Effect.fn("BudgetFigures.letGoOn")((threadId) =>
      Effect.sync(() => goingOn.add(threadId)),
    ),
    beforeTurn: Effect.fn("BudgetFigures.beforeTurn")(function* (threadId) {
      const isGoingOn = goingOn.delete(threadId);
      if (hasLookedSinceStart && !isGoingOn) return;
      const looked = yield* Deferred.make<void>();
      yield* Queue.offer(turnsWaiting, looked);
      yield* Deferred.await(looked).pipe(Effect.timeoutOption(LONGEST_WAIT));
    }),
    turnsWaiting: Stream.fromQueue(turnsWaiting),
    letTurnsStart: Effect.fn("BudgetFigures.letTurnsStart")(function* (waiting) {
      hasLookedSinceStart = true;
      yield* Effect.forEach(waiting, (looked) => Deferred.succeed(looked, undefined), {
        discard: true,
      });
    }),
    amounts,
    usedUsd,
    useOf: Effect.fn("BudgetFigures.useOf")(function* (budget, count) {
      const { id, linked, offsetUsd } = budget;
      const answered = highestCosts(count?.machines ?? []);
      const stored = highestCosts(costsStoredIn(linked));
      const held = yield* Ref.modify(machineCosts, (all) => {
        const highest = highestCosts(
          costsOf(stored),
          costsOf(all.get(id) ?? new Map()),
          costsOf(answered),
        );
        return [highest, new Map(all).set(id, highest)];
      });
      const silent = costsOf(held).filter(
        ({ environmentId, costUsd }) => costUsd > (answered.get(environmentId) ?? 0),
      );
      const silentUsd = silent.reduce(
        (sum, { environmentId, costUsd }) => sum + costUsd - (answered.get(environmentId) ?? 0),
        0,
      );
      const countedUsd = count === undefined ? 0 : count.usedUsd + silentUsd + offsetUsd;
      const highestUsd = Math.max(yield* usedUsd(budget), countedUsd);
      return {
        usedUsd: highestUsd,
        linked: linkedWithCosts(linked, held),
        isCountShort:
          highestUsd > Math.max(countedUsd, budget.usedUsd) ||
          silent.some(({ environmentId, costUsd }) => costUsd > (stored.get(environmentId) ?? 0)),
      };
    }),
    keep: Effect.fn("BudgetFigures.keep")(function* (budgets) {
      const kept = new Set(budgets.map(({ budgetId }) => budgetId));
      yield* Ref.update(
        machineCosts,
        (all) => new Map([...all].filter(([budgetId]) => kept.has(budgetId))),
      );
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
