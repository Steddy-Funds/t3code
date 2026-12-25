import type {
  OrchestrationV2AppThread,
  ThreadBudget,
  ThreadBudgetId,
  ThreadBudgetStop,
} from "@t3tools/contracts";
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
import { dueAboveOf, isTopThread } from "./budgetTree.ts";

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const offered = new Map<
    ThreadBudgetId,
    { readonly changedAt: ThreadBudget["changedAt"]; readonly to: ThreadBudgetStop }
  >();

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
      const earlier = offered.get(budget.id);
      const offer = goOnOfferOf(
        budget,
        at,
        place === undefined ? null : dueAboveOf(tree, place),
        earlier !== undefined && DateTime.Equivalence(earlier.changedAt, budget.changedAt)
          ? earlier.to
          : undefined,
      );
      if (offer === null) {
        offered.delete(budget.id);
        return null;
      }
      offered.set(budget.id, { changedAt: budget.changedAt, to: offer.to });
      return { ...offer, budget, at };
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
