import {
  type ThreadBudget,
  type ThreadBudgetAlerts,
  type ThreadBudgetAmounts,
  type ThreadBudgetId,
  type ThreadBudgetNotice,
  type ThreadBudgetSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BudgetAppKeys from "./BudgetAppKeys.ts";
import { withFigures } from "./budgetChange.ts";
import * as BudgetCounting from "./BudgetCounting.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import { isHeldOut, withoutLoops } from "./budgetLines.ts";
import * as BudgetLinesHere from "./BudgetLinesHere.ts";
import * as BudgetLinks from "./BudgetLinks.ts";
import type { LinkedCount } from "./budgetMachines.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import * as BudgetPauses from "./BudgetPauses.ts";
import {
  type BudgetStanding,
  dueOf,
  figuresDueBy,
  goOnToOf,
  isSameStop,
  managerWakeOf,
  standingOf,
  stepsReached,
  userEventsOf,
  warningOf,
} from "./budgetPolicy.ts";
import { leftUsdOf, oversOf } from "./budgetSets.ts";
import {
  type BudgetStop,
  lineStopsOf,
  lineThreadsOf,
  pairKey,
  stopsOf,
  stoppedThreadsByLink,
} from "./budgetStops.ts";
import * as BudgetStore from "./BudgetStore.ts";
import {
  changedText,
  dueNoticeOf,
  lateAgentText,
  moneyOf,
  warningSummary,
  warningText,
} from "./budgetText.ts";
import {
  areAtRest,
  type BudgetThread,
  type BudgetTree,
  childrenOf,
  COUNT_AT_REST_EVERY_MS,
  countedAtRest,
  dueAboveOf,
  isTopThread,
  managersOf,
  threadsUnder,
} from "./budgetTree.ts";
import { type WriteBudget, writeBudgetWith } from "./budgetWrites.ts";

const READ_EVERY_MS = 30_000;
const KEEP_SHARE = 0.05;
const KEEP_USD_WITHOUT_AMOUNT = 5;

export class ThreadBudgetWorker extends Context.Service<
  ThreadBudgetWorker,
  { readonly refresh: Effect.Effect<void> }
>()("t3/budget/ThreadBudgetWorker") {}

const tellUserWith =
  (write: WriteBudget) =>
  (input: {
    readonly threadId: ThreadId;
    readonly budget: ThreadBudget;
    readonly kinds: ReadonlyArray<keyof ThreadBudgetAlerts>;
    readonly key: string;
    readonly at: DateTime.Utc;
  }) => {
    const { threadId, budget, kinds, key, at } = input;
    const marks = Object.fromEntries(kinds.map((kind) => [kind, { key, at }]));
    const told = { ...budget, alerts: { ...budget.alerts, ...marks } };
    return write(threadId, budget, told).pipe(Effect.as(told));
  };

interface Budgeted {
  readonly thread: BudgetThread;
  readonly budget: ThreadBudget;
  readonly isTop: boolean;
  readonly isPartial: boolean;
  readonly isCountShort: boolean;
  readonly there: LinkedCount | null;
  readonly standing: BudgetStanding;
  readonly under: ReadonlyArray<BudgetThread>;
  readonly isAtWork: boolean;
}

const isOut = ({ standing }: Budgeted) => standing.isOutOfMoney || standing.isOutOfTime;

const noticeParts = (
  { budget, standing }: Budgeted,
  shows: { readonly isMoney: boolean; readonly isDue: boolean },
) => ({
  money: shows.isMoney ? moneyOf(budget, standing) : null,
  due: shows.isDue ? dueNoticeOf(dueOf(budget), standing) : null,
});

const stopParts = (one: Budgeted) =>
  noticeParts(one, { isMoney: one.standing.isOutOfMoney, isDue: one.standing.isOutOfTime });

export const make = Effect.gen(function* () {
  const store = yield* BudgetStore.BudgetStore;
  const counting = yield* BudgetCounting.BudgetCounting;
  const figures = yield* BudgetFigures.BudgetFigures;
  const messages = yield* BudgetMessages.BudgetMessages;
  const pauses = yield* BudgetPauses.BudgetPauses;
  const here = yield* BudgetLinesHere.BudgetLinesHere;
  const links = yield* BudgetLinks.BudgetLinks;
  const keys = yield* BudgetAppKeys.BudgetAppKeys;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const write = writeBudgetWith(yield* Orchestrator.OrchestratorV2);
  const tellUser = tellUserWith(write);
  const oneAtATime = yield* Semaphore.make(1);
  let lastReadMs: number | null = null;
  const countedAt = new Map<ThreadId, number>();

  const quietly = (threadId: ThreadId) =>
    Effect.catchCause((cause: unknown) =>
      Effect.logWarning("thread-budget.not-handled", { threadId, cause }),
    );

  const pullForward = Effect.fn("ThreadBudgetWorker.pullForward")(function* (
    tree: BudgetTree,
    thread: BudgetThread,
    settings: ThreadBudgetSettings,
    now: DateTime.Utc,
  ) {
    const { id, budget, isAtWork } = thread;
    if (budget === null) return budget;
    const next = figuresDueBy(budget, dueAboveOf(tree, thread), now);
    if (next === null) return budget;
    const usedUsd = yield* figures.usedUsd(budget);
    const pulled = withFigures(budget, next, { now, usedUsd, isTop: false, settings });
    yield* write(id, budget, pulled);
    if (isAtWork) {
      const text = changedText(pulled, "T3 Code");
      yield* messages.intoRunningTurn(id, {
        key: `pulled:${budget.id}:${dueOf(pulled)?.epochMilliseconds}`,
        text: `${text} The thread above it is due then.`,
        summary: text,
      });
    }
    return pulled;
  });

  const readBudgets = Effect.fn("ThreadBudgetWorker.readBudgets")(function* (
    tree: BudgetTree,
    budgetIds: ReadonlyArray<ThreadId>,
    settings: ThreadBudgetSettings,
    now: DateTime.Utc,
  ) {
    const threads = budgetIds.flatMap((id) => {
      const thread = tree.get(id);
      return thread !== undefined && thread.budget !== null && !thread.isDeleted ? [thread] : [];
    });
    const children = childrenOf(tree);
    const isDueForCount = (thread: BudgetThread) => {
      const isAtRest = areAtRest([thread], threadsUnder(children, thread.id));
      const countedAtMs = countedAt.get(thread.id) ?? -Infinity;
      return !isAtRest || now.epochMilliseconds - countedAtMs >= COUNT_AT_REST_EVERY_MS;
    };
    const toCount = new Set(threads.filter(isDueForCount).map(({ id }) => id));
    const counts = yield* counting
      .readAll(
        threads.flatMap(({ id, budget }) =>
          budget === null || !toCount.has(id) ? [] : [{ threadId: id, since: budget.startedAt }],
        ),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("thread-budget.not-counted", { error }).pipe(
            Effect.as(new Map<ThreadId, BudgetCounting.BudgetCount>()),
          ),
        ),
      );
    for (const id of countedAt.keys()) if (!tree.has(id)) countedAt.delete(id);
    for (const [id, count] of counts) countedAt.set(id, countedAtRest(count, now));
    return yield* Effect.forEach(threads, (thread) =>
      Effect.gen(function* () {
        const budget = yield* pullForward(tree, thread, settings, now).pipe(
          Effect.catch((error) =>
            Effect.logWarning("thread-budget.date-kept", { threadId: thread.id, error }).pipe(
              Effect.as(thread.budget),
            ),
          ),
        );
        if (budget === null) return [];
        const count = counts.get(thread.id);
        const { usedUsd, linked, isCountShort } = yield* figures.useOf(budget, count);
        const isTop = isTopThread(tree, thread);
        const under = threadsUnder(children, thread.id).filter(({ isDeleted }) => !isDeleted);
        return [
          {
            thread,
            budget: { ...budget, linked },
            isTop,
            isPartial:
              count?.isPartial ??
              (toCount.has(thread.id) ||
                (yield* figures.amounts(budget.id))?.usedIsPartial !== false),
            isCountShort,
            there: count ?? null,
            standing: standingOf(budget, { usedUsd, now, isTop, settings }),
            under,
            isAtWork: thread.isAtWork || under.some((child) => child.isAtWork),
          } satisfies Budgeted,
        ];
      }),
    ).pipe(Effect.map((all) => all.flat()));
  });

  const recordStop = Effect.fn("ThreadBudgetWorker.recordStop")(function* (
    tree: BudgetTree,
    one: Budgeted,
    isStopped: ReadonlySet<string>,
    settings: ThreadBudgetSettings,
    now: DateTime.Utc,
  ) {
    const { thread, budget, standing } = one;
    const { goOnTo: offered, ...unoffered } = budget;
    const goOnTo = goOnToOf(budget, standing, now, settings, dueAboveOf(tree, thread));
    const isNewOffer = !isSameStop(offered, goOnTo);
    if (!isOut(one)) {
      if (!isNewOffer) return one;
      yield* write(thread.id, budget, unoffered);
      return { ...one, budget: unoffered };
    }
    const reached = stepsReached(standing, settings);
    const isNewStep =
      reached.usd > budget.warnedPercent.usd || reached.due > budget.warnedPercent.due;
    const isStopping = !isStopped.has(pairKey({ threadId: thread.id, budgetId: budget.id }));
    if (!isNewStep && !isNewOffer && !(isStopping && standing.usedUsd > budget.usedUsd)) return one;
    const next = {
      ...unoffered,
      usedUsd: standing.usedUsd,
      warnedPercent: reached,
      ...(goOnTo && { goOnTo }),
    };
    yield* write(thread.id, budget, next);
    return { ...one, budget: next };
  });

  const stopAll = Effect.fn("ThreadBudgetWorker.stopAll")(function* (
    stops: ReadonlyArray<BudgetStop>,
    isStillOut: (at: BudgetPauses.BudgetStoppedThread) => boolean,
    stopped: ReadonlyArray<BudgetPauses.BudgetStoppedThread>,
    isStopped: ReadonlySet<string>,
  ) {
    const wanted = new Map(
      stops
        .filter(({ thread: { isArchived } }) => !isArchived)
        .toSorted((a, b) => Number(b.thread.isAtWork) - Number(a.thread.isAtWork))
        .map((stop) => [pairKey(stop.at), stop] as const),
    );
    yield* Effect.forEach(
      stopped.filter((at) => !isStillOut(at)),
      (at) => pauses.goOn(at).pipe(quietly(at.threadId)),
      { discard: true },
    );
    yield* Effect.forEach(
      [...wanted].filter(([key]) => !isStopped.has(key)),
      ([, { at, thread, key, text, notice }]) =>
        Effect.gen(function* () {
          if (thread.isAtWork || !thread.isSettled)
            yield* messages.line(thread.id, {
              key,
              title: "Budget",
              text,
              level: "warning",
              notice,
            });
          yield* pauses.stop({ ...at, isAtDueDate: notice.money === null && notice.due !== null });
        }).pipe(quietly(at.threadId)),
      { discard: true },
    );
  });

  const warn = Effect.fn("ThreadBudgetWorker.warn")(function* (
    one: Budgeted,
    settings: ThreadBudgetSettings,
    now: DateTime.Utc,
  ) {
    const { thread, budget, standing, isAtWork } = one;
    const warning = warningOf(budget, standing, settings);
    if (warning === null || !isAtWork) return budget;
    const { warnedPercent, isMoney, isDue, reachesWhole } = warning;
    const parts = noticeParts(one, { isMoney, isDue });
    const summary = warningSummary(parts, now);
    const key = `${budget.id}:${budget.changedAt.epochMilliseconds}:${warnedPercent.usd}:${warnedPercent.due}`;
    const notice: ThreadBudgetNotice = { kind: "warned", budgetId: budget.id, ...parts };
    const words = { text: warningText(parts, now), summary, notice };
    const isTold =
      reachesWhole && !thread.hasTurn
        ? yield* messages.wake(thread.id, `warned:${key}`, Effect.succeed(words))
        : yield* messages.intoRunningTurn(thread.id, { ...words, key: `warned:${key}` });
    if (!isTold)
      yield* messages.line(thread.id, {
        key: `budget-warned:${key}`,
        title: "Budget",
        text: summary,
        level: "info",
        notice,
      });
    const warned = { ...budget, warnedPercent, usedUsd: standing.usedUsd };
    yield* write(thread.id, budget, warned);
    return warned;
  });

  const wakeManager = Effect.fn("ThreadBudgetWorker.wakeManager")(function* (
    tree: BudgetTree,
    one: Budgeted,
    now: DateTime.Utc,
  ): Effect.fn.Return<BudgetLinesHere.ManagedElsewhere | null> {
    const { thread, budget, standing, isAtWork } = one;
    const { linkSessionId } = thread;
    const dueAt = dueOf(budget);
    const manager = managersOf(tree, thread.id).find(({ isArchived }) => !isArchived);
    const remoteManager = manager === undefined ? thread.remoteManager : null;
    const managerId = manager?.id ?? remoteManager?.threadId;
    if (dueAt === null || managerId === undefined || !isAtWork) return null;
    const wake = managerWakeOf(budget, standing);
    const words = messages.lastWords(thread.id).pipe(
      Effect.map((lastWords) => ({
        text: lateAgentText({
          title: thread.title,
          threadId: thread.id,
          dueAt,
          now,
          usedUsd: standing.usedUsd,
          isSecond: wake?.isSecond ?? false,
          lastWords,
        }),
        summary: `"${thread.title}" is late`,
      })),
    );
    if (remoteManager === null) {
      if (wake !== null) yield* messages.wake(managerId, wake.key, words);
      return null;
    }
    if (linkSessionId === null) return null;
    const late =
      wake === null ? null : { managerThreadId: managerId, key: wake.key, ...(yield* words) };
    if (remoteManager.environmentId !== hereId)
      return { linkSessionId, environmentId: remoteManager.environmentId, dueAt, late };
    if (late !== null) yield* links.wakeManagerHere(linkSessionId, late);
    return null;
  });

  const handle = Effect.fn("ThreadBudgetWorker.handle")(function* (
    tree: BudgetTree,
    one: Budgeted,
    isStoppedAbove: boolean,
    settings: ThreadBudgetSettings,
    now: DateTime.Utc,
  ) {
    const { thread, standing, isTop, isAtWork, isCountShort } = one;
    let { budget } = one;
    let managedElsewhere: BudgetLinesHere.ManagedElsewhere | null = null;
    if (!isOut(one) && !isStoppedAbove) {
      budget = yield* warn(one, settings, now);
      if (!isTop) managedElsewhere = yield* wakeManager(tree, one, now);
    }
    if (isTop)
      for (const { kinds, key } of userEventsOf(budget, standing, settings))
        if (isAtWork || kinds.includes("over") || standing.isOutOfMoney)
          budget = yield* tellUser({ threadId: thread.id, budget, kinds, key, at: now });
    const keepEvery = budget.usd === null ? KEEP_USD_WITHOUT_AMOUNT : budget.usd * KEEP_SHARE;
    if (isCountShort || standing.usedUsd - budget.usedUsd >= keepEvery)
      yield* write(thread.id, budget, { ...budget, usedUsd: standing.usedUsd });
    return managedElsewhere;
  });

  const look = Effect.fn("ThreadBudgetWorker.look")(function* () {
    const [budgetIds, linedIds, stopped] = yield* Effect.all([
      store.withBudget,
      here.lined,
      pauses.stopped,
    ]);
    if (budgetIds.length + linedIds.length + stopped.length === 0) {
      yield* figures.keep([]);
      yield* here.keepManaged([]);
      yield* here.keepStopped(new Map());
      yield* links.sync([]);
      return yield* keys.sync([]);
    }
    const { budgets: settings } = yield* serverSettings.getSettings;
    const now = yield* DateTime.now;
    const tree = yield* store.treeOf([...new Set([...budgetIds, ...linedIds])]);
    const lines = yield* here.held(tree, now);
    const all = yield* readBudgets(tree, budgetIds, settings, now);
    yield* figures.keep(
      all.map(({ thread, budget, standing, isPartial }): ThreadBudgetAmounts => ({
        threadId: thread.id,
        budgetId: budget.id,
        usedUsd: standing.usedUsd,
        usedIsPartial: isPartial,
        stopUsd: standing.stopUsd,
        stopAt: standing.stopAt,
      })),
    );
    const held = withoutLoops(
      hereId,
      lines,
      new Map(
        all.map(({ budget, standing }) => [
          budget.id,
          { ...standing, via: [], changedAt: budget.changedAt, leftUsd: leftUsdOf(standing) },
        ]),
      ),
    );
    const isStopped = new Set(stopped.map(pairKey));
    const outNow = all.filter(isOut);
    const outIds = new Set(outNow.map(({ thread }) => thread.id));
    const heldOut = held.filter(isHeldOut);
    const underHeldOut = new Set(heldOut.flatMap(lineThreadsOf).map(({ id }) => id));
    const recorded = yield* Effect.forEach(all, (one) =>
      recordStop(tree, one, isStopped, settings, now).pipe(
        Effect.map((after) => [after]),
        Effect.catch((error) =>
          Effect.logWarning("thread-budget.stop-waits", { threadId: one.thread.id, error }).pipe(
            Effect.as([]),
          ),
        ),
      ),
    ).pipe(Effect.map((some) => some.flat()));
    const managed = yield* Effect.forEach(recorded, (one) =>
      handle(
        tree,
        one,
        underHeldOut.has(one.thread.id) ||
          managersOf(tree, one.thread.id).some(({ id }) => outIds.has(id)),
        settings,
        now,
      ).pipe(quietly(one.thread.id)),
    );
    const budgetsOut = new Set<ThreadBudgetId>(outNow.map(({ budget }) => budget.id));
    const heldPairs = new Set(
      heldOut.flatMap((one) =>
        lineThreadsOf(one).map(({ id }) => pairKey({ threadId: id, budgetId: one.line.id })),
      ),
    );
    const stops = [
      ...recorded
        .filter(isOut)
        .flatMap((one) => stopsOf(hereId, { ...one, parts: stopParts(one) })),
      ...lineStopsOf(held),
    ];
    yield* stopAll(
      stops,
      (at) => budgetsOut.has(at.budgetId) || heldPairs.has(pairKey(at)),
      stopped,
      isStopped,
    );
    const heldByLoad = new Set(
      stopped.filter(({ isHeldByLoad }) => isHeldByLoad).map(({ threadId }) => threadId),
    );
    yield* here.keepStopped(stoppedThreadsByLink(stops, (id) => heldByLoad.has(id)));
    const overs = oversOf(hereId, tree, all, held);
    yield* here.keepManaged(managed.flatMap((one) => one ?? []));
    yield* keys.sync(overs);
    yield* links.sync(overs);
  });

  const refresh = Effect.gen(function* () {
    lastReadMs = (yield* DateTime.now).epochMilliseconds;
    yield* look();
  }).pipe(
    oneAtATime.withPermits(1),
    Effect.catchCause((cause) => Effect.logWarning("thread-budget.not-read", { cause })),
  );

  const poll = Effect.fn("ThreadBudgetWorker.poll", { attributes: routineSpan })(function* () {
    const sinceMs = (yield* DateTime.now).epochMilliseconds - (lastReadMs ?? -Infinity);
    const isAsked = yield* figures.wasAskedToLook;
    if (!isAsked && sinceMs >= 0 && sinceMs < READ_EVERY_MS) return;
    yield* refresh;
  });

  return { refresh, poll };
});

export const layer = Layer.effect(
  ThreadBudgetWorker,
  Effect.gen(function* () {
    const { refresh, poll } = yield* make;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("thread-budgets", poll());
    return { refresh };
  }),
);
