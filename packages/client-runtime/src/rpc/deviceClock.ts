import { UserClock } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** What a client's times go by when it isn't the runtime's own locale. */
export interface TimeFormat {
  readonly locale?: string | undefined;
  readonly hour12?: boolean | undefined;
}

const isUserClock = Schema.is(UserClock);

/** The clock this device shows now, or undefined where the runtime can't tell. */
export function deviceClock(timeFormat?: () => TimeFormat): UserClock | undefined {
  try {
    const { locale, hour12 } = timeFormat?.() ?? {};
    const formatter = new Intl.DateTimeFormat(locale, { hour: "numeric" });
    const clock = {
      timeZone: formatter.resolvedOptions().timeZone,
      hour12: hour12 ?? formatter.formatToParts().some((part) => part.type === "dayPeriod"),
    };
    return isUserClock(clock) ? clock : undefined;
  } catch {
    return undefined;
  }
}
