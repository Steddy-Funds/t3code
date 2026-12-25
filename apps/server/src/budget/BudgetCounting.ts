import {
  type EnvironmentId,
  type ThreadBudgetApp,
  ThreadBudgetError,
  type ThreadBudgetUncounted,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import type { LinkedCount, MachineCost } from "./budgetMachines.ts";

export interface BudgetCountAsk {
  readonly threadId: ThreadId;
  readonly since: DateTime.Utc | null;
}

export interface CountedAgent {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly usedUsd: number;
  readonly isSettled: boolean;
}

export interface BudgetCount {
  readonly usedUsd: number;
  readonly ownUsd: number;
  readonly agents: ReadonlyArray<CountedAgent>;
  readonly unnamedAgents: number;
  readonly apps: ReadonlyArray<ThreadBudgetApp>;
  readonly machines: ReadonlyArray<MachineCost>;
  readonly there: LinkedCount;
  readonly isPartial: boolean;
  readonly unpricedModels: ReadonlyArray<string>;
  readonly uncounted: ReadonlyArray<ThreadBudgetUncounted>;
}

export class BudgetCounting extends Context.Service<
  BudgetCounting,
  {
    readonly readAll: (
      asks: ReadonlyArray<BudgetCountAsk>,
    ) => Effect.Effect<ReadonlyMap<ThreadId, BudgetCount>, ThreadBudgetError>;
  }
>()("t3/budget/BudgetCounting") {}

export const budgetCountOf = ({
  tree,
  launched,
  launchedPartial,
  uncounted,
  counted: [own, ...under],
  machines,
  roots,
  missing,
}: ThreadUsageService.ThreadUsageTree): BudgetCount => {
  const scopes = launched === null ? [tree] : [tree, launched];
  const apps = ThreadUsageService.appsByLabel(scopes.flatMap((scope) => scope.apps ?? []));
  const agents = under.flatMap(({ title, ...agent }) =>
    title === undefined ? [] : [{ ...agent, title }],
  );
  return {
    usedUsd: scopes.reduce((sum, { costUsd }) => sum + costUsd, 0),
    ownUsd: own?.usedUsd ?? 0,
    agents,
    unnamedAgents: under.length - agents.length,
    apps: apps.map(({ label, usd, calls }) => ({ label, usedUsd: usd, calls })),
    machines,
    there: { roots, silent: missing.map(({ environmentId }) => environmentId) },
    isPartial: launchedPartial || uncounted.length > 0,
    unpricedModels: [
      ...new Set([
        ...scopes.flatMap(({ models }) =>
          models.flatMap(({ model, costUsd }) => (costUsd === null ? [model] : [])),
        ),
        ...apps.flatMap(({ unpricedModels }) => unpricedModels),
      ]),
    ],
    uncounted: uncounted.map(({ environmentId, label }) => ({ environmentId, label })),
  };
};

export const layer = Layer.effect(
  BudgetCounting,
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService.ThreadUsageService;
    return BudgetCounting.of({
      readAll: Effect.fn("BudgetCounting.readAll")(function* (asks) {
        if (asks.length === 0) return new Map();
        const trees = yield* usage
          .readTrees({
            threads: asks.map(({ threadId, since }) => ({
              threadId,
              ...(since !== null && { since: DateTime.formatIso(since) }),
            })),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ThreadBudgetError({
                  reason: "failed",
                  detail: "Usage could not be read.",
                  cause,
                }),
            ),
          );
        return new Map(trees.map((tree) => [tree.threadId, budgetCountOf(tree)]));
      }),
    });
  }),
);
