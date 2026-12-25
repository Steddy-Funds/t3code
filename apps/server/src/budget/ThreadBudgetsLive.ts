import {
  type ThreadBudget,
  type ThreadBudgetAgent,
  ThreadBudgetError,
  type ThreadBudgetRead,
  type ThreadBudgetReading,
  type ThreadBudgetSettings,
  type ThreadBudgetStop,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettings from "../serverSettings.ts";
import { breakdownOf } from "./budgetBreakdown.ts";
import { type BudgetChangeAt, firstBudget, withFigures, withStopMoved } from "./budgetChange.ts";
import * as BudgetCounting from "./BudgetCounting.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import {
  type BudgetAbove,
  type BudgetActor,
  dueOf,
  figuresAfter,
  goOnTargetOf,
  isRaise,
  isSameFigures,
  refusalOf,
  standingOf,
  stopsOf,
} from "./budgetPolicy.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { changedText } from "./budgetText.ts";
import {
  actorOf,
  type BudgetThread,
  type BudgetTree,
  childrenOf,
  isTopThread,
  managersOf,
  threadsUnder,
} from "./budgetTree.ts";
import { newBudgetId, writeBudgetWith } from "./budgetWrites.ts";
import {
  type ThreadBudgetBy,
  type ThreadBudgetFirst,
  type ThreadBudgetGoOn,
  ThreadBudgets,
  type ThreadBudgetSet,
} from "./ThreadBudgets.ts";
import { ThreadBudgetWorker } from "./ThreadBudgetWorker.ts";

const refuse = (reason: NonNullable<ThreadBudgetError["reason"]>, detail: string) =>
  new ThreadBudgetError({ reason, detail });

const nothingToSet = () => refuse("nothingToSet", "Give an amount in dollars, a due date or both.");

const NO_COUNT: BudgetCounting.BudgetCount = {
  usedUsd: 0,
  ownUsd: 0,
  threads: 1,
  isPartial: true,
  agents: [],
  unpricedModels: [],
  uncounted: [],
};

interface Place {
  readonly tree: BudgetTree;
  readonly thread: BudgetThread;
  readonly managers: ReadonlyArray<BudgetThread>;
  readonly isTop: boolean;
  readonly actor: BudgetActor;
}

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const counting = yield* BudgetCounting.BudgetCounting;
  const figures = yield* BudgetFigures.BudgetFigures;
  const messages = yield* BudgetMessages.BudgetMessages;
  const worker = yield* ThreadBudgetWorker;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const write = writeBudgetWith(yield* Orchestrator.OrchestratorV2);

  const settingsNow = serverSettings.getSettings.pipe(
    Effect.map(({ budgets }) => budgets),
    Effect.mapError(
      (cause) =>
        new ThreadBudgetError({
          reason: "failed",
          detail: "The settings could not be read.",
          cause,
        }),
    ),
  );

  const placeOf = Effect.fn("ThreadBudgets.placeOf")(function* (
    by: ThreadBudgetBy,
    threadId: ThreadId,
  ): Effect.fn.Return<Place, ThreadBudgetError> {
    const tree = yield* store.treeOf([threadId]);
    const thread = tree.get(threadId);
    if (thread === undefined || thread.isDeleted)
      return yield* refuse("threadNotFound", `There is no thread ${threadId} here.`);
    const managers = managersOf(tree, threadId);
    return {
      tree,
      thread,
      managers,
      isTop: isTopThread(tree, thread),
      actor: actorOf(by, thread, managers, hereId),
    };
  });

  const usedOf = Effect.fn("ThreadBudgets.usedOf")(function* (
    threads: ReadonlyArray<BudgetThread>,
  ) {
    const budgets = threads.flatMap(({ id, budget }) => (budget === null ? [] : [{ id, budget }]));
    const counts = yield* counting.readAll(
      budgets.map(({ id, budget }) => ({ threadId: id, since: budget.startedAt })),
    );
    const used = yield* Effect.forEach(budgets, ({ id, budget }) =>
      figures.usedUsd(budget).pipe(
        Effect.map((knownUsd) => {
          const counted = counts.get(id)?.usedUsd;
          return [
            id,
            counted === undefined ? knownUsd : Math.max(knownUsd, counted + budget.offsetUsd),
          ] as const;
        }),
      ),
    );
    return { used: new Map(used), counts };
  });

  const aboveOf = (
    tree: BudgetTree,
    threads: ReadonlyArray<BudgetThread>,
    remote: ReadonlyArray<BudgetThread>,
    used: ReadonlyMap<ThreadId, number>,
    settings: ThreadBudgetSettings,
  ): ReadonlyArray<BudgetAbove> => [
    ...threads.flatMap(({ budget, ...thread }) =>
      budget === null
        ? []
        : [
            {
              ...stopsOf(budget, isTopThread(tree, { budget, ...thread }), settings),
              title: thread.title,
              dueAt: dueOf(budget),
              usedUsd: used.get(thread.id) ?? null,
            },
          ],
    ),
    ...remote.flatMap(({ budgetsAbove }) =>
      budgetsAbove.map(({ stopUsd, dueAt }) => ({
        title: "The thread on another machine",
        stopUsd,
        stopAt: null,
        dueAt,
        usedUsd: null,
      })),
    ),
  ];

  const assertMayChange = Effect.fn("ThreadBudgets.assertMayChange")(function* (input: {
    readonly place: Place;
    readonly isMore: boolean;
    readonly usedUsd: number;
    readonly nextUsd: number | null;
    readonly nextDueAt: DateTime.Utc | null;
    readonly settings: ThreadBudgetSettings;
  }) {
    const { place, isMore, settings } = input;
    const { thread, managers, tree, actor, isTop } = place;
    const needsRoom = actor === "above" && isMore;
    const { used } = yield* usedOf(needsRoom ? managers : []);
    const userWroteSinceChange =
      actor === "self" &&
      isTop &&
      thread.budget !== null &&
      (yield* store.userWroteSince(thread.id, thread.budget.changedAt));
    const refusal = refusalOf({
      actor,
      isMore,
      place: { isTop, userWroteSinceChange },
      above: aboveOf(tree, managers, [thread, ...managers], used, settings),
      usedUsd: input.usedUsd,
      nextUsd: input.nextUsd,
      nextDueAt: input.nextDueAt,
    });
    if (refusal !== null) return yield* refuse(refusal.reason, refusal.detail);
  });

  const changeAt = Effect.fnUntraced(function* (place: Place, settings: ThreadBudgetSettings) {
    const { used } = yield* usedOf([place.thread]);
    return {
      now: yield* DateTime.now,
      usedUsd: used.get(place.thread.id) ?? 0,
      isTop: place.isTop,
      settings,
    } satisfies BudgetChangeAt;
  });

  const countedSinceNow = (threadId: ThreadId, now: DateTime.Utc) =>
    counting
      .readAll([{ threadId, since: now }])
      .pipe(Effect.map((counts) => counts.get(threadId)?.usedUsd ?? 0));

  const tellAgent = Effect.fnUntraced(function* (
    by: ThreadBudgetBy,
    { actor, thread }: Place,
    next: ThreadBudget | null,
    now: DateTime.Utc,
  ) {
    if (actor === "self" || !thread.isAtWork) return;
    const text = changedText(next, by.type === "user" ? "The user" : "The agent above you");
    yield* messages.intoRunningTurn(thread.id, {
      key: `changed:${next?.id ?? thread.budget?.id}:${now.epochMilliseconds}`,
      text,
      summary: text,
    });
  });

  const reading = (
    tree: BudgetTree,
    thread: BudgetThread,
    budget: ThreadBudget,
    usedUsd: number,
    count: BudgetCounting.BudgetCount | undefined,
    now: DateTime.Utc,
    settings: ThreadBudgetSettings,
  ): ThreadBudgetReading => {
    const isTop = isTopThread(tree, thread);
    const standing = standingOf(budget, { usedUsd, now, isTop, settings });
    return {
      threadId: thread.id,
      budgetId: budget.id,
      environmentId: hereId,
      title: thread.title,
      usedUsd,
      usedIsPartial: count?.isPartial ?? true,
      stopUsd: standing.stopUsd,
      stopAt: standing.stopAt,
      startedAt: budget.startedAt,
      usd: budget.usd,
      leftUsd: standing.stopUsd === null ? null : standing.stopUsd - usedUsd,
      dueAt: dueOf(budget),
      hard: budget.hard,
      isStopped: standing.isOutOfMoney || standing.isOutOfTime,
    };
  };

  const read = Effect.fn("ThreadBudgets.read")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<ThreadBudgetRead, ThreadBudgetError> {
    const settings = yield* settingsNow;
    const { tree, thread, managers } = yield* placeOf({ type: "user" }, threadId);
    const under = threadsUnder(childrenOf(tree), threadId).filter(({ isDeleted }) => !isDeleted);
    const budgeted = [thread, ...managers, ...under].filter(({ budget }) => budget !== null);
    const { used, counts } = yield* usedOf(budgeted);
    const now = yield* DateTime.now;
    const since = thread.budget?.startedAt ?? null;
    const count =
      since === null
        ? ((yield* counting.readAll([{ threadId, since }])).get(threadId) ?? NO_COUNT)
        : (counts.get(threadId) ?? NO_COUNT);
    const readingOf = (one: BudgetThread | undefined) =>
      one === undefined || one.budget === null
        ? null
        : reading(
            tree,
            one,
            one.budget,
            used.get(one.id) ?? one.budget.usedUsd,
            counts.get(one.id),
            now,
            settings,
          );
    const isOut = (one: BudgetThread) =>
      [one, ...managersOf(tree, one.id)].some((at) => readingOf(at)?.isStopped === true);
    const listed = new Set(count.agents.map((agent) => agent.threadId));
    const unlisted = under.filter(({ id, budget }) => budget !== null && !listed.has(id));
    const ownCosts = yield* counting.readAll(unlisted.map(({ id }) => ({ threadId: id, since })));
    const agentOf = (agent: BudgetCounting.CountedAgent): ThreadBudgetAgent => {
      const one = agent.environmentId === hereId ? tree.get(agent.threadId) : undefined;
      return {
        ...agent,
        usd: one?.budget?.usd ?? null,
        dueAt: one?.budget == null ? null : dueOf(one.budget),
        isStopped: one !== undefined && isOut(one),
        isSettled: one?.isSettled === true,
      };
    };
    const budget = readingOf(thread);
    return {
      threadId,
      budget,
      nearestAbove: readingOf(managers.find((manager) => manager.budget !== null)),
      ...breakdownOf(budget?.usedUsd ?? count.usedUsd, count, [
        ...count.agents.map(agentOf),
        ...unlisted.map(({ id, title }) =>
          agentOf({
            environmentId: hereId,
            threadId: id,
            title,
            usedUsd: ownCosts.get(id)?.ownUsd ?? 0,
          }),
        ),
      ]),
      apps: [],
      unpricedModels: count.unpricedModels,
      uncounted: count.uncounted,
    };
  });

  const changing = <A>(effect: Effect.Effect<A, ThreadBudgetError>) =>
    Effect.retry(effect, { times: 2, while: ({ reason }) => reason === "budgetChanged" });

  const change = Effect.fn("ThreadBudgets.change")(function* (
    by: ThreadBudgetBy,
    input: ThreadBudgetSet,
  ) {
    const place = yield* placeOf(by, input.threadId);
    const settings = yield* settingsNow;
    const current = place.thread.budget;
    const next = figuresAfter(current, input);
    if (current === null && next === null) {
      if (input.usd === null || input.dueAt === null) return;
      return yield* nothingToSet();
    }
    if (current !== null && next !== null && isSameFigures(current, next)) return;
    const at = yield* changeAt(place, settings);
    yield* assertMayChange({
      place,
      isMore: current !== null && isRaise(current, next, place.isTop, settings),
      usedUsd: at.usedUsd,
      nextUsd: next?.usd ?? null,
      nextDueAt: next?.dueAt ?? null,
      settings,
    });
    const isNewDate =
      next !== null &&
      next.dueAt !== null &&
      next.dueAt.epochMilliseconds !== current?.dueAt?.epochMilliseconds;
    const budget =
      next === null
        ? null
        : current === null
          ? firstBudget(
              newBudgetId(),
              next,
              at.now,
              yield* countedSinceNow(place.thread.id, at.now),
            )
          : withFigures(
              current,
              next,
              isNewDate ? yield* countedSinceNow(place.thread.id, at.now) : null,
              at,
            );
    yield* write(place.thread.id, current, budget);
    yield* tellAgent(by, place, budget, at.now);
  });

  const set = Effect.fn("ThreadBudgets.set")(function* (
    by: ThreadBudgetBy,
    input: ThreadBudgetSet,
  ) {
    if (input.usd === undefined && input.dueAt === undefined && input.hard === undefined)
      return yield* nothingToSet();
    yield* change(by, input).pipe(changing);
    yield* worker.refresh;
    return yield* read(input.threadId);
  });

  const first = Effect.fn("ThreadBudgets.first")(function* (
    by: ThreadBudgetBy,
    { parentThreadId, ...input }: ThreadBudgetFirst,
  ): Effect.fn.Return<ThreadBudget, ThreadBudgetError> {
    const next = figuresAfter(null, input);
    if (next === null) return yield* nothingToSet();
    const now = yield* DateTime.now;
    const budget = firstBudget(newBudgetId(), next, now, 0);
    if (
      by.type === "agent" &&
      by.environmentId !== undefined &&
      by.environmentId !== hereId &&
      by.threadId === parentThreadId
    )
      return budget;
    const { tree, thread, managers, actor } = yield* placeOf(by, parentThreadId);
    const above = [thread, ...managers];
    const refusal = refusalOf({
      actor: actor === "self" ? "above" : actor,
      isMore: false,
      place: { isTop: false, userWroteSinceChange: false },
      above: aboveOf(tree, above, above, new Map(), yield* settingsNow),
      usedUsd: 0,
      nextUsd: next.usd,
      nextDueAt: next.dueAt,
    });
    if (refusal !== null) return yield* refuse(refusal.reason, refusal.detail);
    return budget;
  });

  const moveStop = Effect.fn("ThreadBudgets.moveStop")(function* (
    by: ThreadBudgetBy,
    { threadId, budgetId, usd, at }: ThreadBudgetGoOn,
  ) {
    const place = yield* placeOf(by, threadId);
    const current = place.thread.budget;
    if (current === null) return yield* refuse("noBudget", "This thread has no budget.");
    if (budgetId !== undefined && budgetId !== current.id)
      return yield* refuse("budgetChanged", "This thread has another budget now. Read it again.");
    const settings = yield* settingsNow;
    const now = yield* changeAt(place, settings);
    const standing = standingOf(current, now);
    const asked: ThreadBudgetStop =
      usd === undefined && at === undefined
        ? goOnTargetOf(current, standing, now.now, settings)
        : { ...(usd !== undefined && { usd }), ...(at !== undefined && { at }) };
    const to: ThreadBudgetStop = {
      ...(asked.usd !== undefined &&
        standing.stopUsd !== null &&
        asked.usd > standing.stopUsd && { usd: asked.usd }),
      ...(asked.at !== undefined &&
        current.dueAt !== null &&
        DateTime.isGreaterThan(asked.at, dueOf(current) ?? asked.at) && { at: asked.at }),
    };
    if (to.usd === undefined && to.at === undefined) return;
    yield* assertMayChange({
      place,
      isMore: true,
      usedUsd: now.usedUsd,
      nextUsd: to.usd ?? null,
      nextDueAt: to.at ?? null,
      settings,
    });
    const next = withStopMoved(current, to, now);
    yield* write(threadId, current, next);
  });

  const goOn = Effect.fn("ThreadBudgets.goOn")(function* (
    by: ThreadBudgetBy,
    input: ThreadBudgetGoOn,
  ) {
    yield* moveStop(by, input);
    yield* worker.refresh;
    return yield* read(input.threadId);
  });

  return ThreadBudgets.of({ read, set, first, goOn, changes: figures.changes });
});

export const layer = Layer.effect(ThreadBudgets, make);
