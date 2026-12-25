import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { UserClock } from "../../../userClock/UserClock.ts";

const unitMinutes: Readonly<Record<string, number>> = {
  m: 1,
  min: 1,
  mins: 1,
  minute: 1,
  minutes: 1,
  h: 60,
  hr: 60,
  hrs: 60,
  hour: 60,
  hours: 60,
  d: 1_440,
  day: 1_440,
  days: 1_440,
  w: 10_080,
  week: 10_080,
  weeks: 10_080,
};
const numberWords: Readonly<Record<string, number>> = {
  a: 1,
  an: 1,
  "half a": 0.5,
  "half an": 0.5,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};
const longestFirst = (words: Readonly<Record<string, number>>) =>
  Object.keys(words)
    .toSorted((left, right) => right.length - left.length)
    .join("|");
const spanPart = `(\\d+(?:\\.\\d+)?|(?:${longestFirst(numberWords)})(?=\\s))\\s*(${longestFirst(unitMinutes)})(?![a-z])`;
const span = new RegExp(`^(?:in\\s+)?${spanPart}(?:(?:\\s*,\\s*|\\s+and\\s+|\\s*)${spanPart})*$`);
const timeWithOffset =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

const spanMinutes = (text: string) =>
  span.test(text)
    ? [...text.matchAll(new RegExp(spanPart, "g"))].reduce(
        (total, [, amount = "", unit = ""]) =>
          total + (numberWords[amount] ?? Number(amount)) * (unitMinutes[unit] ?? 0),
        0,
      )
    : undefined;

const refused = (message: string) =>
  Effect.fail(
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${message} Nothing was done.`,
    }),
  );

type Clock = UserClock["Service"];

const exactMoment = (text: string, now: DateTime.Utc) => {
  const minutes = spanMinutes(text.toLowerCase());
  if (minutes !== undefined)
    return Option.some(DateTime.addDuration(now, Duration.minutes(minutes)));
  return timeWithOffset.test(text)
    ? Option.map(DateTime.make(text), DateTime.toUtc)
    : Option.none<DateTime.Utc>();
};

export const parseDue = Effect.fn("threadBudget.parseDue")(function* (clock: Clock, due: string) {
  const text = due.trim();
  const now = yield* DateTime.now;
  const nowSaid = yield* clock.say(now);
  const passed = (moment: DateTime.Utc) =>
    clock
      .say(moment)
      .pipe(
        Effect.flatMap((said) =>
          refused(
            `The due date ${said} has passed: it is now ${nowSaid}. Another day needs its date.`,
          ),
        ),
      );
  const exact = exactMoment(text, now);
  if (Option.isSome(exact))
    return DateTime.isGreaterThan(exact.value, now) ? exact.value : yield* passed(exact.value);
  return yield* clock.at(text).pipe(
    Effect.catchTags({
      TimePassedError: ({ moment }) => passed(moment),
      UserClockUnknownError: () =>
        refused(
          `T3 doesn't know the user's time zone, so it can't tell when "${text}" is. Ask the user for it, and add its IANA name: "18:00 Europe/London".`,
        ),
      TimeNotReadError: () =>
        refused(
          `T3 can't read the due date "${text}". Pass the time as the user said it, such as "18:00", "6pm" or "2026-01-31T18:00", with a zone they named as a place ("18:00 America/New_York"), or a span from now, such as "3 hours". It is now ${nowSaid}.`,
        ),
    }),
  );
});

export const parseOptionalDue = (clock: Clock, due: string | undefined) =>
  due?.trim() ? parseDue(clock, due) : Effect.undefined;
