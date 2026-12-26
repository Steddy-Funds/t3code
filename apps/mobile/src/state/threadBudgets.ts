import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  budgetRowWords,
  budgetToWatch,
  createThreadBudgetAtoms,
  nearWords,
  type ThreadBudgetView,
  threadBudgetView,
  whereItStopsWords,
} from "@t3tools/client-runtime/state/threadBudget";
import { budgetStopCause, threadBudgetDueAt } from "@t3tools/client-runtime/state/threadBudgetStop";
import type {
  EnvironmentId,
  ScopedThreadRef,
  ThreadBudget,
  ThreadBudgetAmounts,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { useMessageTimeFormatter } from "../features/threads/useMessageTimeFormatter";
import { useDeadlinePassed, useNowMinuteMs } from "../lib/clock";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

export const threadBudgets = createThreadBudgetAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
});

const NOT_SHOWN = Atom.make(false);
const NO_AMOUNTS = Atom.make<ThreadBudgetAmounts | null>(null);
const NO_SHELL = Atom.make<EnvironmentThreadShell | null>(null);
export function useServerNowMs(
  environmentId: EnvironmentId | null,
  options: { readonly live: boolean; readonly turnsAt: DateTime.Utc | null },
): number {
  const minuteMs = useNowMinuteMs(options.live);
  const nowMs = environmentId === null ? minuteMs : toServerClock(environmentId, minuteMs);
  const turnsAtMs = options.turnsAt === null ? null : DateTime.toEpochMillis(options.turnsAt);
  const passed = useDeadlinePassed(
    turnsAtMs === null || !options.live ? null : turnsAtMs - (nowMs - minuteMs),
  );
  return passed && turnsAtMs !== null ? Math.max(nowMs, turnsAtMs) : nowMs;
}

export function useThreadBudgetView(
  ref: ScopedThreadRef | null,
  budget: ThreadBudget | null | undefined,
  options?: { readonly isSettled: boolean },
): ThreadBudgetView | null {
  const wanted = ref !== null && budget != null ? { ref, budget } : null;
  const shown = useAtomValue(
    wanted === null ? NOT_SHOWN : threadBudgets.shownAtom(wanted.ref.environmentId),
  );
  const amounts = useAtomValue(
    wanted !== null && shown ? threadBudgets.amountsAtom(wanted.ref) : NO_AMOUNTS,
  );
  const dueAt = wanted === null ? null : threadBudgetDueAt(wanted.budget);
  const nowMs = useServerNowMs(wanted?.ref.environmentId ?? null, {
    live: shown && dueAt !== null,
    turnsAt: dueAt,
  });
  return shown && wanted !== null ? threadBudgetView(wanted.budget, amounts, nowMs, options) : null;
}

export function useBudgetedThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): {
  readonly thread: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly isSettled: boolean;
  readonly isStoppedAbove: boolean;
} | null {
  const thread =
    environmentId === null || threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const budget = useAtomValue(
    thread === null ? NO_SHELL : environmentThreadShells.threadShellAtom(thread),
    (shell) => shell?.source.budget ?? null,
  );
  const isSettled = useAtomValue(
    thread === null ? NO_SHELL : environmentThreadShells.threadShellAtom(thread),
    (shell) => shell?.settledOverride === "settled",
  );
  const isStoppedAbove = useAtomValue(
    thread === null ? NO_SHELL : environmentThreadShells.threadShellAtom(thread),
    (shell) => shell != null && budgetStopCause(shell.source)?.by === "above",
  );
  const shown = useAtomValue(
    environmentId === null ? NOT_SHOWN : threadBudgets.shownAtom(environmentId),
  );
  return thread !== null && budget !== null && shown
    ? { thread, budget, isSettled, isStoppedAbove }
    : null;
}

const useWatchedBudgetView = (thread: EnvironmentThreadShell) =>
  useThreadBudgetView(scopeThreadRef(thread.environmentId, thread.id), budgetToWatch(thread));

export type ThreadBudgetMark =
  | { readonly kind: "stoppedAbove" }
  | { readonly kind: "near"; readonly words: string };

export function useThreadBudgetMark(thread: EnvironmentThreadShell): ThreadBudgetMark | null {
  const m = useMessages();
  const view = useWatchedBudgetView(thread);
  if (budgetStopCause(thread.source)?.by === "above") return { kind: "stoppedAbove" };
  const words = view === null ? null : nearWords(view, m);
  return words === null ? null : { kind: "near", words };
}

export function useThreadBudgetRow(thread: EnvironmentThreadShell) {
  const m = useMessages();
  const format = useMessageTimeFormatter();
  const view = useWatchedBudgetView(thread);
  if (view === null || view.near === null) return null;
  const words = budgetRowWords(view, format, m);
  return words === null
    ? null
    : { ...words, spoken: whereItStopsWords(view, view.near, format, m) };
}
