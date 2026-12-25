import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ComposerAction = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  says: Schema.optional(TrimmedNonEmptyString),
});
export type ComposerAction = typeof ComposerAction.Type;
