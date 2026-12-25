import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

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
  new OrchestratorMcpFailure({ code: "invalid_request", message: `${message} Nothing was done.` });

export const parseDue = Effect.fn("threadBudget.parseDue")(function* (due: string) {
  const text = due.trim();
  const now = yield* DateTime.now;
  const minutes = spanMinutes(text.toLowerCase());
  const at =
    minutes === undefined
      ? timeWithOffset.test(text)
        ? DateTime.make(text)
        : Option.none()
      : DateTime.make(DateTime.toEpochMillis(now) + Duration.toMillis(Duration.minutes(minutes)));
  if (Option.isNone(at))
    return yield* refused(
      `T3 can't read the due date "${text}". Pass a time with its offset, such as 2026-01-31T18:00:00+01:00, or a span from now, such as "3 hours" or "90 minutes". It is now ${DateTime.formatIso(now)}.`,
    );
  if (!DateTime.isGreaterThan(at.value, now))
    return yield* refused(
      `The due date ${DateTime.formatIso(at.value)} has passed: it is now ${DateTime.formatIso(now)}.`,
    );
  return DateTime.toUtc(at.value);
});

export const parseOptionalDue = (due: string | undefined) =>
  due?.trim() ? parseDue(due) : Effect.undefined;
