import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  RunId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const QuickActionMoment = Schema.Struct({
  at: IsoDateTime,
  writtenInLabel: TrimmedNonEmptyString,
});
export type QuickActionMoment = typeof QuickActionMoment.Type;

export const ReaderClock = Schema.Literals(["12-hour", "24-hour"]);
export type ReaderClock = typeof ReaderClock.Type;

export const ComposerAction = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  says: Schema.optional(TrimmedNonEmptyString),
  moment: Schema.optional(QuickActionMoment),
});
export type ComposerAction = typeof ComposerAction.Type;

export const ThreadQuickActions = Schema.Struct({
  runId: RunId,
  actions: ForwardCompatibleArray(ComposerAction),
});
export type ThreadQuickActions = typeof ThreadQuickActions.Type;

export const QuickActionTaken = Schema.Struct({
  ...ComposerAction.fields,
  mailId: Schema.optional(TrimmedNonEmptyString),
});
export type QuickActionTaken = typeof QuickActionTaken.Type;
