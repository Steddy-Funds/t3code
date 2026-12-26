import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { dueAboveText } from "../../../budget/budgetText.ts";
import type { UserClock } from "../../../userClock/UserClock.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import type { ThreadBudgetAnswer } from "./tools.ts";

type Clock = UserClock["Service"];

export const isSaidElsewhere = ({ client }: Pick<McpInvocationScope, "client">) =>
  client?.linked === true;

const say = (clock: Clock, time: string) =>
  Option.match(DateTime.make(time), {
    onNone: () => Effect.succeed(time),
    onSome: (moment) => clock.say(moment),
  });

const sayAny = (clock: Clock, time: string | null): Effect.Effect<string | null> =>
  time === null ? Effect.succeed(null) : say(clock, time);

export const budgetOnUsersClock = Effect.fn("threadBudget.budgetOnUsersClock")(function* <
  T extends { readonly startedAt: string; readonly dueAt: string | null },
>(clock: Clock, budget: T) {
  return {
    ...budget,
    startedAt: yield* say(clock, budget.startedAt),
    dueAt: yield* sayAny(clock, budget.dueAt),
  };
});

const readingOnUsersClock = Effect.fnUntraced(function* (
  clock: Clock,
  reading: ThreadBudgetAnswer["budget"],
) {
  if (reading === null) return null;
  return {
    ...(yield* budgetOnUsersClock(clock, reading)),
    stopAt: yield* sayAny(clock, reading.stopAt),
  };
});

export const onUsersClock = Effect.fn("threadBudget.onUsersClock")(function* (
  clock: Clock,
  answer: ThreadBudgetAnswer,
): Effect.fn.Return<ThreadBudgetAnswer> {
  return {
    ...answer,
    budget: yield* readingOnUsersClock(clock, answer.budget),
    nearestAbove: yield* readingOnUsersClock(clock, answer.nearestAbove),
    agents: yield* Effect.forEach(answer.agents, (agent) =>
      Effect.map(sayAny(clock, agent.dueAt), (dueAt) => ({ ...agent, dueAt })),
    ),
    now: yield* say(clock, answer.now),
  };
});

export const refusalOnUsersClock = Effect.fn("threadBudget.refusalOnUsersClock")(function* (
  clock: Clock,
  { code, message, dueAbove }: OrchestratorMcpFailure,
): Effect.fn.Return<never, OrchestratorMcpFailure> {
  return yield* new OrchestratorMcpFailure({
    code,
    message:
      dueAbove === undefined
        ? message
        : dueAboveText(dueAbove.title, yield* clock.say(dueAbove.dueAt)),
  });
});
