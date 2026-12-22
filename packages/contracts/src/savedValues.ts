import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A login or key that a person saved for a project. An agent has a command in a sandbox run with it
 * by naming it. It lives in the secret store: clients see it empty with `valueRedacted`, and sending
 * that back keeps it.
 */
export const SavedValue = Schema.Struct({
  /** Whether agents may use it. */
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});
export type SavedValue = typeof SavedValue.Type;

/** What to change of one. Only a new one needs a `value`. */
export const SavedValuePatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  value: Schema.optionalKey(Schema.String),
});
export type SavedValuePatch = typeof SavedValuePatch.Type;

/**
 * By the environment variable that holds each. What `savedValueNameProblem` refuses still decodes, since
 * one bad entry would otherwise drop all of them.
 */
export const SavedValues = Schema.Record(TrimmedNonEmptyString, SavedValue);
export type SavedValues = typeof SavedValues.Type;

/** A shorter value would turn up in ordinary output, where T3 replaces it. */
export const SAVED_VALUE_MIN_CHARS = 8;
export const SAVED_VALUE_MAX_CHARS = 16_384;

// What a shell needs to work, and what T3 itself sets for a job.
const RESERVED =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|IFS|ENV|BASH_ENV|LANG|LC_.+|TZ|TMPDIR|TERM|PORT|T3.*|LD_.+)$/;

export function savedValueNameProblem(name: string): "name" | "reserved" | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) return "name";
  return RESERVED.test(name) ? "reserved" : null;
}

export const isSavedValueLength = (value: string) =>
  value.length >= SAVED_VALUE_MIN_CHARS &&
  value.length <= SAVED_VALUE_MAX_CHARS &&
  !value.includes("\0");
