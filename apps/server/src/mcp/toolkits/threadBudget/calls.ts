import {
  OrchestratorMcpFailure,
  type ThreadBudget,
  type ThreadBudgetError,
  type ThreadBudgetErrorReason,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { dueOf } from "../../../budget/budgetPolicy.ts";
import type { ThreadBudgetBy, ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import type { UserClock } from "../../../userClock/UserClock.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { budgetOnUsersClock, isSaidElsewhere } from "./answerTimes.ts";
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

export const budgetRefusedElsewhere = (error: ThreadBudgetError) => {
  const { code, message } = budgetRefused(error);
  const { dueAbove } = error;
  return new OrchestratorMcpFailure({ code, message, ...(dueAbove && { dueAbove }) });
};

const startRefused = (error: ThreadBudgetError) =>
  new OrchestratorMcpFailure({
    code: budgetRefused(error).code,
    message: `${error.detail} Nothing was started.`,
  });

type StartedAt = "here" | "linked";

interface AskedBudget {
  readonly usd?: number | undefined;
  readonly due?: string | undefined;
  readonly clientRequestId?: string | undefined;
}

const MAYBE_STARTED_BEFORE =
  " An earlier call with this clientRequestId may have started it, though: look there with t3_thread_list before you start it again.";

export interface BudgetServices {
  readonly budgets: ThreadBudgets["Service"];
  readonly clock: UserClock["Service"];
}

export type BudgetCaller = Extract<ThreadBudgetBy, { readonly type: "agent" }>;

const budgetCaller = (scope: McpInvocationScope): BudgetCaller | undefined => {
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
  { budgets, clock }: BudgetServices,
  scope: McpInvocationScope,
  asked: AskedBudget,
  startedAt: StartedAt = "here",
): Effect.fn.Return<ThreadBudget | undefined, OrchestratorMcpFailure> {
  const before =
    startedAt === "linked" && asked.clientRequestId !== undefined ? MAYBE_STARTED_BEFORE : "";
  const refused = ({ code, message }: OrchestratorMcpFailure) =>
    new OrchestratorMcpFailure({ code, message: `${message}${before}` });
  const dueAt = yield* parseOptionalDue(clock, asked.due).pipe(Effect.mapError(refused));
  if (asked.usd === undefined && dueAt === undefined) return undefined;
  const by = yield* requireBudgetCaller(scope);
  return yield* budgets
    .first(by, {
      parentThreadId: by.threadId,
      ...(asked.usd === undefined ? {} : { usd: asked.usd }),
      ...(dueAt === undefined ? {} : { dueAt }),
    })
    .pipe(Effect.mapError((error) => refused(startRefused(error))));
});

export const sentDue = (dueAt: DateTime.Utc | null | undefined) =>
  dueAt == null ? {} : { due: DateTime.formatIso(dueAt) };

const amountsNow = (budgets: ThreadBudgets["Service"], { id }: ThreadBudget) =>
  Stream.runHead(budgets.changes).pipe(
    Effect.map((snapshot) =>
      Option.getOrUndefined(snapshot)?.budgets.find(({ budgetId }) => budgetId === id),
    ),
  );

export const threadDetailBudget = Effect.fn("threadBudget.threadDetailBudget")(function* (
  { budgets, clock }: BudgetServices,
  scope: McpInvocationScope,
  budget: ThreadBudget | null | undefined,
) {
  if (budget == null) return undefined;
  const now = yield* amountsNow(budgets, budget);
  const dueAt = dueOf(budget);
  const detail = {
    usd: budget.usd,
    usedUsd: Math.max(budget.usedUsd, now?.usedUsd ?? 0),
    ...(now?.stopUsd == null ? {} : { stopUsd: now.stopUsd }),
    dueAt: dueAt && DateTime.formatIso(dueAt),
    hard: budget.hard,
    startedAt: DateTime.formatIso(budget.startedAt),
  };
  return isSaidElsewhere(scope) ? detail : yield* budgetOnUsersClock(clock, detail);
});
