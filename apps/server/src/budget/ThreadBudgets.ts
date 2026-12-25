import {
  type EnvironmentId,
  type ThreadBudget,
  ThreadBudgetError,
  type ThreadBudgetGoOnInput,
  type ThreadBudgetRead,
  type ThreadBudgetSetInput,
  type ThreadBudgetsSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export type ThreadBudgetBy =
  | { readonly type: "user" }
  | {
      readonly type: "agent";
      readonly threadId: ThreadId;
      readonly environmentId?: EnvironmentId;
      readonly linkSessionId?: string;
    };

export type ThreadBudgetSet = ThreadBudgetSetInput;

export interface ThreadBudgetFirst extends Omit<ThreadBudgetSetInput, "threadId"> {
  readonly parentThreadId: ThreadId;
}

export interface ThreadBudgetGoOn {
  readonly threadId: ThreadId;
  readonly budgetId?: ThreadBudgetGoOnInput["budgetId"];
  readonly usd?: number;
  readonly at?: NonNullable<ThreadBudgetGoOnInput["to"]["at"]>;
}

export class ThreadBudgets extends Context.Service<
  ThreadBudgets,
  {
    readonly read: (threadId: ThreadId) => Effect.Effect<ThreadBudgetRead, ThreadBudgetError>;
    readonly set: (
      by: ThreadBudgetBy,
      input: ThreadBudgetSet,
    ) => Effect.Effect<ThreadBudgetRead, ThreadBudgetError>;
    readonly first: (
      by: ThreadBudgetBy,
      input: ThreadBudgetFirst,
    ) => Effect.Effect<ThreadBudget, ThreadBudgetError>;
    readonly goOn: (
      by: ThreadBudgetBy,
      input: ThreadBudgetGoOn,
    ) => Effect.Effect<ThreadBudgetRead, ThreadBudgetError>;
    readonly changes: Stream.Stream<ThreadBudgetsSnapshot>;
  }
>()("t3/budget/ThreadBudgets") {}

const notServed = Effect.fn("ThreadBudgets.notServed")(function* () {
  return yield* new ThreadBudgetError({
    reason: "notServed",
    detail: "This server does not keep thread budgets yet.",
  });
});

export const layerNone = Layer.succeed(ThreadBudgets, {
  read: notServed,
  set: notServed,
  first: notServed,
  goOn: notServed,
  changes: Stream.empty,
});
