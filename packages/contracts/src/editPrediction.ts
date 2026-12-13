import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { CodeDocument, CodePosition, CodeRange, CodeScopePlacement } from "./codeIntel.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** The user's "guess the next two or three lines": a reply stops at its third changed line. */
export const EDIT_PREDICTION_MAX_CHANGED_LINES = 3;
export const EDIT_PREDICTION_MAX_HISTORY = 10;
export const EDIT_PREDICTION_HISTORY_DIFF_MAX_LENGTH = 6 * 1024;
const EDIT_PREDICTION_RECENT_FILES_MAX = 3;
const EDIT_PREDICTION_FIRST_LINE_MAX_LENGTH = 400;
const EDIT_PREDICTION_EDIT_TEXT_MAX_LENGTH = 2_000;
const EDIT_PREDICTION_INCLUDE_MAX = 32;
export const TAB_COMPLETION_DEFAULT_INCLUDE: ReadonlyArray<string> = ["**/*.tsp", "**/*.tspx"];

export const EditPredictionHistoryEntry = Schema.Struct({
  /** One edit as a unified diff, as the editor records it. */
  diff: Schema.String.check(Schema.isMaxLength(EDIT_PREDICTION_HISTORY_DIFF_MAX_LENGTH)),
  source: Schema.Literals(["user", "prediction"]),
});
export type EditPredictionHistoryEntry = typeof EditPredictionHistoryEntry.Type;

export const EditPredictionPrepareInput = Schema.Struct({
  document: CodeDocument,
  /** Line 1 as the editor shows it, so a leading comment is read with no round trip. */
  firstLine: Schema.String.check(Schema.isMaxLength(EDIT_PREDICTION_FIRST_LINE_MAX_LENGTH)),
  /** Workspace-relative paths of files opened lately in the same panel, newest first. */
  recentFiles: Schema.Array(TrimmedNonEmptyString).check(
    Schema.isMaxLength(EDIT_PREDICTION_RECENT_FILES_MAX),
  ),
  /** The thread whose panel shows the file: its last messages go into the prompt. */
  threadId: Schema.optional(ThreadId),
  /** Changes with each message of that thread, so its block is fetched again. */
  chatRevision: Schema.optional(Schema.String),
});
export type EditPredictionPrepareInput = typeof EditPredictionPrepareInput.Type;

export const EditPredictionContextBlockSummary = Schema.Struct({
  fetcher: Schema.String,
  tokens: NonNegativeInt,
  ms: NonNegativeInt,
  /** False when the fetcher failed or ran out of time: its block is empty. */
  ok: Schema.Boolean,
});
export type EditPredictionContextBlockSummary = typeof EditPredictionContextBlockSummary.Type;

export const EditPredictionPrepareResult = Schema.Struct({
  blocks: Schema.Array(EditPredictionContextBlockSummary),
});
export type EditPredictionPrepareResult = typeof EditPredictionPrepareResult.Type;

/** Carries no file text: the server reads the client's synced buffer. */
export const EditPredictionPredictInput = Schema.Struct({
  document: CodeDocument,
  caret: CodePosition,
  history: Schema.Array(EditPredictionHistoryEntry).check(
    Schema.isMaxLength(EDIT_PREDICTION_MAX_HISTORY),
  ),
  /** A prediction this connection was given: predict the edit after it, as if it were accepted. */
  assume: Schema.optional(Schema.String),
});
export type EditPredictionPredictInput = typeof EditPredictionPredictInput.Type;

export const EditPredictionEdit = Schema.Struct({
  range: CodeRange,
  newText: Schema.String.check(Schema.isMaxLength(EDIT_PREDICTION_EDIT_TEXT_MAX_LENGTH)),
});
export type EditPredictionEdit = typeof EditPredictionEdit.Type;

export const EditPredictionTiming = Schema.Struct({
  contextMs: NonNegativeInt,
  firstTokenMs: Schema.optional(NonNegativeInt),
  firstEditMs: Schema.optional(NonNegativeInt),
  totalMs: NonNegativeInt,
});
export type EditPredictionTiming = typeof EditPredictionTiming.Type;

export const EditPredictionPredictResult = Schema.Struct({
  id: Schema.String,
  /** Non-overlapping, in document order; empty when the model saw nothing to do. */
  edits: Schema.Array(EditPredictionEdit).check(
    Schema.isMaxLength(EDIT_PREDICTION_MAX_CHANGED_LINES),
  ),
  /** Where the caret goes once the edits are written, in the text after them. */
  newCursor: CodePosition,
  /** The revision of the text the edits apply to: the buffer, or with `assume` the text after it. */
  revision: Schema.String,
  timing: EditPredictionTiming,
});
export type EditPredictionPredictResult = typeof EditPredictionPredictResult.Type;

export const EDIT_PREDICTION_SCOPE_COMMENT_MAX_LENGTH = 1_000;
const SCOPE_PATH_MAX_LENGTH = 512;

const EditPredictionScopeCandidate = Schema.Struct({
  ...CodeScopePlacement.fields,
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(SCOPE_PATH_MAX_LENGTH)),
});
export type EditPredictionScopeCandidate = typeof EditPredictionScopeCandidate.Type;

export const EditPredictionResolveScopeInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  comment: TrimmedNonEmptyString.check(
    Schema.isMaxLength(EDIT_PREDICTION_SCOPE_COMMENT_MAX_LENGTH),
  ),
  candidates: Schema.Array(EditPredictionScopeCandidate).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
  threadId: Schema.optional(ThreadId),
});
export type EditPredictionResolveScopeInput = typeof EditPredictionResolveScopeInput.Type;

export const EditPredictionResolveScopeResult = Schema.Struct({
  chosen: Schema.NullOr(EditPredictionScopeCandidate),
});
export type EditPredictionResolveScopeResult = typeof EditPredictionResolveScopeResult.Type;

/** A workspace-relative path that fits in a TSP placement marker. */
export const isTspScopePath = (path: string) =>
  path.length <= SCOPE_PATH_MAX_LENGTH &&
  !path.startsWith("~") &&
  !/[\\:\s\0]/.test(path) &&
  !path.includes("*/") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
  /\.tspx?$/.test(path);

export const isTspScopeNamespace = (namespace: string) =>
  /^[A-Za-z_$][\w$-]*(?:\.[A-Za-z_$][\w$-]*)*$/.test(namespace);

export const isTspScopeCandidate = (
  candidate: CodeScopePlacement,
): candidate is EditPredictionScopeCandidate =>
  candidate.path !== undefined &&
  isTspScopePath(candidate.path) &&
  (candidate.namespace === "" || isTspScopeNamespace(candidate.namespace));

export const scopeCandidatesKey = (candidates: ReadonlyArray<EditPredictionScopeCandidate>) =>
  JSON.stringify(
    [...new Set(candidates.map(({ path, namespace }) => `${path}\0${namespace}`))].sort(),
  );

export const EditPredictionErrorReason = Schema.Literals([
  /** Tab completion is off, or this file is outside its `include`. */
  "off",
  "no_model_api",
  "unreachable",
  "key_refused",
  "rate_limited",
  "model_gone",
  /** The buffer named is not this connection's text: sync, then ask again. */
  "stale_document",
  /** Two requests for this document are already running. */
  "busy",
  "failed",
]);
export type EditPredictionErrorReason = typeof EditPredictionErrorReason.Type;

/** The reasons that mean the model API itself is broken, as opposed to one request. */
export const EDIT_PREDICTION_BROKEN_REASONS: ReadonlySet<EditPredictionErrorReason> = new Set([
  "no_model_api",
  "unreachable",
  "key_refused",
  "rate_limited",
  "model_gone",
]);

export class EditPredictionError extends Schema.TaggedError<EditPredictionError>()(
  "EditPredictionError",
  {
    reason: EditPredictionErrorReason,
    message: Schema.String,
    /** Epoch ms before which the server sends nothing upstream. */
    retryAt: Schema.optional(Schema.Number),
  },
) {}

export const EditPredictionStatusInput = Schema.Struct({
  /** Ends the backoff after a failure, so the next prediction asks at once. */
  retryNow: Schema.optional(Schema.Boolean),
});
export type EditPredictionStatusInput = typeof EditPredictionStatusInput.Type;

export const EditPredictionModelLatency = Schema.Struct({
  model: Schema.String,
  /** Pause to edit, measured on this server. */
  p50Ms: NonNegativeInt,
  p95Ms: NonNegativeInt,
  count: NonNegativeInt,
});
export type EditPredictionModelLatency = typeof EditPredictionModelLatency.Type;

export const EditPredictionStatusResult = Schema.Struct({
  enabled: Schema.Boolean,
  include: Schema.Array(Schema.String),
  generator: Schema.NullOr(Schema.Struct({ id: ProviderInstanceId, label: Schema.String })),
  model: Schema.NullOr(Schema.String),
  /** What turning it on chooses. */
  defaultModel: Schema.NullOr(Schema.String),
  latency: Schema.Array(EditPredictionModelLatency),
  failure: Schema.NullOr(
    Schema.Struct({
      reason: EditPredictionErrorReason,
      message: Schema.String,
      retryAt: Schema.Number,
    }),
  ),
});
export type EditPredictionStatusResult = typeof EditPredictionStatusResult.Type;

export const TabCompletionSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The text generator asked; empty: the first enabled one. */
  generatorId: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Empty until turned on, which writes the default model; empty asks the default. */
  model: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  include: Schema.Array(TrimmedNonEmptyString)
    .check(Schema.isMaxLength(EDIT_PREDICTION_INCLUDE_MAX))
    .pipe(Schema.withDecodingDefault(Effect.succeed(TAB_COMPLETION_DEFAULT_INCLUDE))),
  /** A second model asked at the same time; the first clean answer wins. Empty: no race. */
  raceWith: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type TabCompletionSettings = typeof TabCompletionSettings.Type;

export const TabCompletionSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  generatorId: Schema.optionalKey(TrimmedString),
  model: Schema.optionalKey(TrimmedString),
  raceWith: Schema.optionalKey(TrimmedString),
  include: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(EDIT_PREDICTION_INCLUDE_MAX)),
  ),
});
