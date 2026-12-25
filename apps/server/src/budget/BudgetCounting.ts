import {
  type ThreadBudgetAgent,
  ThreadBudgetError,
  type ThreadBudgetUncounted,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadUsageService from "../usage/ThreadUsageService.ts";

export interface BudgetCountAsk {
  readonly threadId: ThreadId;
  readonly since: DateTime.Utc | null;
}

export type CountedAgent = Pick<
  ThreadBudgetAgent,
  "environmentId" | "threadId" | "title" | "usedUsd"
>;

export interface BudgetCount {
  readonly usedUsd: number;
  readonly ownUsd: number;
  readonly threads: number;
  readonly isPartial: boolean;
  readonly agents: ReadonlyArray<CountedAgent>;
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

export const layer = Layer.effect(
  BudgetCounting,
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService.ThreadUsageService;
    const readAll = Effect.fn("BudgetCounting.readAll")(function* (
      asks: ReadonlyArray<BudgetCountAsk>,
    ) {
      const bySince = Map.groupBy(asks, ({ since }) =>
        since === null ? undefined : DateTime.formatIso(since),
      );
      const reads = yield* Effect.forEach(
        bySince,
        ([since, group]) =>
          usage.readTrees({
            threadIds: group.map(({ threadId }) => threadId),
            ...(since !== undefined && { since }),
          }),
        { concurrency: 2 },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadBudgetError({ reason: "failed", detail: "Usage could not be read.", cause }),
        ),
      );
      return new Map(
        reads.flat().map((entry): readonly [ThreadId, BudgetCount] => {
          const { threadId, thread, tree, launched, launchedPartial, largest, uncounted } = entry;
          const models = [...tree.models, ...(launched?.models ?? [])];
          return [
            threadId,
            {
              usedUsd: tree.costUsd + (launched?.costUsd ?? 0),
              ownUsd: thread.costUsd,
              threads: tree.threads + (launched?.threads ?? 0),
              isPartial: launchedPartial || uncounted.length > 0,
              agents: largest
                .filter((one) => one.threadId !== threadId)
                .map(({ costUsd, ...one }) => ({ ...one, usedUsd: costUsd })),
              unpricedModels: [
                ...new Set(
                  models.flatMap(({ model, costUsd }) => (costUsd === null ? [model] : [])),
                ),
              ],
              uncounted: uncounted.map(({ environmentId, label }) => ({ environmentId, label })),
            },
          ];
        }),
      );
    });
    return BudgetCounting.of({ readAll });
  }),
);
