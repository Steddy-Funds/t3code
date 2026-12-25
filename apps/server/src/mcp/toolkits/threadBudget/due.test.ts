import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { parseDue } from "./due.ts";

const now = Date.parse("2026-01-30T20:00:00.000Z");

it.effect("reads a due date as an agent has it at hand, a time or a span", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const read = (due: string) => parseDue(due).pipe(Effect.map(DateTime.formatIso));
    for (const [due, at] of [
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
    for (const [due, reason] of [
      ["2026-01-31 18:00", "with its offset"],
      ["2026-01-31T18:00:00", "with its offset"],
      ["tonight at six", "can't read"],
      ["3 hours before the reset", "can't read"],
      ["3", "can't read"],
      ["2026-13-45T06:00:00Z", "can't read"],
      ["0 hours", "has passed"],
      ["2026-01-30T19:00:00Z", "it is now 2026-01-30T20:00:00.000Z"],
    ] as const)
      assert.include((yield* Effect.flip(parseDue(due))).message, reason, due);
  }),
);
