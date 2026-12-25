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
import { isHeldOut } from "./budgetLines.ts";
import * as BudgetLinesHere from "./BudgetLinesHere.ts";
import * as BudgetLinks from "./BudgetLinks.ts";
import * as BudgetMachineCosts from "./BudgetMachineCosts.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import * as BudgetPauses from "./BudgetPauses.ts";
import {
  type BudgetStanding,
  dueOf,
  managerWakeOf,
  standingOf,
  stepsReached,
  userEventsOf,
  warningOf,
} from "./budgetPolicy.ts";
import { oversOf } from "./budgetSets.ts";
import { type BudgetStop, lineStopsOf, lineThreadsOf, pairKey, stopsOf } from "./budgetStops.ts";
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
  type BudgetThread,
  type BudgetTree,
  childrenOf,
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

export const tellUserWith =
  (write: WriteBudget) =>
  (input: {
    readonly threadId: ThreadId;
    readonly budget: ThreadBudget;
    readonly kind: keyof ThreadBudgetAlerts;
    readonly key: string;
    readonly at: DateTime.Utc;
  }) => {
    const { threadId, budget, kind, key, at } = input;
    const told = { ...budget, alerts: { ...budget.alerts, [kind]: { key, at } } };
    return write(threadId, budget, told).pipe(Effect.as(told));
  };

interface Budgeted {
  readonly thread: BudgetThread;
  readonly budget: ThreadBudget;
  readonly isTop: boolean;
  readonly isPartial: boolean;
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
  const costs = yield* BudgetMachineCosts.BudgetMachineCosts;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const write = writeBudgetWith(yield* Orchestrator.OrchestratorV2);
  const tellUser = tellUserWith(write);
  const oneAtATime = yield* Semaphore.make(1);
  let lastReadMs: number | null = null;

  const quietly = (threadId: ThreadId) =>
    Effect.catchCause((cause: unknown) =>
      Effect.logWarning("thread-budget.not-handled", { threadId, cause }),
    );

  const pullForward = Effect.fn("ThreadBudgetWorker.pullForward")(function* (
    tree: BudgetTree,
    { id, budget, budgetsAbove, isAtWork }: BudgetThread,
    settings: ThreadBudgetSettings,
    now: DateTime.Utc,
  ) {
    if (budget === null || budget.dueAt === null) return budget;
    const managers = managersOf(tree, id);
    const limits = [
      ...managers.flatMap((manager) => (manager.budget === null ? [] : [dueOf(manager.budget)])),
      ...budgetsAbove.map(({ dueAt }) => dueAt),
    ].filter((dueAt) => dueAt !== null);
    const limit = limits.reduce<DateTime.Utc | null>(
      (first, dueAt) => (first === null || DateTime.isLessThan(dueAt, first) ? dueAt : first),
      null,
    );
    const due = dueOf(budget);
    if (limit === null || due === null || DateTime.isLessThanOrEqualTo(due, limit)) return budget;
    const usedUsd = yield* figures.usedUsd(budget);
    const pulled = withFigures(
      budget,
      { usd: budget.usd, dueAt: limit, hard: budget.hard },
      {
        now,
        usedUsd,
        isTop: false,
        settings,
      },
    );
    yield* write(id, budget, pulled);
    if (isAtWork) {
      const text = changedText(pulled, "T3 Code");
      yield* messages.intoRunningTurn(id, {
        key: `pulled:${budget.id}:${limit.epochMilliseconds}`,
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
    const counts = yield* counting
      .readAll(
        threads.flatMap(({ id, budget }) =>
          budget === null ? [] : [{ threadId: id, since: budget.startedAt }],
        ),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("thread-budget.not-counted", { error }).pipe(
            Effect.as(new Map<ThreadId, BudgetCounting.BudgetCount>()),
          ),
        ),
      );
    const children = childrenOf(tree);
    return yield* Effect.forEach(threads, (thread) =>
      Effect.gen(function* () {
        const pulled = yield* pullForward(tree, thread, settings, now).pipe(
          Effect.catch((error) =>
            Effect.logWarning("thread-budget.date-kept", { threadId: thread.id, error }).pipe(
              Effect.as(thread.budget),
            ),
          ),
        );
        if (pulled === null) return [];
        const { machines, silentUsd } = yield* costs.of(pulled.id, pulled.linked);
        const budget: ThreadBudget = { ...pulled, linked: machines };
        const count = counts.get(thread.id);
        const knownUsd = yield* figures.usedUsd(budget);
        const uncountedUsd = count?.isPartial === true ? silentUsd : 0;
        const usedUsd =
          count === undefined
            ? knownUsd
            : Math.max(knownUsd, count.usedUsd + uncountedUsd + budget.offsetUsd);
        const isTop = isTopThread(tree, thread);
        const under = threadsUnder(children, thread.id).filter(({ isDeleted }) => !isDeleted);
        return [
          {
            thread,
            budget,
            isTop,
            isPartial: count?.isPartial ?? true,
            standing: standingOf(budget, { usedUsd, now, isTop, settings }),
            under,
            isAtWork: thread.isAtWork || under.some((child) => child.isAtWork),
          } satisfies Budgeted,
        ];
      }),
    ).pipe(Effect.map((all) => all.flat()));
  });

  const recordStop = Effect.fn("ThreadBudgetWorker.recordStop")(function* (
    one: Budgeted,
    isStopped: ReadonlySet<string>,
    settings: ThreadBudgetSettings,
  ) {
    const { thread, budget, standing } = one;
    if (!isOut(one)) return one;
    const reached = stepsReached(standing, settings);
    const isNewStep =
      reached.usd > budget.warnedPercent.usd || reached.due > budget.warnedPercent.due;
    const isStopping = !isStopped.has(pairKey({ threadId: thread.id, budgetId: budget.id }));
    if (!isNewStep && !(isStopping && standing.usedUsd > budget.usedUsd)) return one;
    const next = { ...budget, usedUsd: standing.usedUsd, warnedPercent: reached };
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
        .filter(
          ({ thread: { isArchived, isSettled, isAtWork } }) =>
            !isArchived && (!isSettled || isAtWork),
        )
        .map((stop) => [pairKey(stop.at), stop] as const),
    );
    yield* Effect.forEach(
      stopped.filter((at) => !isStillOut(at)),
      (at) => pauses.goOn(at).pipe(quietly(at.threadId)),
      { discard: true },
    );
    yield* Effect.forEach(
      [...wanted].filter(([key]) => !isStopped.has(key)),
      ([, { at, thread, isTop, key, text, notice }]) =>
        Effect.gen(function* () {
          if (thread.isAtWork || isTop)
            yield* messages.line(thread.id, {
              key,
              title: "Budget",
              text,
              level: "warning",
              notice,
            });
          yield* pauses.stop(at);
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
    const message = { key: `warned:${key}`, text: warningText(parts, now), summary, notice };
    const isTold =
      reachesWhole && !thread.isAtWork
        ? yield* messages.wake(thread.id, message)
        : yield* messages.intoRunningTurn(thread.id, message);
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
    const late =
      wake === null
        ? null
        : {
            managerThreadId: managerId,
            key: wake.key,
            text: lateAgentText({
              title: thread.title,
              threadId: thread.id,
              dueAt,
              now,
              usedUsd: standing.usedUsd,
              isSecond: wake.isSecond,
              lastWords: yield* messages.lastWords(thread.id),
            }),
            summary: `"${thread.title}" is late`,
          };
    if (remoteManager === null) {
      if (late !== null) yield* messages.wake(managerId, late);
      return null;
    }
    if (linkSessionId === null) return null;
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
    const { thread, standing, isTop, isAtWork } = one;
    let { budget } = one;
    let managedElsewhere: BudgetLinesHere.ManagedElsewhere | null = null;
    if (!isOut(one) && !isStoppedAbove) {
      budget = yield* warn(one, settings, now);
      if (!isTop) managedElsewhere = yield* wakeManager(tree, one, now);
    }
    if (isTop)
      for (const { kind, key } of userEventsOf(budget, standing, settings))
        if (isAtWork || kind === "over" || standing.isOutOfMoney)
          budget = yield* tellUser({ threadId: thread.id, budget, kind, key, at: now });
    const keepEvery = budget.usd === null ? KEEP_USD_WITHOUT_AMOUNT : budget.usd * KEEP_SHARE;
    if (standing.usedUsd - budget.usedUsd >= keepEvery)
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
      yield* links.sync([]);
      return yield* keys.sync([]);
    }
    const { budgets: settings } = yield* serverSettings.getSettings;
    const now = yield* DateTime.now;
    const tree = yield* store.treeOf([...new Set([...budgetIds, ...linedIds])]);
    const held = yield* here.held(tree, now);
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
    const isStopped = new Set(stopped.map(pairKey));
    const outNow = all.filter(isOut);
    const outIds = new Set(outNow.map(({ thread }) => thread.id));
    const heldOut = held.filter(isHeldOut);
    const underHeldOut = new Set(heldOut.flatMap(lineThreadsOf).map(({ id }) => id));
    const recorded = yield* Effect.forEach(all, (one) =>
      recordStop(one, isStopped, settings).pipe(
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
    yield* stopAll(
      [
        ...recorded
          .filter(isOut)
          .flatMap((one) => stopsOf(hereId, { ...one, parts: stopParts(one) })),
        ...lineStopsOf(held),
      ],
      (at) => budgetsOut.has(at.budgetId) || heldPairs.has(pairKey(at)),
      stopped,
      isStopped,
    );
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
