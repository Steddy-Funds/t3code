import { createTokenBurnRateAtoms } from "@t3tools/client-runtime/state/tokenBurnRates";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

export const tokenBurnRates = createTokenBurnRateAtoms(connectionAtomRuntime, {
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  childThreadsByParentAtom: environmentThreadShells.childThreadsByParentAtom,
});

/** Tokens per minute across a thread's agent tree, averaged over five minutes; 0 when idle. */
export function useTreeBurnRate(ref: ScopedThreadRef): number {
  return useAtomValue(tokenBurnRates.treeRateAtom(threadKey(ref)));
}

/** Tokens per minute across every thread in every connected environment; 0 when idle. */
export function useTotalBurnRate(): number {
  return useAtomValue(tokenBurnRates.totalRateAtom);
}

const NO_BURN_RATES: ReadonlyMap<string, number> = new Map();
const NO_BURN_RATES_ATOM = Atom.make<ReadonlyMap<string, number>>(NO_BURN_RATES);

/** Reads rolled-up tree rates only when Burn sort is active so Recent sort ignores minute ticks. */
export function useWorkingShelfBurnRates(enabled: boolean): ReadonlyMap<string, number> {
  return useAtomValue(enabled ? tokenBurnRates.treeRatesAtom : NO_BURN_RATES_ATOM);
}

/** Tokens per minute across one environment when filtered, else every connected environment. */
export function useScopeBurnRate(environmentId: EnvironmentId | null): number {
  return useAtomValue(
    environmentId === null
      ? tokenBurnRates.totalRateAtom
      : tokenBurnRates.environmentRateAtom(environmentId),
  );
}

/** Tokens per minute across one machine's threads; 0 when idle. */
export function useEnvironmentBurnRate(environmentId: EnvironmentId): number {
  return useAtomValue(tokenBurnRates.environmentRateAtom(environmentId));
}

/** Tokens per minute across these threads alone; 0 when idle. */
export function useThreadsBurnRate(
  environmentId: EnvironmentId,
  threadIds: ReadonlyArray<ThreadId>,
): number {
  return useAtomValue(tokenBurnRates.ownRatesAtom, (rates) =>
    threadIds.reduce(
      (total, threadId) => total + (rates.get(threadKey({ environmentId, threadId })) ?? 0),
      0,
    ),
  );
}
