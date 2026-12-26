import {
  EnvironmentId,
  type ThreadBudget,
  ThreadBudgetError,
  ThreadBudgetId,
  type ThreadBudgetRead,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  type ThreadBudgetBy,
  type ThreadBudgetFirst,
  type ThreadBudgetGoOn,
  ThreadBudgets,
  type ThreadBudgetSet,
} from "../../../budget/ThreadBudgets.ts";

type BudgetCall =
  | { readonly method: "set"; readonly by: ThreadBudgetBy; readonly input: ThreadBudgetSet }
  | { readonly method: "first"; readonly by: ThreadBudgetBy; readonly input: ThreadBudgetFirst }
  | { readonly method: "goOn"; readonly by: ThreadBudgetBy; readonly input: ThreadBudgetGoOn };

const startedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const emptyBudgetRead = (threadId: ThreadId): ThreadBudgetRead => ({
  threadId,
  budget: null,
  nearestAbove: null,
  ownUsd: 0,
  agents: [],
  rest: { agents: 0, usedUsd: 0 },
  apps: [],
  unpricedModels: [],
  uncounted: [],
});

export const budgetAgent = (
  threadId: ThreadId,
  usedUsd: number,
  environmentId = EnvironmentId.make("environment"),
): ThreadBudgetRead["agents"][number] => ({
  environmentId,
  threadId,
  title: `Agent ${threadId}`,
  usedUsd,
  usd: null,
  dueAt: null,
  isStopped: false,
  isSettled: false,
});

export const budgetReading = (
  threadId: ThreadId,
  { leftUsd }: { readonly leftUsd: number },
): NonNullable<ThreadBudgetRead["budget"]> => ({
  threadId,
  budgetId: ThreadBudgetId.make(`budget:${threadId}`),
  environmentId: EnvironmentId.make("environment"),
  title: `Agent ${threadId}`,
  startedAt,
  usedUsd: 100 - leftUsd,
  usedIsPartial: false,
  usd: 80,
  stopUsd: 100,
  leftUsd,
  dueAt: null,
  stopAt: null,
  hard: false,
  isStopped: false,
});

export const recordingBudgets = (
  options: {
    readonly refuse?: (
      call: BudgetCall,
    ) => ThreadBudgetError | ThreadBudgetError["reason"] | undefined;
    readonly read?: (threadId: ThreadId) => ThreadBudgetRead;
  } = {},
) => {
  const calls: Array<BudgetCall> = [];
  const read = options.read ?? emptyBudgetRead;
  const record = <A>(call: BudgetCall, answer: () => A) =>
    Effect.suspend(() => {
      calls.push(call);
      const refused = options.refuse?.(call);
      if (refused === undefined) return Effect.succeed(answer());
      return Effect.fail(
        typeof refused === "string"
          ? new ThreadBudgetError({ reason: refused, detail: "Only $4.20 is left above." })
          : refused,
      );
    });
  const layer = Layer.succeed(ThreadBudgets, {
    read: (threadId) => Effect.sync(() => read(threadId)),
    set: (by, input) => record({ method: "set", by, input }, () => read(input.threadId)),
    first: (by, input) =>
      record({ method: "first", by, input }, (): ThreadBudget => ({
        id: ThreadBudgetId.make(`budget:${calls.length}`),
        startedAt,
        changedAt: startedAt,
        offsetUsd: 0,
        usd: input.usd ?? null,
        dueAt: input.dueAt ?? null,
        hard: input.hard ?? false,
        wentOnTo: {},
        usedUsd: 0,
        warnedPercent: { usd: 0, due: 0 },
        linked: [],
      })),
    goOn: (by, input) => record({ method: "goOn", by, input }, () => read(input.threadId)),
    changes: Stream.empty,
  });
  return { calls, layer };
};
