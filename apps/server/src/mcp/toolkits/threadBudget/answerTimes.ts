import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { UserClock } from "../../../userClock/UserClock.ts";
import type { ThreadBudgetAnswer } from "./tools.ts";

export const onUsersClock = Effect.fn("threadBudget.onUsersClock")(function* (
  clock: UserClock["Service"],
  answer: ThreadBudgetAnswer,
): Effect.fn.Return<ThreadBudgetAnswer> {
  const say = (time: string) =>
    Option.match(DateTime.make(time), {
      onNone: () => Effect.succeed(time),
      onSome: (moment) => clock.say(moment),
    });
  const sayAny = (time: string | null): Effect.Effect<string | null> =>
    time === null ? Effect.succeed(null) : say(time);
  const sayReading = Effect.fnUntraced(function* (reading: ThreadBudgetAnswer["budget"]) {
    return (
      reading && {
        ...reading,
        startedAt: yield* say(reading.startedAt),
        dueAt: yield* sayAny(reading.dueAt),
        stopAt: yield* sayAny(reading.stopAt),
      }
    );
  });
  return {
    ...answer,
    budget: yield* sayReading(answer.budget),
    nearestAbove: yield* sayReading(answer.nearestAbove),
    agents: yield* Effect.forEach(answer.agents, (agent) =>
      sayAny(agent.dueAt).pipe(Effect.map((dueAt) => ({ ...agent, dueAt }))),
    ),
    now: yield* say(answer.now),
  };
});
