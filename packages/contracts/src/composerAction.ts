import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, RunId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ComposerAction = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  says: Schema.optional(TrimmedNonEmptyString),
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
