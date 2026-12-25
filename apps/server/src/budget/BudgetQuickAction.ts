import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type QuickActionSource,
  QuickActionSourcesBeforeStored,
} from "../orchestration-v2/QuickActions.ts";
import * as ServerSettings from "../serverSettings.ts";
import { withStopMoved } from "./budgetChange.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import { goOnOfferOf, isStoppedByOwnBudget } from "./budgetGoOn.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { isTopThread } from "./budgetTree.ts";

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const offerOf = Effect.fn("BudgetQuickAction.offerOf")(
    function* (thread: OrchestrationV2AppThread) {
      const budget = thread.budget ?? null;
      if (budget === null || !isStoppedByOwnBudget(thread, budget)) return null;
      const tree = yield* store.treeOf([thread.id]);
      const place = tree.get(thread.id);
      const { budgets: settings } = yield* serverSettings.getSettings;
      const at = {
        now: yield* DateTime.now,
        usedUsd: yield* figures.usedUsd(budget),
        isTop: place !== undefined && isTopThread(tree, place),
        settings,
      };
      const offer = goOnOfferOf(budget, at, DateTime.zoneMakeLocal());
      return offer === null ? null : { ...offer, budget, at };
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-budget.no-quick-action", { threadId: thread.id, cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  const source: QuickActionSource = {
    actionsFor: Effect.fn("BudgetQuickAction.actionsFor")(function* (thread, runs) {
      const run = latestExecutedRun(runs);
      if (run === null) return null;
      const offer = yield* offerOf(thread);
      return offer === null ? null : { runId: run.id, actions: [offer.action] };
    }),
    onClick: Effect.fn("BudgetQuickAction.onClick")(function* (thread, actionId) {
      const offer = yield* offerOf(thread);
      if (offer === null || offer.action.id !== actionId) return thread;
      yield* figures.askToLook;
      return { ...thread, budget: withStopMoved(offer.budget, offer.to, offer.at) };
    }),
  };
  return source;
});

export const layer = Layer.effect(
  QuickActionSourcesBeforeStored,
  Effect.gen(function* () {
    const others = yield* QuickActionSourcesBeforeStored;
    return [yield* make, ...others];
  }),
);
