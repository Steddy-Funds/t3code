import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createThreadBudgetAtoms,
  nearWords,
  stopReason,
  stopReasonWords,
  type ThreadBudgetView,
  threadBudgetStopped,
  threadBudgetView,
} from "@t3tools/client-runtime/state/threadBudget";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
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
import { useDeadlinePassed, useNowMinuteMs } from "../lib/clock";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

export const threadBudgets = createThreadBudgetAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
});

const NOT_SHOWN = Atom.make(false);
const NO_AMOUNTS = Atom.make<ThreadBudgetAmounts | null>(null);
const NO_SHELL = Atom.make<EnvironmentThreadShell | null>(null);
const NO_OWNERS: ReadonlyMap<string, ThreadId> = new Map();

const RUNNING_STATUSES: ReadonlySet<ThreadListStatus> = new Set([
  "approval",
  "input",
  "action",
  "request",
  "preparing",
  "working",
  "waiting",
]);
const STATUSES_A_STOP_REPLACES: ReadonlySet<ThreadListStatus> = new Set([
  "ready",
  "waiting",
  "paused",
  "checking",
]);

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
): ThreadBudgetView | null {
  const wanted = ref !== null && budget != null ? { ref, budget } : null;
  const shown = useAtomValue(
    wanted === null ? NOT_SHOWN : threadBudgets.shownAtom(wanted.ref.environmentId),
  );
  const amounts = useAtomValue(
    wanted !== null && shown ? threadBudgets.amountsAtom(wanted.ref) : NO_AMOUNTS,
  );
  const dueAt = wanted?.budget.dueAt ?? null;
  const nowMs = useServerNowMs(wanted?.ref.environmentId ?? null, {
    live: shown && dueAt !== null,
    turnsAt: dueAt,
  });
  return shown && wanted !== null ? threadBudgetView(wanted.budget, amounts, nowMs) : null;
}

export function useBudgetedThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): { readonly thread: ScopedThreadRef; readonly budget: ThreadBudget } | null {
  const thread =
    environmentId === null || threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const budget = useAtomValue(
    thread === null ? NO_SHELL : environmentThreadShells.threadShellAtom(thread),
    (shell) => shell?.source.budget ?? null,
  );
  const shown = useAtomValue(
    environmentId === null ? NOT_SHOWN : threadBudgets.shownAtom(environmentId),
  );
  return thread !== null && budget !== null && shown ? { thread, budget } : null;
}

export type ThreadBudgetMark =
  | { readonly kind: "stopped"; readonly words: string; readonly takesStatus: boolean }
  | { readonly kind: "stoppedAbove" }
  | { readonly kind: "near"; readonly words: string };

export function useThreadBudgetMark(
  thread: EnvironmentThreadShell,
  status: ThreadListStatus,
): ThreadBudgetMark | null {
  const m = useMessages();
  const { source } = thread;
  const stopped =
    thread.settledOverride === "settled"
      ? null
      : threadBudgetStopped(thread.environmentId, source, NO_OWNERS);
  const isRunning = RUNNING_STATUSES.has(status);
  const ref =
    source.budget != null && (isRunning || stopped?.by === "own")
      ? scopeThreadRef(thread.environmentId, thread.id)
      : null;
  const view = useThreadBudgetView(ref, source.budget);
  if (stopped?.by === "above") return { kind: "stoppedAbove" };
  if (view === null) return null;
  if (stopped !== null) {
    return {
      kind: "stopped",
      words: stopReasonWords(stopReason(view), m),
      takesStatus: STATUSES_A_STOP_REPLACES.has(status),
    };
  }
  const words = nearWords(view, m);
  return words === null ? null : { kind: "near", words };
}
