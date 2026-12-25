import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as UserClock from "../../../userClock/UserClock.ts";
import { parseDue } from "./due.ts";

const now = Date.parse("2026-01-30T20:00:00.000Z");

const newYork = { timeZone: "America/New_York", hour12: true };

const read = (due: string, clock: Parameters<typeof UserClock.layerOf>[0] = newYork) =>
  UserClock.UserClock.pipe(
    Effect.flatMap((user) => parseDue(user, due)),
    Effect.map(DateTime.formatIso),
    Effect.provide(UserClock.layerOf(clock)),
  );

it.effect("reads a due date as the user said it, on their clock", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    for (const [due, at] of [
      ["18:00", "2026-01-30T23:00:00.000Z"],
      [" 6pm ", "2026-01-30T23:00:00.000Z"],
      ["2026-01-31T18:00", "2026-01-31T23:00:00.000Z"],
      ["21:00 Europe/London", "2026-01-30T21:00:00.000Z"],
      ["2026-01-31T06:00:00-05:00", "2026-01-31T11:00:00.000Z"],
      ["2026-01-31T06:00Z", "2026-01-31T06:00:00.000Z"],
      ["three hours", "2026-01-30T23:00:00.000Z"],
      ["in 90 minutes", "2026-01-30T21:30:00.000Z"],
      ["1.5h", "2026-01-30T21:30:00.000Z"],
      ["1h30m", "2026-01-30T21:30:00.000Z"],
      ["1 hour and 30 min", "2026-01-30T21:30:00.000Z"],
      ["Half an hour", "2026-01-30T20:30:00.000Z"],
      ["2 days, 1 hour", "2026-02-01T21:00:00.000Z"],
      ["a week", "2026-02-06T20:00:00.000Z"],
    ] as const)
      assert.equal(yield* read(due), at, due);
    assert.equal(yield* read("21:00 Europe/London", null), "2026-01-30T21:00:00.000Z");
  }),
);

it.effect("refuses a due date it can't place, and says the time on the user's clock", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const nowSaid = "it is now 3:00 PM America/New_York";
    for (const [due, reason] of [
      ["tonight at six", "can't read"],
      ["3 hours before the reset", "can't read"],
      ["3", "can't read"],
      ["6pm EST", "a zone they named as a place"],
      ["2026-13-45T06:00:00Z", "can't read"],
      ["0 hours", "has passed"],
      ["2026-01-30T19:00:00Z", `2:00 PM America/New_York has passed: ${nowSaid}`],
      ["2pm", `2:00 PM America/New_York has passed: ${nowSaid}`],
    ] as const)
      assert.include((yield* Effect.flip(read(due))).message, reason, due);
    const unknown = yield* Effect.flip(read("18:00", null));
    assert.include(unknown.message, "Ask the user for it");
  }),
);
