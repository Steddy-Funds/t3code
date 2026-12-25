import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadBudgets from "../budget/ThreadBudgets.ts";
import { handlerGroup } from "./handlerGroup.ts";

type ThreadBudgetMethod =
  | typeof WS_METHODS.threadBudgetRead
  | typeof WS_METHODS.threadBudgetSet
  | typeof WS_METHODS.threadBudgetClear
  | typeof WS_METHODS.threadBudgetGoOn
  | typeof WS_METHODS.subscribeThreadBudgets;

const user: ThreadBudgets.ThreadBudgetBy = { type: "user" };

export const threadBudgetHandlers = Effect.fn("ws.threadBudgetHandlers")(function* () {
  const budgets = yield* ThreadBudgets.ThreadBudgets;
  return handlerGroup<ThreadBudgetMethod>()({
    [WS_METHODS.threadBudgetRead]: ({ threadId }) => budgets.read(threadId),
    [WS_METHODS.threadBudgetSet]: (input) => budgets.set(user, input).pipe(Effect.asVoid),
    [WS_METHODS.threadBudgetClear]: ({ threadId }) =>
      budgets.set(user, { threadId, usd: null, dueAt: null }).pipe(Effect.asVoid),
    [WS_METHODS.threadBudgetGoOn]: ({ to, ...input }) =>
      budgets.goOn(user, { ...input, ...to }).pipe(Effect.asVoid),
    [WS_METHODS.subscribeThreadBudgets]: () => budgets.changes,
  });
});
