import { useAtomValue } from "@effect/atom-react";
import {
  createThreadBudgetAtoms,
  type ThreadBudgetView,
  threadBudgetView,
} from "@t3tools/client-runtime/state/threadBudget";
import type { ScopedThreadRef, ThreadBudget } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { formatUpcomingDate, formatUpcomingTimestamp } from "../timestampFormat";
import { useEnvironments } from "./environments";
import { serverEnvironment } from "./server";

export const threadBudgets = createThreadBudgetAtoms(connectionAtomRuntime, {
  configValueAtom: serverEnvironment.configValueAtom,
});

export function useHasThreadBudgets(): boolean {
  const { environments } = useEnvironments();
  return environments.some(
    ({ connection, serverConfig }) =>
      connection.phase === "connected" &&
      serverConfig?.environment.capabilities.threadBudgets === true,
  );
}

export function useThreadBudgetView(
  ref: ScopedThreadRef,
  budget: ThreadBudget,
  options?: { readonly isSettled: boolean },
): { readonly view: ThreadBudgetView; readonly nowMs: number } {
  const amounts = useAtomValue(threadBudgets.amountsAtom(ref));
  const nowMs = useNowMinuteMs();
  return { view: threadBudgetView(budget, amounts, nowMs, options), nowMs };
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

export function useBudgetMoment(
  nowMs: number,
  { isShort = false }: { readonly isShort?: boolean } = {},
): (iso: string) => string {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (iso) =>
    isShort && Date.parse(iso) - nowMs > WEEK_MS
      ? formatUpcomingDate(iso, nowMs)
      : formatUpcomingTimestamp(iso, timestampFormat, nowMs, undefined, m);
}
