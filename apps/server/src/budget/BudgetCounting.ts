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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import type { MachineCost } from "./budgetMachines.ts";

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
  readonly roots: ReadonlyArray<ThreadUsageService.ThreadUsageRoot>;
  readonly isPartial: boolean;
  readonly unpricedModels: ReadonlyArray<string>;
  readonly uncounted: ReadonlyArray<ThreadBudgetUncounted>;
}

type ReadCounts = (
  asks: ReadonlyArray<BudgetCountAsk>,
) => Effect.Effect<ReadonlyMap<ThreadId, BudgetCount>, ThreadBudgetError>;

export class BudgetCounting extends Context.Service<
  BudgetCounting,
  {
    readonly readAll: ReadCounts;
    readonly readSoon: ReadCounts;
  }
>()("t3/budget/BudgetCounting") {}

export const budgetCountOf = ({
  all,
  missing,
  counted: [own, ...under],
  machines,
  roots,
}: Pick<
  ThreadUsageService.ThreadUsageTree,
  "all" | "missing" | "counted" | "machines" | "roots"
>): BudgetCount => {
  const apps = all.apps ?? [];
  const agents = under.flatMap(({ title, ...agent }) =>
    title === undefined ? [] : [{ ...agent, title }],
  );
  return {
    usedUsd: all.costUsd,
    ownUsd: own?.usedUsd ?? 0,
    agents,
    unnamedAgents: under.length - agents.length,
    apps: apps.map(({ label, usd, calls }) => ({ label, usedUsd: usd, calls })),
    machines,
    roots,
    isPartial: missing.length > 0,
    unpricedModels: [
      ...new Set([
        ...all.models.flatMap(({ model, costUsd }) => (costUsd === null ? [model] : [])),
        ...apps.flatMap(({ unpricedModels }) => unpricedModels),
      ]),
    ],
    uncounted: missing,
  };
};

export const LONGEST_WAIT = "1 second";

export const rememberingLast = Effect.fnUntraced(function* (count: ReadCounts) {
  const scope = yield* Effect.scope;
  const last = new Map<ThreadId, { readonly since: number | null; readonly count: BudgetCount }>();
  const sinceMs = ({ since }: BudgetCountAsk) => since?.epochMilliseconds ?? null;
  const readAll = Effect.fn("BudgetCounting.readAll")(function* (
    asks: ReadonlyArray<BudgetCountAsk>,
  ) {
    if (asks.length === 0) return new Map<ThreadId, BudgetCount>();
    const counts = yield* count(asks);
    for (const ask of asks) {
      const counted = counts.get(ask.threadId);
      if (counted !== undefined) last.set(ask.threadId, { since: sinceMs(ask), count: counted });
    }
    return counts;
  });
  return BudgetCounting.of({
    readAll,
    readSoon: Effect.fn("BudgetCounting.readSoon")(function* (asks) {
      const reading = yield* readAll(asks).pipe(Effect.forkIn(scope));
      const counts = yield* Fiber.join(reading).pipe(Effect.timeoutOption(LONGEST_WAIT));
      if (Option.isSome(counts)) return counts.value;
      return new Map(
        asks.flatMap((ask) => {
          const known = last.get(ask.threadId);
          return known?.since === sinceMs(ask) ? [[ask.threadId, known.count] as const] : [];
        }),
      );
    }),
  });
});

export const layer = Layer.effect(
  BudgetCounting,
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService.ThreadUsageService;
    return yield* rememberingLast((asks) =>
      usage
        .readTrees({
          costOnly: true,
          threads: asks.map(({ threadId, since }) => ({
            threadId,
            ...(since !== null && { since: DateTime.formatIso(since) }),
          })),
        })
        .pipe(
          Effect.map((trees) => new Map(trees.map((tree) => [tree.threadId, budgetCountOf(tree)]))),
          Effect.mapError(
            (cause) =>
              new ThreadBudgetError({
                reason: "failed",
                detail: "Usage could not be read.",
                cause,
              }),
          ),
        ),
    );
  }),
);
