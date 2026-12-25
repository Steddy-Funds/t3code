import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type ThreadBudgetError,
  type ThreadBudgetRead,
  type ThreadBudgetReading,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import { UserClock } from "../../../userClock/UserClock.ts";
import { fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, readCaller } from "../../threadAccess.ts";
import { isSaidElsewhere, onUsersClock, refusalOnUsersClock } from "./answerTimes.ts";
import { budgetRefused, budgetRefusedElsewhere, requireBudgetCaller } from "./calls.ts";
import { parseOptionalDue } from "./due.ts";
import { linkedBudget } from "./linkedBudget.ts";
import {
  type ThreadBudgetAnswer,
  ThreadBudgetToolkit,
  type ThreadBudgetToolInput,
} from "./tools.ts";

const DEAREST_AGENTS = 10;

type Input = Omit<ThreadBudgetToolInput, "environmentId">;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const titledOnlyIn =
  (environmentId: EnvironmentId) =>
  <T extends { readonly environmentId: EnvironmentId; readonly title: string }>(thread: T): T =>
    thread.environmentId === environmentId ? thread : { ...thread, title: "" };

const isoTimes = (reading: ThreadBudgetReading) => ({
  ...reading,
  startedAt: DateTime.formatIso(reading.startedAt),
  dueAt: reading.dueAt && DateTime.formatIso(reading.dueAt),
  stopAt: reading.stopAt && DateTime.formatIso(reading.stopAt),
});

const answer = Effect.fn("threadBudget.answer")(function* (
  clock: UserClock["Service"],
  caller: Caller,
  read: ThreadBudgetRead,
) {
  const isFenced = fencingLinkOrigin(caller) !== undefined;
  const visible = isFenced ? titledOnlyIn(caller.scope.environmentId) : <T>(thread: T) => thread;
  const dearest = read.agents.toSorted((left, right) => right.usedUsd - left.usedUsd);
  const others = dearest.slice(DEAREST_AGENTS);
  const inIso: ThreadBudgetAnswer = {
    ...read,
    budget: read.budget && isoTimes(read.budget),
    nearestAbove: read.nearestAbove && isoTimes(visible(read.nearestAbove)),
    agents: dearest.slice(0, DEAREST_AGENTS).map((agent) => ({
      ...visible(agent),
      dueAt: agent.dueAt && DateTime.formatIso(agent.dueAt),
    })),
    rest: {
      agents: read.rest.agents + others.length,
      usedUsd: others.reduce((sum, { usedUsd }) => sum + usedUsd, read.rest.usedUsd),
    },
    now: DateTime.formatIso(yield* DateTime.now),
  };
  return isSaidElsewhere(caller.scope) ? inIso : yield* onUsersClock(clock, inIso);
});

const targetOf = (caller: Caller, input: Input) => {
  const threadId = input.threadId ?? caller.scope.thread?.threadId;
  return threadId === undefined
    ? Effect.fail(invalid("Pass threadId: this client has no thread of its own here."))
    : Effect.succeed(threadId);
};

export const layer = McpToolAccess.toLayer(
  ThreadBudgetToolkit,
  Effect.gen(function* () {
    const budgets = yield* ThreadBudgets;
    const clock = yield* UserClock;
    const answered = <R>(
      caller: Caller,
      result: Effect.Effect<ThreadBudgetRead, ThreadBudgetError, R>,
    ) =>
      result.pipe(
        Effect.mapError((error) =>
          isSaidElsewhere(caller.scope) ? budgetRefusedElsewhere(error) : budgetRefused(error),
        ),
        Effect.flatMap((read) => answer(clock, caller, read)),
      );

    const read = Effect.fn("threadBudget.read")(function* (input: Input) {
      const caller = yield* readCaller();
      return yield* answered(caller, budgets.read(yield* targetOf(caller, input)));
    });

    const change = Effect.fn("threadBudget.change")(function* (input: Input) {
      const caller = yield* readCaller();
      const by = yield* requireBudgetCaller(caller.scope);
      const threadId = yield* targetOf(caller, input);
      const at = yield* parseOptionalDue(clock, input.due);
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

    return {
      t3_thread_budget: McpToolAccess.beforeForwarding(
        McpToolAccess.aroundForwarding(
          McpToolAccess.either(
            (input: Input) => input.action === "read",
            McpToolAccess.reads(read),
            McpToolAccess.writesThreads((input) => [input.threadId], change),
          ),
          (_input, _environmentId, answered) =>
            answered.pipe(
              Effect.flatMap((result) => onUsersClock(clock, result)),
              Effect.catch((refusal) => refusalOnUsersClock(clock, refusal)),
            ),
        ),
        yield* linkedBudget,
      ),
    };
  }),
);
