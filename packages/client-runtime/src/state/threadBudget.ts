import {
  type EnvironmentId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadBudget,
  type ThreadBudgetAgent,
  type ThreadBudgetAmounts,
  type ThreadBudgetApp,
  type ThreadBudgetClearInput,
  ThreadBudgetError,
  type ThreadBudgetId,
  type ThreadBudgetRead,
  type ThreadBudgetSetInput,
  type ThreadBudgetSettings,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import type { ThreadBudgetAlert } from "@t3tools/shared/threadBudgetAlert";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { sameData } from "./sameData.ts";
import {
  type BudgetedThread,
  budgetStopCause,
  threadBudgetDueAt,
  type ThreadBudgetStopReason,
  threadBudgetStops,
} from "./threadBudgetStop.ts";

export { stopReason, threadBudgetStops } from "./threadBudgetStop.ts";
export type { BudgetedThread, ThreadBudgetStopReason };

const NEAR_PERCENT = 90;
const AGENTS_SHOWN = 4;
const NO_AMOUNTS: ReadonlyArray<ThreadBudgetAmounts> = [];

function threadBudgetsShown(config: Pick<ServerConfig, "environment"> | null | undefined): boolean {
  return config?.environment.capabilities.threadBudgets === true;
}

export function createThreadBudgetAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  },
) {
  const subscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "thread-budgets",
    tag: WS_METHODS.subscribeThreadBudgets,
    idleTtlMs: 60_000,
  });

  const shownAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => threadBudgetsShown(get(input.configValueAtom(environmentId)))).pipe(
      Atom.withLabel(`thread-budgets:shown:${environmentId}`),
    ),
  );

  const environmentAmountsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(shownAtom(environmentId))) return NO_AMOUNTS;
      const result = get(subscription({ environmentId, input: {} }));
      const snapshot = AsyncResult.isFailure(result)
        ? Option.getOrNull(Option.map(result.previousSuccess, (success) => success.value))
        : Option.getOrNull(AsyncResult.value(result));
      return snapshot?.budgets ?? NO_AMOUNTS;
    }).pipe(Atom.withLabel(`thread-budgets:amounts:${environmentId}`)),
  );

  const amountsAtomFamily = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make(
      (get): ThreadBudgetAmounts | null =>
        get(environmentAmountsAtom(environmentId)).find(
          (amounts) => amounts.threadId === threadId,
        ) ?? Option.getOrNull(get.self<ThreadBudgetAmounts | null>()),
    ).pipe(Atom.withEquality(sameData), Atom.withLabel(`thread-budget:amounts:${key}`));
  });

  const ownersAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyMap<string, ThreadId> =>
        new Map(
          get(environmentAmountsAtom(environmentId)).map(({ budgetId, threadId }) => [
            budgetId,
            threadId,
          ]),
        ),
    ).pipe(Atom.withEquality(sameOwners), Atom.withLabel(`thread-budgets:owners:${environmentId}`)),
  );

  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "thread-budgets:read",
    tag: WS_METHODS.threadBudgetRead,
    staleTimeMs: 5_000,
    refreshIntervalMs: 60_000,
    refreshTrigger: ({ environmentId, input: { threadId } }) =>
      amountsAtomFamily(threadKey({ environmentId, threadId })),
  });

  const hasOthersAtomFamily = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get): boolean => {
      if (Option.contains(get.self<boolean>(), true)) return true;
      const result = get(read({ environmentId, input: { threadId } }));
      return Option.exists(AsyncResult.value(result), hasOthersToShow);
    }).pipe(Atom.withLabel(`thread-budget:has-others:${key}`));
  });

  const scheduler = createAtomCommandScheduler();
  const oneAtATimePerThread = {
    mode: "serial" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: ThreadId };
    }) => threadKey({ environmentId: target.environmentId, threadId: target.input.threadId }),
  };

  return {
    shownAtom: (environmentId: EnvironmentId) => shownAtom(environmentId),
    amountsAtom: (ref: ScopedThreadRef) => amountsAtomFamily(threadKey(ref)),
    ownersAtom: (environmentId: EnvironmentId) => ownersAtom(environmentId),
    hasOthersAtom: (ref: ScopedThreadRef) => hasOthersAtomFamily(threadKey(ref)),
    read,
    set: createEnvironmentRpcCommand(runtime, {
      label: "thread-budgets:set",
      tag: WS_METHODS.threadBudgetSet,
      scheduler,
      concurrency: oneAtATimePerThread,
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "thread-budgets:clear",
      tag: WS_METHODS.threadBudgetClear,
      scheduler,
      concurrency: oneAtATimePerThread,
    }),
  };
}

function sameOwners(left: ReadonlyMap<string, ThreadId>, right: ReadonlyMap<string, ThreadId>) {
  if (left.size !== right.size) return false;
  for (const [budgetId, threadId] of left) if (right.get(budgetId) !== threadId) return false;
  return true;
}

export type ThreadBudgetStopped =
  | { readonly by: "own" }
  | { readonly by: "above"; readonly thread: ScopedThreadRef | null };

export function threadBudgetStopped(
  environmentId: EnvironmentId,
  thread: BudgetedThread,
  owners: ReadonlyMap<string, ThreadId>,
): ThreadBudgetStopped | null {
  const cause = budgetStopCause(thread);
  if (cause === null) return null;
  if (cause.by === "own") return { by: "own" };
  const from = thread.budgetsAbove?.find((budget) => budget.id === cause.id)?.from;
  const owner = owners.get(cause.id);
  return {
    by: "above",
    thread: from ?? (owner === undefined ? null : { environmentId, threadId: owner }),
  };
}

export interface ThreadBudgetMoney {
  readonly usedUsd: number;
  readonly isPartial: boolean;
  readonly limitUsd: number;
  readonly leftUsd: number;
  readonly stopUsd: number | null;
  readonly isNear: boolean;
}

export interface ThreadBudgetDue {
  readonly at: DateTime.Utc;
  readonly leftMs: number;
  readonly stopsThen: boolean;
  readonly isNear: boolean;
}

export interface ThreadBudgetView {
  readonly id: ThreadBudgetId;
  readonly usedUsd: number;
  readonly isPartial: boolean;
  readonly money: ThreadBudgetMoney | null;
  readonly due: ThreadBudgetDue | null;
  readonly isHard: boolean;
  readonly near: "money" | "due" | null;
}

export function threadBudgetView(
  budget: ThreadBudget,
  amounts: ThreadBudgetAmounts | null,
  nowMs: number,
  { isSettled = false }: { readonly isSettled?: boolean } = {},
): ThreadBudgetView {
  const live = amounts?.budgetId === budget.id ? amounts : null;
  const usedUsd = Math.max(budget.usedUsd, live?.usedUsd ?? 0);
  const isPartial = live?.usedIsPartial ?? false;
  const moneyPercent = budget.usd === null ? 0 : (usedUsd / budget.usd) * 100;
  const money =
    budget.usd === null
      ? null
      : {
          usedUsd,
          isPartial,
          limitUsd: budget.usd,
          leftUsd: budget.usd - usedUsd,
          stopUsd: live?.stopUsd ?? null,
          isNear: !isSettled && moneyPercent >= NEAR_PERCENT,
        };
  const startMs = DateTime.toEpochMillis(budget.dueFrom ?? budget.startedAt);
  const dueAt = threadBudgetDueAt(budget);
  const dueMs = dueAt === null ? null : DateTime.toEpochMillis(dueAt);
  const duePercent =
    dueMs === null
      ? 0
      : nowMs >= dueMs || dueMs <= startMs
        ? 100
        : ((nowMs - startMs) / (dueMs - startMs)) * 100;
  const due =
    dueAt === null || dueMs === null
      ? null
      : {
          at: dueAt,
          leftMs: dueMs - nowMs,
          stopsThen: live?.stopAt != null,
          isNear: !isSettled && duePercent >= NEAR_PERCENT,
        };
  const near =
    due?.isNear && (due.leftMs <= 0 || duePercent > moneyPercent)
      ? "due"
      : money?.isNear
        ? "money"
        : null;
  return { id: budget.id, usedUsd, isPartial, money, due, isHard: budget.hard, near };
}

const cents = (usd: number) => Math.round(usd * 100) / 100;

export function formatBudgetUsd(usd: number, round: "down" | "up" | "exact" = "exact"): string {
  const value = Math.max(0, cents(usd));
  const isRounded = round !== "exact" && value >= 10;
  const shown = !isRounded ? value : round === "down" ? Math.floor(value) : Math.ceil(value);
  const digits = Number.isInteger(shown) ? 0 : 2;
  return `$${shown.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export const usedWords = (used: {
  readonly usedUsd: number;
  readonly isPartial: boolean;
  readonly leftUsd?: number;
}) => {
  const isLeftInCents = used.leftUsd !== undefined && Math.abs(cents(used.leftUsd)) < 10;
  return `${formatBudgetUsd(used.usedUsd, isLeftInCents ? "exact" : "down")}${used.isPartial ? "+" : ""}`;
};

const isOver = (money: ThreadBudgetMoney) => cents(money.leftUsd) < 0;

export function moneyLeftWords(money: ThreadBudgetMoney, resolve: M = mSource): string {
  return isOver(money)
    ? resolve(
        msg({
          context: "money spent beyond a thread's budget",
        })`${{ amount: `${formatBudgetUsd(-money.leftUsd, "down")}${money.isPartial ? "+" : ""}` }} over`,
      )
    : resolve(
        msg({
          context: "money left of a thread's budget",
        })`${{ amount: formatBudgetUsd(money.leftUsd, "up") }} left`,
      );
}

export function timeLeftWords(leftMs: number, resolve: M = mSource): string {
  return leftMs > 0
    ? resolve(
        msg({
          context: "time left until a thread is due",
        })`${{ duration: formatDuration(leftMs, resolve) }} left`,
      )
    : resolve(
        msg({
          context: "how long a thread is past its due date",
        })`${{ duration: formatDuration(Math.max(1, -leftMs), resolve) }} late`,
      );
}

export function stopReasonWords(reason: ThreadBudgetStopReason, resolve: M = mSource): string {
  return reason === "pastDue"
    ? resolve(msg({ context: "a thread stopped at its due date" })`Past due`)
    : resolve(msg({ context: "a thread stopped because its money is spent" })`Out of budget`);
}

export function budgetAlertWords(kind: ThreadBudgetAlert["kind"], resolve: M = mSource): string {
  switch (kind) {
    case "over":
      return resolve(msg({ context: "an alert about a thread" })`Over its budget`);
    case "late":
      return resolve(msg({ context: "an alert about a thread" })`Past its due date`);
    case "stopped":
      return resolve(msg({ context: "an alert about a thread" })`Stopped by its budget`);
  }
}

type FormatMoment = (iso: string) => string;
const momentOf = (at: DateTime.Utc, format: FormatMoment) => format(DateTime.formatIso(at));

export function stoppedAtMoneyWords(
  money: Pick<ThreadBudgetMoney, "usedUsd" | "isPartial" | "limitUsd">,
  resolve: M = mSource,
): string {
  const used = usedWords(money);
  const limit = formatBudgetUsd(money.limitUsd);
  const percentOver = Math.floor((money.usedUsd / money.limitUsd - 1) * 100 + 1e-6);
  return percentOver < 1
    ? resolve(msg`Stopped with ${{ used }} spent of its ${{ limit }} budget`)
    : resolve(
        msg`Stopped with ${{ used }} spent, ${{ percent: percentOver }}% over its ${{ limit }} budget`,
      );
}

export const stoppedAtDueWords = (time: string, resolve: M = mSource) =>
  resolve(msg`Stopped at its due date, ${{ time }}`);

export const stoppedWithWords = (title: string | null, resolve: M = mSource) =>
  title === null
    ? resolve(msg("Stopped with the thread above."))
    : resolve(msg`Stopped with ${{ thread: title }}.`);

export function nearWords(view: ThreadBudgetView, resolve: M = mSource): string | null {
  if (view.near === "due" && view.due !== null) return timeLeftWords(view.due.leftMs, resolve);
  if (view.near === "money" && view.money !== null) return moneyLeftWords(view.money, resolve);
  return null;
}

export function budgetToWatch(
  thread: Pick<EnvironmentThreadShell, "settledOverride"> & { readonly source: BudgetedThread },
): ThreadBudget | null {
  return thread.settledOverride === "settled" || budgetStopCause(thread.source) !== null
    ? null
    : (thread.source.budget ?? null);
}

export function budgetRowWords(
  view: ThreadBudgetView,
  format: FormatMoment,
  resolve: M = mSource,
): { readonly left: string; readonly about: string } | null {
  const left = nearWords(view, resolve);
  if (left === null) return null;
  if (view.near === "due" && view.due !== null)
    return { left, about: momentOf(view.due.at, format) };
  return view.money === null ? null : { left, about: formatBudgetUsd(view.money.limitUsd) };
}

export function stoppedComposerPlaceholder(
  thread: BudgetedThread,
  resolve: M = mSource,
): string | null {
  switch (budgetStopCause(thread)?.by) {
    case "own":
      return resolve(msg("Ask something, or tell it to go on"));
    case "above":
      return resolve(msg("Ask it something"));
    case undefined:
      return null;
  }
}

export function whereItStopsWords(
  view: ThreadBudgetView,
  about: "money" | "due",
  format: FormatMoment,
  resolve: M = mSource,
): string {
  const { money, due } = view;
  const stop = money?.stopUsd == null ? null : formatBudgetUsd(money.stopUsd);
  if (about === "due" && due !== null) {
    const time = momentOf(due.at, format);
    if (due.leftMs > 0) {
      return due.stopsThen
        ? resolve(msg`Due ${{ time }}, and stops then.`)
        : resolve(msg`Due ${{ time }}.`);
    }
    return stop === null || due.stopsThen
      ? resolve(msg`Was due ${{ time }}.`)
      : resolve(msg`Was due ${{ time }}. Goes on until ${{ stop }}.`);
  }
  if (money === null) return "";
  const limit = formatBudgetUsd(money.limitUsd);
  const amount = formatBudgetUsd(Math.abs(money.leftUsd), isOver(money) ? "down" : "up");
  if (isOver(money)) {
    return stop === null
      ? resolve(msg`${{ amount }} over its ${{ limit }} budget.`)
      : resolve(msg`${{ amount }} over its ${{ limit }} budget. Stops at ${{ stop }}.`);
  }
  return stop === null
    ? resolve(msg`${{ amount }} left of its ${{ limit }} budget.`)
    : resolve(msg`${{ amount }} left of its ${{ limit }} budget. Stops at ${{ stop }}.`);
}

export type TypedUsd =
  | { readonly type: "empty" }
  | { readonly type: "unreadable" }
  | { readonly type: "usd"; readonly usd: number };

const HIGHEST_USD = 1_000_000_000;

export function readTypedUsd(text: string): TypedUsd {
  const typed = text.replaceAll(/[\s$]|usd/gi, "").toLowerCase();
  if (typed === "") return { type: "empty" };
  const match =
    /^(\d+|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,2}(?:\.\d{3})+)(?:[.,](\d{1,2}))?(k?)$/.exec(typed);
  if (match === null) return { type: "unreadable" };
  const [, whole = "", fraction = "0", thousands] = match;
  const usd = cents(
    Number(`${whole.replaceAll(/[.,]/g, "")}.${fraction}`) * (thousands === "k" ? 1000 : 1),
  );
  return usd > 0 && usd <= HIGHEST_USD ? { type: "usd", usd } : { type: "unreadable" };
}

export type ThreadBudgetEdit =
  | { readonly usd: number | null }
  | { readonly dueAt: DateTime.Utc | null };

export type ThreadBudgetChange =
  | { readonly type: "none" }
  | { readonly type: "set"; readonly input: ThreadBudgetSetInput }
  | { readonly type: "clear"; readonly input: ThreadBudgetClearInput };

export function threadBudgetChange(
  threadId: ThreadId,
  budget: Pick<ThreadBudget, "usd" | "dueAt"> & Partial<Pick<ThreadBudget, "wentOnTo">>,
  edit: ThreadBudgetEdit,
): ThreadBudgetChange {
  const { wentOnTo = {} } = budget;
  if ("usd" in edit) {
    if (edit.usd === budget.usd && wentOnTo.usd === undefined) return { type: "none" };
    return edit.usd === null && budget.dueAt === null
      ? { type: "clear", input: { threadId } }
      : { type: "set", input: { threadId, usd: edit.usd } };
  }
  if (sameData(edit.dueAt, threadBudgetDueAt({ dueAt: budget.dueAt, wentOnTo })))
    return { type: "none" };
  return edit.dueAt === null && budget.usd === null
    ? { type: "clear", input: { threadId } }
    : { type: "set", input: { threadId, dueAt: edit.dueAt } };
}

export function spentAlreadyWords(
  view: ThreadBudgetView,
  usd: number,
  settings: Pick<ThreadBudgetSettings, "overPercent">,
  resolve: M = mSource,
): string | null {
  if (view.usedUsd < usd) return null;
  const used = usedWords(view);
  const stop = threadBudgetStops(
    { usd, dueAt: null, hard: view.isHard, wentOnTo: {} },
    { overPercent: settings.overPercent, isTopThread: false },
  ).usd!;
  return view.usedUsd >= stop
    ? resolve(msg`${{ used }} is spent, so this stops the thread.`)
    : resolve(
        msg`${{ used }} is spent. With this, the thread stops at ${{ stop: formatBudgetUsd(stop) }}.`,
      );
}

export interface ThreadBudgetBreakdown {
  readonly ownUsd: number;
  readonly agents: ReadonlyArray<ThreadBudgetAgent>;
  readonly more: {
    readonly count: number;
    readonly usedUsd: number;
    readonly canOpen: boolean;
  } | null;
  readonly apps: { readonly usedUsd: number; readonly calls: number } | null;
}

export const hasOthersToShow = (read: Pick<ThreadBudgetRead, "agents" | "rest" | "apps">) =>
  read.agents.length + read.rest.agents + read.apps.length > 0;

export const isAgentLate = (agent: ThreadBudgetAgent, nowMs: number) =>
  !agent.isSettled && agent.dueAt !== null && DateTime.toEpochMillis(agent.dueAt) <= nowMs;

export function threadBudgetBreakdown(
  read: Pick<ThreadBudgetRead, "ownUsd" | "agents" | "rest" | "apps">,
  input: { readonly nowMs: number; readonly showAll: boolean },
): ThreadBudgetBreakdown {
  const total = (rows: ReadonlyArray<ThreadBudgetAgent | ThreadBudgetApp>) =>
    rows.reduce((sum, row) => sum + row.usedUsd, 0);
  const sorted = [...read.agents].sort(
    (left, right) =>
      Number(isAgentLate(right, input.nowMs)) - Number(isAgentLate(left, input.nowMs)) ||
      right.usedUsd - left.usedUsd,
  );
  const showsAll = input.showAll || sorted.length <= AGENTS_SHOWN + 1;
  const agents = showsAll ? sorted : sorted.slice(0, AGENTS_SHOWN);
  const folded = sorted.slice(agents.length);
  const count = folded.length + read.rest.agents;
  return {
    ownUsd: read.ownUsd,
    agents,
    more:
      count === 0
        ? null
        : { count, usedUsd: total(folded) + read.rest.usedUsd, canOpen: folded.length > 0 },
    apps:
      read.apps.length === 0
        ? null
        : {
            usedUsd: total(read.apps),
            calls: read.apps.reduce((sum, app) => sum + app.calls, 0),
          },
  };
}

export const isThreadBudgetError = Schema.is(ThreadBudgetError);

export function threadBudgetErrorWords(error: unknown, resolve: M = mSource): string | null {
  if (!isThreadBudgetError(error)) return null;
  switch (error.reason) {
    case "dueAfterManager":
      return resolve(msg("The thread above is due before that."));
    case "noRoomAbove":
      return resolve(msg("The budget above has no room for that."));
    case "notAllowed":
      return resolve(msg("You can't change this budget."));
    case "machineTooOld":
      return resolve(msg("Its machine needs a newer T3 Code for budgets."));
    default:
      return error.detail;
  }
}

export function notCountedWords(
  read: Pick<ThreadBudgetRead, "uncounted" | "unpricedModels">,
  resolve: M = mSource,
): ReadonlyArray<string> {
  return [
    ...read.uncounted.map(({ label }) =>
      resolve(msg`${{ machine: label }} doesn't answer. Its threads stop by themselves.`),
    ),
    ...(read.unpricedModels.length === 0
      ? []
      : [
          resolve(
            msg`${plural({ count: read.unpricedModels.length }, { one: part`${{ models: read.unpricedModels.join(", ") }} has no price and is not counted.`, other: part`${{ models: read.unpricedModels.join(", ") }} have no price and are not counted.` })}`,
          ),
        ]),
  ];
}
