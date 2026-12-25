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
import { formatUpcomingTimestamp } from "../timestampFormat";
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

export function useBudgetMoment(nowMs: number): (iso: string) => string {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (iso) => formatUpcomingTimestamp(iso, timestampFormat, nowMs, undefined, m);
}
