import type {
  ComposerAction,
  OrchestrationV2AppThread,
  ThreadBudget,
  ThreadId,
} from "@t3tools/contracts";
import { budgetGoOnActions, isStoppedByOwnBudget } from "@t3tools/shared/threadBudgetGoOn";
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
import { mailStopAfterClick } from "./budgetMailAction.ts";
import { isAhead } from "./budgetPolicy.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { isTopThread } from "./budgetTree.ts";

const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const figures = yield* BudgetFigures.BudgetFigures;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const isPassed = Effect.fnUntraced(function* (budget: ThreadBudget) {
    const { usd, at } = budget.goOnTo ?? {};
    return (
      (at !== undefined && !isAhead(at, yield* DateTime.now)) ||
      (usd !== undefined && (yield* figures.usedUsd(budget)) >= usd)
    );
  });

  const orElse = <A>(threadId: ThreadId, instead: A) =>
    Effect.catchCause((cause: unknown) =>
      Effect.logWarning("thread-budget.no-quick-action", { threadId, cause }).pipe(
        Effect.as(instead),
      ),
    );

  const resume = Effect.fn("BudgetQuickAction.resume")(function* (
    thread: OrchestrationV2AppThread,
    mailAction?: ComposerAction,
  ) {
    const { id: threadId, budget, pause } = thread;
    if (budget?.goOnTo === undefined || pause == null) return null;
    if (mailAction && !isStoppedByOwnBudget(thread, budget)) return null;
    const tree = yield* store.treeOf([threadId]);
    const place = tree.get(threadId);
    const { budgets: settings } = yield* serverSettings.getSettings;
    const at = {
      now: yield* DateTime.now,
      usedUsd: yield* figures.usedUsd(budget),
      isTop: place !== undefined && isTopThread(tree, place),
      settings,
    };
    if (mailAction && (!at.isTop || place?.isArchived || place?.isSettled || place?.isDeleted))
      return null;
    const stop = mailAction ? mailStopAfterClick(budget, mailAction, at) : budget.goOnTo;
    if (!stop) return null;
    const moved = withStopMoved(budget, stop, at);
    yield* figures.letGoOn(threadId);
    yield* figures.askToLook;
    return { ...thread, budget: moved, pause: ThreadPause.dropCause(pause, budget.id) };
  });

  const source: QuickActionSource = {
    actionsFor: Effect.fn("BudgetQuickAction.actionsFor")(
      function* (thread, runs) {
        const offer = budgetGoOnActions(thread, runs);
        if (offer === null || thread.budget == null) return null;
        if (!(yield* isPassed(thread.budget))) return offer;
        yield* figures.askToLook;
        return null;
      },
      (effect, thread) => effect.pipe(orElse(thread.id, null)),
    ),
    onMailClick: (thread, action) => resume(thread, action).pipe(orElse(thread.id, null)),
    onClick: (thread) =>
      resume(thread).pipe(
        Effect.map((moved) => moved ?? thread),
        orElse(thread.id, thread),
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
