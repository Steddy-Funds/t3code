import type { EnvironmentId, ThreadBudgetId, ThreadBudgetLinkedMachine } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { machinesAfter } from "./budgetLines.ts";

export const SILENT_AFTER_MS = 60_000;

export interface MachineCosts {
  readonly machines: ReadonlyArray<ThreadBudgetLinkedMachine>;
  readonly silentUsd: number;
}

interface Known {
  readonly usedUsd: number | null;
  readonly silentSinceMs: number | null;
}

export class BudgetMachineCosts extends Context.Service<
  BudgetMachineCosts,
  {
    readonly of: (
      budgetId: ThreadBudgetId,
      stored: ReadonlyArray<ThreadBudgetLinkedMachine>,
    ) => Effect.Effect<MachineCosts>;
    readonly answered: (
      budgetId: ThreadBudgetId,
      environmentId: EnvironmentId,
      usedUsd: number,
    ) => Effect.Effect<void>;
    readonly silent: (
      budgetId: ThreadBudgetId,
      environmentId: EnvironmentId,
    ) => Effect.Effect<void>;
  }
>()("t3/budget/BudgetMachineCosts") {}

export const make = Effect.sync(() => {
  const known = new Map<ThreadBudgetId, Map<EnvironmentId, Known>>();
  const update = (
    budgetId: ThreadBudgetId,
    environmentId: EnvironmentId,
    next: (before: Known | undefined) => Known,
  ) => {
    const machines = known.get(budgetId) ?? new Map<EnvironmentId, Known>();
    known.set(budgetId, machines);
    machines.set(environmentId, next(machines.get(environmentId)));
  };
  return BudgetMachineCosts.of({
    of: Effect.fn("BudgetMachineCosts.of")(function* (budgetId, stored) {
      const nowMs = yield* Clock.currentTimeMillis;
      const here = [...(known.get(budgetId) ?? [])];
      const machines = machinesAfter(
        stored,
        here.flatMap(([environmentId, { usedUsd }]) =>
          usedUsd === null ? [] : [{ environmentId, usedUsd }],
        ),
      );
      const isSilent = new Set(
        here.flatMap(([environmentId, { silentSinceMs }]) =>
          silentSinceMs !== null && nowMs - silentSinceMs >= SILENT_AFTER_MS ? [environmentId] : [],
        ),
      );
      return {
        machines,
        silentUsd: machines.reduce(
          (sum, { environmentId, usedUsd }) => (isSilent.has(environmentId) ? sum + usedUsd : sum),
          0,
        ),
      };
    }),
    answered: Effect.fn("BudgetMachineCosts.answered")((budgetId, environmentId, usedUsd) =>
      Effect.sync(() =>
        update(budgetId, environmentId, (before) => ({
          usedUsd: Math.max(before?.usedUsd ?? 0, usedUsd),
          silentSinceMs: null,
        })),
      ),
    ),
    silent: Effect.fn("BudgetMachineCosts.silent")(function* (budgetId, environmentId) {
      const nowMs = yield* Clock.currentTimeMillis;
      update(budgetId, environmentId, (before) => ({
        usedUsd: before?.usedUsd ?? null,
        silentSinceMs: before?.silentSinceMs ?? nowMs,
      }));
    }),
  });
});

export const layer = Layer.effect(BudgetMachineCosts, make);
