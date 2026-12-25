import type { ThreadBudget, ThreadBudgetId, ThreadId } from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type QuickActionSource,
  QuickActionSourcesBeforeStored,
} from "../orchestration-v2/QuickActions.ts";
import * as ThreadPause from "../orchestration-v2/ThreadPause.ts";
import * as ServerSettings from "../serverSettings.ts";
import { withStopMoved } from "./budgetChange.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import { type GoOnOffer, goOnOfferOf, isStoppedByOwnBudget } from "./budgetGoOn.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { dueAboveOf, isTopThread } from "./budgetTree.ts";

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const offered = new Map<ThreadBudgetId, GoOnOffer & Pick<ThreadBudget, "changedAt">>();

  const offeredFor = ({ id, changedAt }: ThreadBudget) => {
    const offer = offered.get(id);
    return offer !== undefined && DateTime.Equivalence(offer.changedAt, changedAt)
      ? offer
      : undefined;
  };

  const placeOf = Effect.fnUntraced(function* (threadId: ThreadId, budget: ThreadBudget) {
    const tree = yield* store.treeOf([threadId]);
    const thread = tree.get(threadId);
    const { budgets: settings } = yield* serverSettings.getSettings;
    return {
      dueAbove: thread === undefined ? null : dueAboveOf(tree, thread),
      at: {
        now: yield* DateTime.now,
        usedUsd: yield* figures.usedUsd(budget),
        isTop: thread !== undefined && isTopThread(tree, thread),
        settings,
      },
    };
  });

  const orElse = <A>(threadId: ThreadId, instead: A) =>
    Effect.catchCause((cause: unknown) =>
      Effect.logWarning("thread-budget.no-quick-action", { threadId, cause }).pipe(
        Effect.as(instead),
      ),
    );

  const source: QuickActionSource = {
    actionsFor: Effect.fn("BudgetQuickAction.actionsFor")(
      function* (thread, runs) {
        const run = latestExecutedRun(runs);
        const { budget } = thread;
        if (run === null || budget == null || !isStoppedByOwnBudget(thread, budget)) return null;
        const { at, dueAbove } = yield* placeOf(thread.id, budget);
        const offer = goOnOfferOf(budget, at, dueAbove, offeredFor(budget)?.to);
        if (offer === null) {
          offered.delete(budget.id);
          return null;
        }
        offered.set(budget.id, { ...offer, changedAt: budget.changedAt });
        return { runId: run.id, actions: [offer.action] };
      },
      (effect, thread) => effect.pipe(orElse(thread.id, null)),
    ),
    onClick: Effect.fn("BudgetQuickAction.onClick")(
      function* (thread, actionId) {
        const { budget, pause } = thread;
        if (budget == null || pause == null) return thread;
        const offer = offeredFor(budget);
        if (offer?.action.id !== actionId) return thread;
        const { at } = yield* placeOf(thread.id, budget);
        offered.delete(budget.id);
        yield* figures.askToLook;
        return {
          ...thread,
          budget: withStopMoved(budget, offer.to, at),
          pause: ThreadPause.dropCause(pause, budget.id),
        };
      },
      (effect, thread) => effect.pipe(orElse(thread.id, thread)),
    ),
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
