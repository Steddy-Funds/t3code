import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import { UserClock } from "../userClock/UserClock.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import { dueOf, FIRST_WARNING_PERCENT, standingOf } from "./budgetPolicy.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { dueNoticeOf, moneyOf, sayDue, turnLine } from "./budgetText.ts";
import { isTopThread, managersOf } from "./budgetTree.ts";

export const BudgetTurnLine = Context.Reference<(threadId: ThreadId) => Effect.Effect<string>>(
  "t3/budget/BudgetTurnLine",
  { defaultValue: () => () => Effect.succeed("") },
);

export const BudgetBeforeTurn = Context.Reference<(threadId: ThreadId) => Effect.Effect<void>>(
  "t3/budget/BudgetBeforeTurn",
  { defaultValue: () => () => Effect.void },
);

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const clock = yield* UserClock;

  return Effect.fn("BudgetTurnLine.of")(
    function* (threadId: ThreadId) {
      if ((yield* store.withBudget).length === 0) return "";
      const tree = yield* store.treeOf([threadId]);
      const thread = tree.get(threadId);
      if (thread === undefined) return "";
      const { budgets: settings } = yield* serverSettings.getSettings;
      const now = yield* DateTime.now;
      const nearest = yield* Effect.forEach([thread, ...managersOf(tree, threadId)], (holder) =>
        Effect.gen(function* () {
          const { budget } = holder;
          if (budget === null) return [];
          const usedUsd = yield* figures.usedUsd(budget);
          const isTop = isTopThread(tree, holder);
          const standing = standingOf(budget, { usedUsd, now, isTop, settings });
          return [{ holder, budget, standing }];
        }),
      ).pipe(Effect.map((all) => all.flat()));
      const timed = nearest.find(({ budget }) => budget.dueAt !== null);
      const paid = nearest.find(({ standing }) => standing.usdPercent >= FIRST_WARNING_PERCENT);
      const due = timed === undefined ? null : dueNoticeOf(dueOf(timed.budget), timed.standing);
      return turnLine(
        {
          due: yield* sayDue(clock, due),
          money: paid === undefined ? null : moneyOf(paid.budget, paid.standing),
          moneyAbove: paid === undefined || paid.holder.id === threadId ? null : paid.holder.title,
        },
        now,
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-budget.no-turn-line", { threadId, cause }).pipe(Effect.as("")),
        ),
      ),
  );
});

const layerBeforeTurn = Layer.effect(
  BudgetBeforeTurn,
  Effect.map(BudgetFigures.BudgetFigures, ({ beforeTurn }) => beforeTurn),
);

export const layer = Layer.merge(Layer.effect(BudgetTurnLine, make), layerBeforeTurn);
