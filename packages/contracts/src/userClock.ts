import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** How a device shows times: its IANA zone, and 12 or 24 hours. */
export const UserClock = Schema.Struct({
  timeZone: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  hour12: Schema.Boolean,
});
export type UserClock = typeof UserClock.Type;
