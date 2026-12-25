import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as UserClock from "./UserClock.ts";

type Clock = Parameters<typeof UserClock.layerOf>[0];
const newYork: Clock = { timeZone: "America/New_York", hour12: true };
const nowhere: Clock = { timeZone: "Mars/Olympus", hour12: true };
const WINTER = "2026-01-31T18:00:00Z";

const at = (text: string, now = WINTER, clock: Clock = newYork) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    return yield* (yield* UserClock.UserClock).at(text);
  }).pipe(
    Effect.map(DateTime.formatIso),
    Effect.catchTags({
      TimePassedError: ({ moment }) => Effect.succeed(`passed ${DateTime.formatIso(moment)}`),
      TimeNotReadError: () => Effect.succeed("not read"),
      UserClockUnknownError: () => Effect.succeed("no clock"),
    }),
    Effect.provide(UserClock.layerOf(clock)),
  );

it.effect.each([
  ["6pm", "2026-01-31T23:00:00.000Z"],
  ["6:30 pm", "2026-01-31T23:30:00.000Z"],
  ["18:00", "2026-01-31T23:00:00.000Z"],
  ["2026-01-31T18:00", "2026-01-31T23:00:00.000Z"],
  ["2026-07-31 12 a.m.", "2026-07-31T04:00:00.000Z"],
  ["13:00", "passed 2026-01-31T18:00:00.000Z"],
  ["9am", "passed 2026-01-31T14:00:00.000Z"],
  ["2026-01-30T18:00", "passed 2026-01-30T23:00:00.000Z"],
  ["6", "not read"],
  ["13pm", "not read"],
  ["24:00", "not read"],
  ["2026-02-30T18:00", "not read"],
  ["2026-01-31T18:00Z", "not read"],
  ["2026-01-31T18:00-05:00", "not read"],
  ["tonight", "not read"],
  ["20:00 Europe/London", "2026-01-31T20:00:00.000Z"],
  ["8pm Asia/Tokyo", "2026-02-01T11:00:00.000Z"],
  ["18:00 Mars/Olympus", "not read"],
  ["6pm EST", "not read"],
] as const)("reads %s on the user's clock: %s", ([text, answer]) =>
  Effect.gen(function* () {
    expect(yield* at(text)).toBe(answer);
  }),
);

it.effect("needs no clock for a time that names its zone", () =>
  Effect.gen(function* () {
    for (const clock of [null, nowhere]) {
      expect(yield* at("18:00", WINTER, clock)).toBe("no clock");
      expect(yield* at("tonight", WINTER, clock)).toBe("not read");
      expect(yield* at("20:00 Europe/London", WINTER, clock)).toBe("2026-01-31T20:00:00.000Z");
    }
  }),
);

it.effect("moves a time the clocks skip past the gap", () =>
  Effect.gen(function* () {
    expect(yield* at("2026-03-08T02:30")).toBe("2026-03-08T07:30:00.000Z");
    expect(yield* at("2:30", "2026-03-08T06:00:00Z")).toBe("2026-03-08T07:30:00.000Z");
    expect(yield* at("18:00", "2026-03-08T06:00:00Z")).toBe("2026-03-08T22:00:00.000Z");
  }),
);

it.effect("takes the first of a time that comes twice, and the second once that has passed", () =>
  Effect.gen(function* () {
    expect(yield* at("2026-11-01T01:30")).toBe("2026-11-01T05:30:00.000Z");
    expect(yield* at("1:30", "2026-11-01T05:45:00Z")).toBe("2026-11-01T06:30:00.000Z");
    expect(yield* at("1:30", "2026-11-01T06:45:00Z")).toBe("passed 2026-11-01T06:30:00.000Z");
  }),
);

it.effect.each([
  [newYork, "2026-01-31T23:00:00Z", "6:00 PM America/New_York"],
  [newYork, "2026-02-01T23:00:00Z", "Sun, Feb 1, 6:00 PM America/New_York"],
  [newYork, "2027-02-01T23:00:00Z", "Mon, Feb 1, 2027, 6:00 PM America/New_York"],
  [
    { timeZone: "Europe/Berlin", hour12: false },
    "2026-01-31T23:00:00Z",
    "Sun, Feb 1, 00:00 Europe/Berlin",
  ],
  [null, "2026-01-31T23:00:00Z", "23:00 UTC"],
  [nowhere, "2026-02-01T23:00:00Z", "Sun, Feb 1, 23:00 UTC"],
] as const)("on the clock %o says %s as %s", ([clock, moment, words]) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(WINTER));
    const user = yield* UserClock.UserClock;
    expect(yield* user.say(DateTime.makeUnsafe(moment))).toBe(words);
  }).pipe(Effect.provide(UserClock.layerOf(clock))),
);
