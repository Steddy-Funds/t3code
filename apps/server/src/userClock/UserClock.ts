import type { UserClock as Clock } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ReportedClock from "./ReportedClock.ts";

export class TimeNotReadError extends Schema.TaggedError<TimeNotReadError>()(
  "TimeNotReadError",
  {},
) {
  override get message(): string {
    return "This is not a time, or its time zone isn't an IANA name.";
  }
}

export class UserClockUnknownError extends Schema.TaggedError<UserClockUnknownError>()(
  "UserClockUnknownError",
  {},
) {
  override get message(): string {
    return "The user's time zone isn't known.";
  }
}

export class TimePassedError extends Schema.TaggedError<TimePassedError>()("TimePassedError", {
  moment: Schema.DateTimeUtc,
}) {
  override get message(): string {
    return "This time has already passed.";
  }
}

/** The clock the user reads: the zone and format of the device they typed on last. */
export class UserClock extends Context.Service<
  UserClock,
  {
    /** Null until a device of the user's has said which clock it shows. */
    readonly current: Effect.Effect<Clock | null>;
    /**
     * Reads a time without an offset ("18:00", "6pm", "2026-01-31T18:00") on the user's clock, or in
     * the IANA zone named behind it ("18:00 Europe/London"). Without a date it is today there.
     *
     * A time the clocks skip is as much later as they skip (02:30 is 03:30). Of a time that comes
     * twice it is the first, and the second once the first has passed.
     */
    readonly at: (
      text: string,
    ) => Effect.Effect<DateTime.Utc, TimeNotReadError | UserClockUnknownError | TimePassedError>;
    /**
     * The time in the user's format with the zone's name, and its day unless that is today there. In
     * UTC while the clock isn't known.
     */
    readonly say: (moment: DateTime.DateTime) => Effect.Effect<string>;
  }
>()("t3/userClock/UserClock") {}

const UTC = DateTime.zoneMakeNamedUnsafe("UTC");

const LOCAL_TIME =
  /^(?:(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})(?:T|\s+))?(?<hour>\d{1,2})(?::(?<minute>\d{2})(?::(?<second>\d{2}))?)?(?:\s*(?<half>[ap])\.?m\.?)?(?:\s+(?<zone>utc|gmt|[a-z][\w+-]*(?:\/[\w+-]+)+))?$/iu;

interface Day {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const isSameDay = (left: Day, right: Day) =>
  left.year === right.year && left.month === right.month && left.day === right.day;

function readLocalTime(text: string) {
  const read = LOCAL_TIME.exec(text.trim())?.groups;
  if (!read || (read.minute === undefined && read.half === undefined)) return null;
  const said = Number(read.hour);
  if (read.half !== undefined && (said < 1 || said > 12)) return null;
  const hour =
    read.half === undefined ? said : (said % 12) + (read.half.toLowerCase() === "p" ? 12 : 0);
  const minute = Number(read.minute ?? 0);
  const second = Number(read.second ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const zone =
    read.zone === undefined ? null : Option.getOrUndefined(DateTime.zoneMakeNamed(read.zone));
  if (zone === undefined) return null;
  const time = { hour, minute, second, zone };
  if (read.year === undefined) return { ...time, day: null };
  const day: Day = {
    year: Number(read.year),
    month: Number(read.month),
    day: Number(read.day),
  };
  const written = DateTime.make({ ...day, hour, minute, second });
  return Option.isSome(written) && isSameDay(DateTime.toPartsUtc(written.value), day)
    ? { ...time, day }
    : null;
}

export const make = (reported: Effect.Effect<Clock | null>): UserClock["Service"] => {
  const known = Effect.map(reported, (clock) => {
    if (clock === null) return null;
    const zone = Option.getOrNull(DateTime.zoneMakeNamed(clock.timeZone));
    return zone && { clock, zone };
  });
  return UserClock.of({
    current: Effect.map(known, (user) => user?.clock ?? null),
    at: Effect.fn("UserClock.at")(function* (text) {
      const time = readLocalTime(text);
      if (time === null) return yield* new TimeNotReadError();
      const zone = time.zone ?? (yield* known)?.zone;
      if (zone === undefined) return yield* new UserClockUnknownError();
      const now = yield* DateTime.now;
      const { year, month, day } = time.day ?? DateTime.toParts(DateTime.setZone(now, zone));
      const comesAt = (disambiguation: DateTime.Disambiguation) =>
        DateTime.toUtc(
          DateTime.makeZonedUnsafe(
            { year, month, day, hour: time.hour, minute: time.minute, second: time.second },
            { timeZone: zone, adjustForTimeZone: true, disambiguation },
          ),
        );
      const first = comesAt("compatible");
      if (DateTime.isGreaterThan(first, now)) return first;
      const last = comesAt("later");
      if (DateTime.isGreaterThan(last, now)) return last;
      return yield* new TimePassedError({ moment: last });
    }),
    say: Effect.fn("UserClock.say")(function* (moment) {
      const user = yield* known;
      const zone = user?.zone ?? UTC;
      const there = DateTime.setZone(moment, zone);
      const today = DateTime.toParts(DateTime.setZone(yield* DateTime.now, zone));
      const day = DateTime.toParts(there);
      const words = DateTime.format(there, {
        locale: "en-US",
        ...(isSameDay(day, today) ? {} : { weekday: "short", month: "short", day: "numeric" }),
        ...(day.year === today.year ? {} : { year: "numeric" }),
        ...(user?.clock.hour12
          ? { hour: "numeric", hour12: true }
          : { hour: "2-digit", hourCycle: "h23" }),
        minute: "2-digit",
      }).replaceAll("\u202f", " ");
      return `${words} ${user?.clock.timeZone ?? "UTC"}`;
    }),
  });
};

export const layerOf = (clock: Clock | null) =>
  Layer.succeed(UserClock, make(Effect.succeed(clock)));

export const layer = Layer.effect(
  UserClock,
  Effect.map(ReportedClock.ReportedClock, ({ current }) => make(current)),
);
