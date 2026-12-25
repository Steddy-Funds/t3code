import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as AppKeys from "../appKeys/AppKeys.ts";
import { sameTime } from "./budgetPolicy.ts";
import { type BudgetOver, stopsByThread, type ThreadStop } from "./budgetSets.ts";

export class BudgetAppKeys extends Context.Service<
  BudgetAppKeys,
  { readonly sync: (overs: ReadonlyArray<BudgetOver>) => Effect.Effect<void> }
>()("t3/budget/BudgetAppKeys") {}

export const layerNone = Layer.succeed(BudgetAppKeys, {
  sync: Effect.fn("BudgetAppKeys.sync")(() => Effect.void),
});

const NO_STOP: ThreadStop = { stopUsd: null, stopAt: null };

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appKeys = yield* AppKeys.AppKeys;
  const given = new Map<ThreadId, ThreadStop>();

  const threadsWithKeys = sql<{
    readonly thread_id: string;
    readonly some_limited: number;
    readonly all_limited: number;
  }>`
    SELECT thread_id,
      MAX(budget_cap_usd IS NOT NULL OR stop_at IS NOT NULL) AS some_limited,
      MIN(budget_cap_usd IS NOT NULL OR stop_at IS NOT NULL) AS all_limited
    FROM thread_app_keys GROUP BY thread_id
  `;

  return BudgetAppKeys.of({
    sync: Effect.fn("BudgetAppKeys.sync")(
      function* (overs) {
        const stops = stopsByThread(overs);
        const keyed = yield* threadsWithKeys;
        const isNewKeyIn = new Set(
          keyed.flatMap((row) => (row.all_limited === 1 ? [] : [ThreadId.make(row.thread_id)])),
        );
        for (const [threadId, stop] of stops) {
          const before = given.get(threadId) ?? NO_STOP;
          const isSame = before.stopUsd === stop.stopUsd && sameTime(before.stopAt, stop.stopAt);
          if (isSame && !isNewKeyIn.has(threadId)) continue;
          yield* appKeys.setLimits(threadId, stop);
          given.set(threadId, stop);
        }
        const limited = keyed.flatMap((row) =>
          row.some_limited === 1 ? [ThreadId.make(row.thread_id)] : [],
        );
        for (const threadId of new Set([...given.keys(), ...limited])) {
          if (stops.has(threadId)) continue;
          yield* appKeys.setLimits(threadId, NO_STOP);
          given.delete(threadId);
        }
      },
      Effect.catchCause((cause) => Effect.logWarning("thread-budget.keys-not-limited", { cause })),
    ),
  });
});

export const layer = Layer.effect(BudgetAppKeys, make);
