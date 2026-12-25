import { ThreadBudgetError, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { handlerGroup } from "./handlerGroup.ts";

type ThreadBudgetMethod =
  | typeof WS_METHODS.threadBudgetRead
  | typeof WS_METHODS.threadBudgetSet
  | typeof WS_METHODS.threadBudgetClear
  | typeof WS_METHODS.threadBudgetGoOn
  | typeof WS_METHODS.subscribeThreadBudgets;

const notServed = () =>
  Effect.fail(
    new ThreadBudgetError({
      reason: "notServed",
      detail: "This server does not keep thread budgets yet.",
    }),
  );

export const threadBudgetHandlers = handlerGroup<ThreadBudgetMethod>()({
  [WS_METHODS.threadBudgetRead]: notServed,
  [WS_METHODS.threadBudgetSet]: notServed,
  [WS_METHODS.threadBudgetClear]: notServed,
  [WS_METHODS.threadBudgetGoOn]: notServed,
  [WS_METHODS.subscribeThreadBudgets]: () => Stream.empty,
});
