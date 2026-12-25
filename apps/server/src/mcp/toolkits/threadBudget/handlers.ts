import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type ThreadBudgetError,
  type ThreadBudgetRead,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { usdText } from "../../../budget/budgetText.ts";
import { ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import { fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, readCaller } from "../../threadAccess.ts";
import { budgetRefused, requireBudgetCaller } from "./calls.ts";
import { parseOptionalDue } from "./due.ts";
import { ThreadBudgetToolkit, type ThreadBudgetToolInput } from "./tools.ts";

const DEAREST_AGENTS = 10;

type Input = Omit<ThreadBudgetToolInput, "environmentId">;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const titledOnlyIn =
  (environmentId: EnvironmentId) =>
  <T extends { readonly environmentId: EnvironmentId; readonly title: string }>(thread: T): T =>
    thread.environmentId === environmentId ? thread : { ...thread, title: "" };

const answer = Effect.fn("threadBudget.answer")(function* (caller: Caller, read: ThreadBudgetRead) {
  const visible =
    fencingLinkOrigin(caller) === undefined
      ? <T>(thread: T) => thread
      : titledOnlyIn(caller.scope.environmentId);
  const dearest = read.agents.toSorted((left, right) => right.usedUsd - left.usedUsd);
  const others = dearest.slice(DEAREST_AGENTS);
  return {
    ...read,
    nearestAbove: read.nearestAbove && visible(read.nearestAbove),
    agents: dearest.slice(0, DEAREST_AGENTS).map((agent) => visible(agent)),
    rest: {
      agents: read.rest.agents + others.length,
      usedUsd: others.reduce((sum, { usedUsd }) => sum + usedUsd, read.rest.usedUsd),
    },
    now: DateTime.formatIso(yield* DateTime.now),
  };
});

const leftOf = (budget: ThreadBudgetRead["budget"]) => budget?.leftUsd ?? Infinity;

const targetOf = (caller: Caller, input: Input) => {
  const threadId = input.threadId ?? caller.scope.thread?.threadId;
  return threadId === undefined
    ? Effect.fail(invalid("Pass threadId: this client has no thread of its own here."))
    : Effect.succeed(threadId);
};

const answered = <R>(
  caller: Caller,
  result: Effect.Effect<ThreadBudgetRead, ThreadBudgetError, R>,
) =>
  result.pipe(
    Effect.mapError(budgetRefused),
    Effect.flatMap((read) => answer(caller, read)),
  );

export const layer = McpToolAccess.toLayer(
  ThreadBudgetToolkit,
  Effect.gen(function* () {
    const budgets = yield* ThreadBudgets;

    const read = Effect.fn("threadBudget.read")(function* (input: Input) {
      const caller = yield* readCaller();
      return yield* answered(caller, budgets.read(yield* targetOf(caller, input)));
    });

    const change = Effect.fn("threadBudget.change")(function* (input: Input) {
      const caller = yield* readCaller();
      const by = yield* requireBudgetCaller(caller.scope);
      const threadId = yield* targetOf(caller, input);
      const at = yield* parseOptionalDue(input.due);
      const { usd, hard } = input;
      if (input.action === "go_on")
        return yield* answered(
          caller,
          budgets.goOn(by, {
            threadId,
            ...(usd !== undefined && { usd }),
            ...(at !== undefined && { at }),
          }),
        );
      const removes = new Set(input.remove);
      if ((removes.has("usd") && usd !== undefined) || (removes.has("due") && at !== undefined))
        return yield* invalid("Pass a value or remove it, not both. Nothing was changed.");
      return yield* answered(
        caller,
        budgets.set(by, {
          threadId,
          ...(usd !== undefined && { usd }),
          ...(removes.has("usd") && { usd: null }),
          ...(at !== undefined && { dueAt: at }),
          ...(removes.has("due") && { dueAt: null }),
          ...(hard !== undefined && { hard }),
        }),
      );
    });

    const fitsHere = Effect.fn("threadBudget.fitsHere")(function* (input: Input) {
      if (input.action === "read") return;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const by = yield* requireBudgetCaller(scope);
      const dueAt = yield* parseOptionalDue(input.due);
      if (dueAt !== undefined)
        yield* budgets
          .first(by, { parentThreadId: by.threadId, dueAt })
          .pipe(Effect.mapError(budgetRefused));
      if (input.usd === undefined) return;
      const { budget, nearestAbove, agents } = yield* budgets
        .read(by.threadId)
        .pipe(Effect.mapError(budgetRefused));
      const roomUsd = Math.max(0, Math.min(leftOf(budget), leftOf(nearestAbove)));
      const usedUsd = agents.find(({ threadId }) => threadId === input.threadId)?.usedUsd ?? 0;
      if (input.usd - usedUsd > roomUsd)
        return yield* invalid(
          `The budget above has ${usdText(roomUsd)} left, so this can go up to ${usdText(usedUsd + roomUsd)}. Nothing was changed.`,
        );
    });

    return {
      t3_thread_budget: McpToolAccess.beforeForwarding(
        McpToolAccess.either(
          (input: Input) => input.action === "read",
          McpToolAccess.reads(read),
          McpToolAccess.writesThreads((input) => [input.threadId], change),
        ),
        fitsHere,
      ),
    };
  }),
);
