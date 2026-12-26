import {
  type ThreadBudget,
  type ThreadBudgetAgent,
  ThreadBudgetError,
  type ThreadBudgetId,
  type ThreadBudgetRead,
  type ThreadBudgetReading,
  type ThreadBudgetSettings,
  type ThreadBudgetStop,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UserClock } from "../userClock/UserClock.ts";
import { breakdownOf } from "./budgetBreakdown.ts";
import { type BudgetChangeAt, firstBudget, withFigures, withStopMoved } from "./budgetChange.ts";
import * as BudgetCounting from "./BudgetCounting.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import * as BudgetPauses from "./BudgetPauses.ts";
import {
  type BudgetAbove,
  type BudgetActor,
  type BudgetRefusal,
  dueOf,
  figuresAfter,
  goOnToOf,
  isAhead,
  isRaise,
  isSameFigures,
  refusalOf,
  standingOf,
  stopsOf,
} from "./budgetPolicy.ts";
import * as BudgetStore from "./BudgetStore.ts";
import { changedText, dueAboveText } from "./budgetText.ts";
import {
  actorOf,
  type BudgetThread,
  type BudgetTree,
  childrenOf,
  dueAboveOf,
  isTopThread,
  isUnfinished,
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
  agents: [],
  unnamedAgents: 0,
  apps: [],
  machines: [],
  roots: [],
  isPartial: true,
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
  const pauses = yield* BudgetPauses.BudgetPauses;
  const worker = yield* ThreadBudgetWorker;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const clock = yield* UserClock;
  const scope = yield* Effect.scope;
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

  const refused = Effect.fnUntraced(function* (refusal: BudgetRefusal) {
    if (refusal.reason !== "dueAfterManager") return yield* refuse(refusal.reason, refusal.detail);
    const { reason, dueAbove } = refusal;
    const detail = dueAboveText(dueAbove.title, yield* clock.say(dueAbove.dueAt));
    return yield* new ThreadBudgetError({ reason, detail, dueAbove });
  });

  const placeOf = Effect.fn("ThreadBudgets.placeOf")(function* (
    by: ThreadBudgetBy,
    threadId: ThreadId,
  ): Effect.fn.Return<Place, ThreadBudgetError> {
    const tree = yield* store.treeOf([threadId]);
    const thread = tree.get(threadId);
    if (thread === undefined || thread.isDeleted)
      return yield* refuse("threadNotFound", `There is no thread ${threadId} here.`);
    const managers = managersOf(tree, threadId);
    const callerSessions =
      by.type === "agent" && by.linkSessionId !== undefined
        ? yield* store.linkSessionsBehind(by.linkSessionId)
        : new Set<string>();
    return {
      tree,
      thread,
      managers,
      isTop: isTopThread(tree, thread),
      actor: actorOf(by, thread, managers, hereId, callerSessions),
    };
  });

  const usedOf = Effect.fn("ThreadBudgets.usedOf")(function* (
    threads: ReadonlyArray<BudgetThread>,
    readCounts: typeof counting.readAll,
  ) {
    const budgets = threads.flatMap(({ id, budget }) => (budget === null ? [] : [{ id, budget }]));
    const counts = yield* readCounts(
      budgets.map(({ id, budget }) => ({ threadId: id, since: budget.startedAt })),
    );
    const uses = new Map(
      yield* Effect.forEach(budgets, ({ id, budget }) =>
        figures.useOf(budget, counts.get(id)).pipe(Effect.map((use) => [id, use] as const)),
      ),
    );
    return { used: new Map([...uses].map(([id, { usedUsd }]) => [id, usedUsd])), uses, counts };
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
      budgetsAbove.map(({ title, stopUsd, dueAt }) => ({
        title: title ?? "The thread on another machine",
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
    const { used } = yield* usedOf(needsRoom ? managers : [], counting.readSoon);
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
    if (refusal !== null) return yield* refused(refusal);
  });

  const changeAt = Effect.fnUntraced(function* (place: Place, settings: ThreadBudgetSettings) {
    const { uses } = yield* usedOf([place.thread], counting.readSoon);
    const use = uses.get(place.thread.id);
    return {
      now: yield* DateTime.now,
      usedUsd: use?.usedUsd ?? 0,
      linked: use?.linked ?? [],
      isTop: place.isTop,
      settings,
    } satisfies BudgetChangeAt & Pick<ThreadBudget, "linked">;
  });

  const countedSinceNow = (threadId: ThreadId, now: DateTime.Utc) =>
    counting
      .readSoon([{ threadId, since: now }])
      .pipe(Effect.map((counts) => counts.get(threadId) ?? NO_COUNT));

  const tellAgent = Effect.fnUntraced(function* (
    by: ThreadBudgetBy,
    { actor, thread }: Place,
    next: ThreadBudget | null,
    now: DateTime.Utc,
  ) {
    if (actor === "self" || !thread.isAtWork) return;
    const dueAt = next && dueOf(next);
    const dueTime = dueAt && (yield* clock.say(dueAt));
    const text = changedText(
      next && { ...next, dueTime },
      by.type === "user" ? "The user" : "The agent above you",
    );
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

  const readWith = Effect.fn("ThreadBudgets.readWith")(function* (
    threadId: ThreadId,
    readCounts: typeof counting.readAll,
  ): Effect.fn.Return<ThreadBudgetRead, ThreadBudgetError> {
    const settings = yield* settingsNow;
    const { tree, thread, managers } = yield* placeOf({ type: "user" }, threadId);
    const under = threadsUnder(childrenOf(tree), threadId).filter(({ isDeleted }) => !isDeleted);
    const budgeted = [thread, ...managers, ...under].filter(({ budget }) => budget !== null);
    const { used, counts } = yield* usedOf(budgeted, readCounts);
    const now = yield* DateTime.now;
    const since = thread.budget?.startedAt ?? null;
    const count =
      since === null
        ? ((yield* readCounts([{ threadId, since }])).get(threadId) ?? NO_COUNT)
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
    const agentOf = (agent: BudgetCounting.CountedAgent): ThreadBudgetAgent => {
      const one = agent.environmentId === hereId ? tree.get(agent.threadId) : undefined;
      return {
        ...agent,
        usd: one?.budget?.usd ?? null,
        dueAt: one?.budget == null ? null : dueOf(one.budget),
        isStopped: one !== undefined && isOut(one),
        isSettled:
          one === undefined
            ? agent.isSettled
            : one.isSettled || (agent.isSettled && !isUnfinished(one)),
      };
    };
    const budget = readingOf(thread);
    return {
      threadId,
      budget,
      nearestAbove: readingOf(managers.find((manager) => manager.budget !== null)),
      ...breakdownOf(budget?.usedUsd ?? count.usedUsd, count, count.agents.map(agentOf)),
      unpricedModels: count.unpricedModels,
      uncounted: count.uncounted,
    };
  });

  const isOutAt = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { thread, isTop } = yield* placeOf({ type: "user" }, threadId);
    const { budget } = thread;
    if (budget === null) return false;
    const { isOutOfMoney, isOutOfTime } = standingOf(budget, {
      now: yield* DateTime.now,
      usedUsd: yield* figures.usedUsd(budget),
      isTop,
      settings: yield* settingsNow,
    });
    return isOutOfMoney || isOutOfTime;
  });

  const endStop = Effect.fn("ThreadBudgets.endStop")(function* (
    threadId: ThreadId,
    changedId: ThreadBudgetId,
  ) {
    if (yield* isOutAt(threadId)) return;
    const held = (yield* pauses.stopped).filter(({ budgetId }) => budgetId === changedId);
    yield* Effect.forEach(held, pauses.goOn, { discard: true });
  });

  const afterChange = Effect.fn("ThreadBudgets.afterChange")(function* (
    threadId: ThreadId,
    changedId: ThreadBudgetId | null,
  ) {
    const looking = yield* worker.refresh.pipe(Effect.forkIn(scope));
    const looked = yield* Fiber.join(looking).pipe(
      Effect.timeoutOption(BudgetCounting.LONGEST_WAIT),
    );
    if (Option.isNone(looked) && changedId !== null) yield* endStop(threadId, changedId);
    return yield* readWith(threadId, counting.readSoon);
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
      if (input.usd === null || input.dueAt === null) return null;
      return yield* nothingToSet();
    }
    if (current !== null && next !== null && isSameFigures(current, next)) return current.id;
    const at = yield* changeAt(place, settings);
    yield* assertMayChange({
      place,
      isMore: current !== null && isRaise(current, next, place.isTop, settings),
      usedUsd: at.usedUsd,
      nextUsd: next?.usd ?? null,
      nextDueAt: next?.dueAt ?? null,
      settings,
    });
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
          : withFigures({ ...current, linked: at.linked }, next, at);
    yield* write(place.thread.id, current, budget);
    yield* tellAgent(by, place, budget, at.now);
    return (current ?? budget)?.id ?? null;
  });

  const set = Effect.fn("ThreadBudgets.set")(function* (
    by: ThreadBudgetBy,
    input: ThreadBudgetSet,
  ) {
    if (input.usd === undefined && input.dueAt === undefined && input.hard === undefined)
      return yield* nothingToSet();
    return yield* afterChange(input.threadId, yield* change(by, input).pipe(changing));
  });

  const first = Effect.fn("ThreadBudgets.first")(function* (
    by: ThreadBudgetBy,
    { parentThreadId, ...input }: ThreadBudgetFirst,
  ): Effect.fn.Return<ThreadBudget, ThreadBudgetError> {
    const next = figuresAfter(null, input);
    if (next === null) return yield* nothingToSet();
    const now = yield* DateTime.now;
    const budget = firstBudget(newBudgetId(), next, now, NO_COUNT);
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
    if (refusal !== null) return yield* refused(refusal);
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
    const dueAbove = dueAboveOf(place.tree, place.thread);
    const asked: ThreadBudgetStop =
      usd === undefined && at === undefined
        ? (goOnToOf(current, standing, now.now, settings, dueAbove) ?? {})
        : { ...(usd !== undefined && { usd }), ...(at !== undefined && { at }) };
    const to: ThreadBudgetStop = {
      ...(asked.usd !== undefined &&
        standing.stopUsd !== null &&
        asked.usd > standing.stopUsd && { usd: asked.usd }),
      ...(asked.at !== undefined &&
        current.dueAt !== null &&
        DateTime.isGreaterThan(asked.at, dueOf(current) ?? asked.at) && { at: asked.at }),
    };
    if (to.usd === undefined && to.at === undefined) return current.id;
    yield* assertMayChange({
      place,
      isMore: true,
      usedUsd: now.usedUsd,
      nextUsd: to.usd ?? null,
      nextDueAt: place.actor === "user" && !isAhead(dueAbove, now.now) ? null : (to.at ?? null),
      settings,
    });
    const next = withStopMoved({ ...current, linked: now.linked }, to, now);
    yield* write(threadId, current, next);
    return current.id;
  });

  const goOn = Effect.fn("ThreadBudgets.goOn")(function* (
    by: ThreadBudgetBy,
    input: ThreadBudgetGoOn,
  ) {
    return yield* afterChange(input.threadId, yield* moveStop(by, input).pipe(changing));
  });

  return ThreadBudgets.of({
    read: Effect.fn("ThreadBudgets.read")((threadId) => readWith(threadId, counting.readAll)),
    set,
    first,
    goOn,
    changes: figures.changes,
  });
});

export const layer = Layer.effect(ThreadBudgets, make);
