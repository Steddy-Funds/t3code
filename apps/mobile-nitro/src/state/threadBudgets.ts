import { useAtomValue } from "@effect/atom-react";
import { minuteTick, toServerClock } from "@t3tools/client-runtime/clock";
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
} from "@t3tools/contracts";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { useSyncExternalStoreWhileVisible } from "../lib/useAtomValueWhileVisible.ts";
import { serverEnvironment } from "./server.ts";
import { useDeadlinePassed } from "./threadList.ts";

export const threadBudgets = createThreadBudgetAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
});

const NOT_SHOWN = Atom.make(false);
const NO_AMOUNTS = Atom.make<ThreadBudgetAmounts | null>(null);

function useServerNowMs(
  environmentId: EnvironmentId | null,
  options: { readonly live: boolean; readonly turnsAt: DateTime.Utc | null },
): number {
  const minuteMs = Date.parse(
    `${useSyncExternalStoreWhileVisible(minuteTick.subscribe, minuteTick.getSnapshot, options.live)}:00Z`,
  );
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

const useWatchedBudgetView = (thread: EnvironmentThreadShell) =>
  useThreadBudgetView(scopeThreadRef(thread.environmentId, thread.id), budgetToWatch(thread));

export type ThreadBudgetMark =
  | { readonly kind: "stoppedAbove" }
  | { readonly kind: "near"; readonly words: string };

const STOPPED_ABOVE: ThreadBudgetMark = { kind: "stoppedAbove" };

export function useThreadBudgetMark(thread: EnvironmentThreadShell): ThreadBudgetMark | null {
  const m = useMessages();
  const view = useWatchedBudgetView(thread);
  if (budgetStopCause(thread.source)?.by === "above") return STOPPED_ABOVE;
  const words = view === null ? null : nearWords(view, m);
  return words === null ? null : { kind: "near", words };
}

export function useThreadBudgetRow(thread: EnvironmentThreadShell) {
  const m = useMessages();
  const view = useWatchedBudgetView(thread);
  if (view === null || view.near === null) return null;
  const words = budgetRowWords(view, formatMessageTimestamp, m);
  return words === null
    ? null
    : { ...words, spoken: whereItStopsWords(view, view.near, formatMessageTimestamp, m) };
}
