import {
  OrchestratorMcpFailure,
  type ThreadBudget,
  type ThreadBudgetError,
  type ThreadBudgetErrorReason,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ThreadBudgetBy, ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { parseOptionalDue } from "./due.ts";

const failureCodes: Partial<Record<ThreadBudgetErrorReason, OrchestratorMcpFailure["code"]>> = {
  threadNotFound: "thread_not_found",
  notAllowed: "capability_denied",
  failed: "orchestration_error",
};

export const budgetRefused = (error: ThreadBudgetError) =>
  new OrchestratorMcpFailure({
    code: (error.reason && failureCodes[error.reason]) ?? "invalid_request",
    message: error.detail,
  });

const startRefused = (error: ThreadBudgetError) =>
  new OrchestratorMcpFailure({
    code: budgetRefused(error).code,
    message: `${error.detail} Nothing was started.`,
  });

export type BudgetCaller = Extract<ThreadBudgetBy, { readonly type: "agent" }>;

export const budgetCaller = (scope: McpInvocationScope): BudgetCaller | undefined => {
  if (scope.thread !== undefined) return { type: "agent", threadId: scope.thread.threadId };
  const { client } = scope;
  const sender = client?.linked === true ? client.senderThread : undefined;
  return client === undefined ||
    sender === undefined ||
    sender.environmentId === scope.environmentId
    ? undefined
    : {
        type: "agent",
        threadId: sender.threadId,
        environmentId: sender.environmentId,
        linkSessionId: client.sessionId,
      };
};

export const requireBudgetCaller = (scope: McpInvocationScope) => {
  const by = budgetCaller(scope);
  return by === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "thread_credential_required",
          message:
            "Only an agent working in a thread can give a budget. Leave it out, and the user sets one in T3 Code. Nothing was done.",
        }),
      )
    : Effect.succeed(by);
};

export const firstBudget = Effect.fn("threadBudget.firstBudget")(function* (
  budgets: ThreadBudgets["Service"],
  scope: McpInvocationScope,
  asked: { readonly usd?: number | undefined; readonly due?: string | undefined },
): Effect.fn.Return<ThreadBudget | undefined, OrchestratorMcpFailure> {
  const dueAt = yield* parseOptionalDue(asked.due);
  if (asked.usd === undefined && dueAt === undefined) return undefined;
  const by = yield* requireBudgetCaller(scope);
  return yield* budgets
    .first(by, {
      parentThreadId: by.threadId,
      ...(asked.usd === undefined ? {} : { usd: asked.usd }),
      ...(dueAt === undefined ? {} : { dueAt }),
    })
    .pipe(Effect.mapError(startRefused));
});
