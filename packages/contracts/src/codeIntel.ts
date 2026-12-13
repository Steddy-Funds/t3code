import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

const CODE_INTEL_REFERENCES_MAX_LIMIT = 500;
const CODE_INTEL_WORKSPACE_SYMBOLS_MAX_LIMIT = 200;
const CODE_INTEL_QUERY_MAX_LENGTH = 256;
export const CODE_INTEL_LINE_TEXT_MAX_LENGTH = 400;

/** LSP's position: zero-based line, UTF-16 code unit within it. */
export const CodePosition = Schema.Struct({
  line: NonNegativeInt,
  character: NonNegativeInt,
});
export type CodePosition = typeof CodePosition.Type;

export const CodeRange = Schema.Struct({
  start: CodePosition,
  end: CodePosition,
});
export type CodeRange = typeof CodeRange.Type;

/** The most unsaved text one buffer holds; a longer file gets answers from disk only. */
export const CODE_INTEL_BUFFER_MAX_LENGTH = 512 * 1024;
/** A change batch past this is sent as the whole text instead. */
export const CODE_INTEL_BUFFER_CHANGE_MAX_LENGTH = 64 * 1024;
const CODE_INTEL_BUFFER_MAX_CHANGES = 256;
export const CODE_INTEL_COMPLETION_MAX_ITEMS = 200;
const CODE_INTEL_COMPLETION_LABEL_MAX_LENGTH = 200;
const CODE_INTEL_COMPLETION_DETAIL_MAX_LENGTH = 200;
const CODE_INTEL_COMPLETION_EDIT_MAX_LENGTH = 2_000;
const CODE_INTEL_ADDITIONAL_EDITS_MAX = 16;
const CODE_INTEL_DOCUMENTATION_MAX_LENGTH = 16 * 1024;
export const CODE_INTEL_DIAGNOSTICS_MAX = 500;
export const CODE_INTEL_TEXT_EDITS_MAX = 5_000;
const CODE_INTEL_DIAGNOSTIC_MESSAGE_MAX_LENGTH = 2_000;
const CODE_INTEL_SIGNATURES_MAX = 10;
const CODE_INTEL_SIGNATURE_LABEL_MAX_LENGTH = 1_000;
const CODE_INTEL_TRIGGER_CHARACTERS_MAX = 32;

export const CodeDocument = Schema.Struct({
  /** A known workspace root. */
  cwd: TrimmedNonEmptyString,
  /** Workspace-relative, or an absolute host path. */
  path: TrimmedNonEmptyString,
  /** The revision of the text the client shows; a different file on disk answers `stale_document`. */
  ifRevision: Schema.optional(Schema.String),
  /**
   * Answer about this connection's unsaved buffer at this revision instead of the file on disk.
   * The server waits briefly for a `syncBuffer` still on its way, then answers `stale_document`.
   */
  buffer: Schema.optional(Schema.String),
  /**
   * Text with no file (a composer's ```tsp block): `path` is a name the client chose, one segment
   * ending `.tsp` or `.tspx`, and `buffer` is required. Nothing is read from or written to disk,
   * and no other connection can name it.
   */
  scratch: Schema.optional(Schema.Boolean),
});
export type CodeDocument = typeof CodeDocument.Type;

export const CodeLocation = Schema.Struct({
  /** Relative when inside `cwd`, else absolute. */
  path: Schema.String,
  /** Under a library root or outside `cwd`; `.venv/...` inside `cwd` is relative and external. */
  external: Schema.Boolean,
  range: CodeRange,
  lineText: Schema.optional(
    Schema.String.check(Schema.isMaxLength(CODE_INTEL_LINE_TEXT_MAX_LENGTH)),
  ),
});
export type CodeLocation = typeof CodeLocation.Type;

export const CodeSymbolKind = Schema.Literals([
  "file",
  "module",
  "namespace",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "enumMember",
  "struct",
  "typeParameter",
  "other",
]);
export type CodeSymbolKind = typeof CodeSymbolKind.Type;

export interface CodeSymbol {
  readonly name: string;
  readonly detail?: string | undefined;
  readonly kind: CodeSymbolKind;
  readonly range: CodeRange;
  readonly selectionRange: CodeRange;
  readonly children: ReadonlyArray<CodeSymbol>;
}
export const CodeSymbol: Schema.Codec<CodeSymbol> = Schema.Struct({
  name: Schema.String,
  detail: Schema.optional(Schema.String),
  kind: CodeSymbolKind,
  range: CodeRange,
  selectionRange: CodeRange,
  children: Schema.Array(Schema.suspend((): Schema.Codec<CodeSymbol> => CodeSymbol)),
});

export const CodeServerState = Schema.Literals([
  "unavailable",
  "stopped",
  "starting",
  "indexing",
  "ready",
  "failed",
]);
export type CodeServerState = typeof CodeServerState.Type;

export const CodeLibraryRootKind = Schema.Literals([
  "site-packages",
  "stdlib",
  "stubs",
  "node_modules",
]);
export type CodeLibraryRootKind = typeof CodeLibraryRootKind.Type;

export const CodeLibraryRoot = Schema.Struct({
  /** Absolute. */
  path: Schema.String,
  label: Schema.String,
  kind: CodeLibraryRootKind,
});
export type CodeLibraryRoot = typeof CodeLibraryRoot.Type;

const TriggerCharacters = Schema.Array(Schema.String.check(Schema.isMaxLength(4))).check(
  Schema.isMaxLength(CODE_INTEL_TRIGGER_CHARACTERS_MAX),
);

/**
 * What a started server answers beyond navigation. Absent while no server runs: the client then
 * asks nothing it could not answer.
 */
export const CodeServerFeatures = Schema.Struct({
  completion: Schema.NullOr(Schema.Struct({ triggerCharacters: TriggerCharacters })),
  signatureHelp: Schema.NullOr(
    Schema.Struct({ triggerCharacters: TriggerCharacters, retriggerCharacters: TriggerCharacters }),
  ),
  diagnostics: Schema.Boolean,
  semanticTokens: Schema.Boolean,
  /** Never `>` or a line break: those stay with the editor's own typing rules. */
  onTypeFormatting: Schema.NullOr(Schema.Struct({ triggerCharacters: TriggerCharacters })),
  /** Formats a whole document. */
  formatting: Schema.optional(Schema.Boolean),
});
export type CodeServerFeatures = typeof CodeServerFeatures.Type;

export const CodeServerStatus = Schema.Struct({
  languageId: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.String),
  state: CodeServerState,
  message: Schema.optional(Schema.String),
  interpreter: Schema.optional(
    Schema.Struct({
      path: Schema.String,
      version: Schema.optional(Schema.String),
    }),
  ),
  libraryRoots: Schema.Array(CodeLibraryRoot),
  features: Schema.optional(CodeServerFeatures),
});
export type CodeServerStatus = typeof CodeServerStatus.Type;

export const CodeIntelStatusInput = Schema.Struct({ cwd: TrimmedNonEmptyString });
export type CodeIntelStatusInput = typeof CodeIntelStatusInput.Type;

export const CodeIntelStatusResult = Schema.Struct({
  /** `false`: turned off in the server's settings. Absent from servers older than the switch. */
  enabled: Schema.optional(Schema.Boolean),
  servers: Schema.Array(CodeServerStatus),
});
export type CodeIntelStatusResult = typeof CodeIntelStatusResult.Type;

export const CodeDefinitionKind = Schema.Literals([
  "definition",
  "typeDefinition",
  "implementation",
]);
export type CodeDefinitionKind = typeof CodeDefinitionKind.Type;

export const CodeIntelDefinitionInput = Schema.Struct({
  document: CodeDocument,
  position: CodePosition,
  /** `definition` is source first; JetBrains' "Go to Declaration" maps to it. */
  kind: CodeDefinitionKind,
});
export type CodeIntelDefinitionInput = typeof CodeIntelDefinitionInput.Type;

export const CodeIntelDefinitionResult = Schema.Struct({
  locations: Schema.Array(CodeLocation),
  revision: Schema.String,
});
export type CodeIntelDefinitionResult = typeof CodeIntelDefinitionResult.Type;

export const CodeIntelInstallServerInput = Schema.Struct({ languageId: TrimmedNonEmptyString });
export type CodeIntelInstallServerInput = typeof CodeIntelInstallServerInput.Type;

export const CodeIntelInstallServerResult = Schema.Struct({
  state: CodeServerState,
  message: Schema.optional(Schema.String),
});
export type CodeIntelInstallServerResult = typeof CodeIntelInstallServerResult.Type;

export const CodeIntelRestartInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** Absent: every language server of this root. */
  languageId: Schema.optional(TrimmedNonEmptyString),
});
export type CodeIntelRestartInput = typeof CodeIntelRestartInput.Type;

export const CodeIntelReferencesInput = Schema.Struct({
  document: CodeDocument,
  position: CodePosition,
  includeDeclaration: Schema.Boolean,
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(CODE_INTEL_REFERENCES_MAX_LIMIT)),
});
export type CodeIntelReferencesInput = typeof CodeIntelReferencesInput.Type;

export const CodeIntelReferencesResult = Schema.Struct({
  locations: Schema.Array(CodeLocation),
  truncated: Schema.Boolean,
  revision: Schema.String,
});
export type CodeIntelReferencesResult = typeof CodeIntelReferencesResult.Type;

export const CodeIntelPositionInput = Schema.Struct({
  document: CodeDocument,
  position: CodePosition,
});
export type CodeIntelPositionInput = typeof CodeIntelPositionInput.Type;

export const CodeHighlightKind = Schema.Literals(["text", "read", "write"]);
export type CodeHighlightKind = typeof CodeHighlightKind.Type;

export const CodeIntelDocumentHighlightsResult = Schema.Struct({
  ranges: Schema.Array(Schema.Struct({ range: CodeRange, kind: CodeHighlightKind })),
  revision: Schema.String,
});
export type CodeIntelDocumentHighlightsResult = typeof CodeIntelDocumentHighlightsResult.Type;

export const CodeIntelHoverResult = Schema.Struct({
  markdown: Schema.NullOr(Schema.String),
  range: Schema.optional(CodeRange),
  revision: Schema.String,
});
export type CodeIntelHoverResult = typeof CodeIntelHoverResult.Type;

export const CodeIntelDocumentInput = Schema.Struct({ document: CodeDocument });
export type CodeIntelDocumentInput = typeof CodeIntelDocumentInput.Type;

export const CodeIntelDocumentSymbolsResult = Schema.Struct({
  symbols: Schema.Array(CodeSymbol),
  revision: Schema.String,
});
export type CodeIntelDocumentSymbolsResult = typeof CodeIntelDocumentSymbolsResult.Type;

export const CodeIntelWorkspaceSymbolsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** Absent: every language with a server for this root. */
  languageId: Schema.optional(TrimmedNonEmptyString),
  query: TrimmedString.check(Schema.isMaxLength(CODE_INTEL_QUERY_MAX_LENGTH)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(CODE_INTEL_WORKSPACE_SYMBOLS_MAX_LIMIT)),
  kinds: Schema.optional(Schema.Array(CodeSymbolKind)),
});
export type CodeIntelWorkspaceSymbolsInput = typeof CodeIntelWorkspaceSymbolsInput.Type;

export const CodeWorkspaceSymbol = Schema.Struct({
  name: Schema.String,
  kind: CodeSymbolKind,
  containerName: Schema.optional(Schema.String),
  location: CodeLocation,
});
export type CodeWorkspaceSymbol = typeof CodeWorkspaceSymbol.Type;

export const CodeIntelWorkspaceSymbolsResult = Schema.Struct({
  symbols: Schema.Array(CodeWorkspaceSymbol),
  truncated: Schema.Boolean,
});
export type CodeIntelWorkspaceSymbolsResult = typeof CodeIntelWorkspaceSymbolsResult.Type;

export const CodeIntelSemanticTokensInput = Schema.Struct({
  document: CodeDocument,
  range: Schema.optional(CodeRange),
});
export type CodeIntelSemanticTokensInput = typeof CodeIntelSemanticTokensInput.Type;

export const CodeSemanticTokensLegend = Schema.Struct({
  tokenTypes: Schema.Array(Schema.String),
  tokenModifiers: Schema.Array(Schema.String),
});
export type CodeSemanticTokensLegend = typeof CodeSemanticTokensLegend.Type;

export const CodeIntelSemanticTokensResult = Schema.Union([
  Schema.Struct({
    legend: CodeSemanticTokensLegend,
    /** LSP's packed relative encoding: five integers a token. */
    data: Schema.Array(NonNegativeInt),
    revision: Schema.String,
  }),
  /** The language server has no semantic tokens. */
  Schema.Struct({ legend: Schema.Null, revision: Schema.String }),
]);
export type CodeIntelSemanticTokensResult = typeof CodeIntelSemanticTokensResult.Type;

/** One edit of a text: LSP's `TextEdit`. */
export const CodeTextChange = Schema.Struct({
  range: CodeRange,
  text: Schema.String,
});
export type CodeTextChange = typeof CodeTextChange.Type;

export const CodeBufferSync = Schema.Union([
  /** The first sync, and the resend after `stale_buffer`. */
  Schema.TaggedStruct("open", {
    text: Schema.String.check(Schema.isMaxLength(CODE_INTEL_BUFFER_MAX_LENGTH)),
  }),
  /** Applied in order, each against the text the one before it left, starting from `base`. */
  Schema.TaggedStruct("change", {
    base: Schema.String,
    changes: Schema.Array(
      Schema.Struct({
        range: CodeRange,
        text: Schema.String.check(Schema.isMaxLength(CODE_INTEL_BUFFER_CHANGE_MAX_LENGTH)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(CODE_INTEL_BUFFER_MAX_CHANGES)),
  }),
]);
export type CodeBufferSync = typeof CodeBufferSync.Type;

export const CodeIntelSyncBufferInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  sync: CodeBufferSync,
  /** `fileContentRevision` of the text after the sync; a mismatch answers `stale_buffer`. */
  revision: Schema.String,
  /** `CodeDocument.scratch`: the text has no file. */
  scratch: Schema.optional(Schema.Boolean),
});
export type CodeIntelSyncBufferInput = typeof CodeIntelSyncBufferInput.Type;

const CODE_INTEL_SCOPE_PATHS_MAX = 64;
const CODE_INTEL_SCOPE_PATH_MAX_LENGTH = 512;
export const CODE_INTEL_SCOPE_PEEK_LINES = 6;
export const CODE_INTEL_SCOPE_NAMES_MAX = 24;
const CODE_INTEL_SCOPE_BESIDE_MAX = 12;

/** Where a section of a scratch document is checked: as if its lines sat at the end of `path`. */
export const CodeScopeAnchor = Schema.Struct({
  /** Workspace-relative, `.tsp` or `.tspx`. */
  path: Schema.String,
  exists: Schema.Boolean,
  namespace: Schema.String,
  /** One-based: the file's last line, where the section is read. Absent for a new file. */
  line: Schema.optional(PositiveInt),
});
export type CodeScopeAnchor = typeof CodeScopeAnchor.Type;

/** The language server's placement of a section: a path when it names one, and its namespace. */
export const CodeScopePlacement = Schema.Struct({
  path: Schema.optional(Schema.String),
  namespace: Schema.String,
});
export type CodeScopePlacement = typeof CodeScopePlacement.Type;

/**
 * What placed a section: a marker in its text, the server's name evidence, the server's model,
 * or nothing (the block's own names only).
 */
export const CodeScopeSource = Schema.Literals(["marker", "evidence", "model", "none"]);
export type CodeScopeSource = typeof CodeScopeSource.Type;

export const CodeScopeSection = Schema.Struct({
  range: CodeRange,
  source: CodeScopeSource,
  placement: CodeScopePlacement,
  /** Tied scopes the server weighed, when it reports them. */
  candidates: Schema.Array(CodeScopePlacement),
});
export type CodeScopeSection = typeof CodeScopeSection.Type;

export const CodeIntelScopesInput = Schema.Struct({
  /** A scratch document, synced. */
  document: CodeDocument,
  /** Paths the block's comments name, each answered in `anchors` at its index. */
  paths: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isMaxLength(CODE_INTEL_SCOPE_PATH_MAX_LENGTH)),
  ).check(Schema.isMaxLength(CODE_INTEL_SCOPE_PATHS_MAX)),
});
export type CodeIntelScopesInput = typeof CodeIntelScopesInput.Type;

export const CodeIntelScopesResult = Schema.Struct({
  /** `null`: not a workspace path the server may read, or not a TSP file. */
  anchors: Schema.Array(Schema.NullOr(CodeScopeAnchor)),
  sections: Schema.Array(CodeScopeSection),
  revision: Schema.String,
});
export type CodeIntelScopesResult = typeof CodeIntelScopesResult.Type;

export const CodeIntelScopePeekInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(CODE_INTEL_SCOPE_PATH_MAX_LENGTH)),
});
export type CodeIntelScopePeekInput = typeof CodeIntelScopePeekInput.Type;

export const CodeScopeName = Schema.Struct({
  name: Schema.String,
  kind: CodeSymbolKind,
  /** A signature or a type, one line. */
  type: Schema.optional(Schema.String),
});
export type CodeScopeName = typeof CodeScopeName.Type;

/** What a chip's card shows: the file's last lines, or for a new file what sits beside it. */
export const CodeIntelScopePeekResult = Schema.Struct({
  anchor: CodeScopeAnchor,
  /** Zero-based line of `text[0]`. */
  startLine: NonNegativeInt,
  text: Schema.Array(Schema.String.check(Schema.isMaxLength(CODE_INTEL_LINE_TEXT_MAX_LENGTH))).check(
    Schema.isMaxLength(CODE_INTEL_SCOPE_PEEK_LINES),
  ),
  /** TSP files in the folder, for a new file. */
  beside: Schema.Array(Schema.String).check(Schema.isMaxLength(CODE_INTEL_SCOPE_BESIDE_MAX)),
  /** The file's own declarations, then what its namespace gives from other files. */
  names: Schema.Array(CodeScopeName).check(Schema.isMaxLength(CODE_INTEL_SCOPE_NAMES_MAX)),
});
export type CodeIntelScopePeekResult = typeof CodeIntelScopePeekResult.Type;

export const CodeIntelSyncBufferResult = Schema.Struct({ revision: Schema.String });
export type CodeIntelSyncBufferResult = typeof CodeIntelSyncBufferResult.Type;

export const CodeCompletionKind = Schema.Literals([
  ...CodeSymbolKind.literals,
  "keyword",
  "snippet",
  "text",
  "value",
  "file",
  "folder",
  "operator",
]);
export type CodeCompletionKind = typeof CodeCompletionKind.Type;

const AdditionalEdits = Schema.Array(CodeTextChange).check(
  Schema.isMaxLength(CODE_INTEL_ADDITIONAL_EDITS_MAX),
);

export const CodeCompletionItem = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(CODE_INTEL_COMPLETION_LABEL_MAX_LENGTH)),
  kind: CodeCompletionKind,
  /** One line: a signature or a type. */
  detail: Schema.optional(
    Schema.String.check(Schema.isMaxLength(CODE_INTEL_COMPLETION_DETAIL_MAX_LENGTH)),
  ),
  /** What accepting it writes, as plain text: snippet placeholders are resolved to their defaults. */
  edit: Schema.Struct({
    range: CodeRange,
    text: Schema.String.check(Schema.isMaxLength(CODE_INTEL_COMPLETION_EDIT_MAX_LENGTH)),
  }),
  /** What the typed word is matched against; the label when absent. */
  filterText: Schema.optional(Schema.String),
  sortText: Schema.optional(Schema.String),
  deprecated: Schema.optional(Schema.Boolean),
  /** Edits elsewhere in the file (an import), when the list already carries them. */
  additionalEdits: Schema.optional(AdditionalEdits),
});
export type CodeCompletionItem = typeof CodeCompletionItem.Type;

export const CodeIntelCompletionInput = Schema.Struct({
  document: CodeDocument,
  position: CodePosition,
  /** The character typed that asked for the list; absent when the user asked by key or by typing a word. */
  triggerCharacter: Schema.optional(Schema.String.check(Schema.isMaxLength(4))),
});
export type CodeIntelCompletionInput = typeof CodeIntelCompletionInput.Type;

export const CodeIntelCompletionResult = Schema.Struct({
  /** Names this list to `completionItem`; the server keeps a few lists a connection. */
  listId: Schema.String,
  items: Schema.Array(CodeCompletionItem).check(
    Schema.isMaxLength(CODE_INTEL_COMPLETION_MAX_ITEMS),
  ),
  /** The server or the cap left items out: typing on asks again instead of filtering. */
  isIncomplete: Schema.Boolean,
  revision: Schema.String,
});
export type CodeIntelCompletionResult = typeof CodeIntelCompletionResult.Type;

export const CodeIntelCompletionItemInput = Schema.Struct({
  document: CodeDocument,
  listId: Schema.String,
  index: NonNegativeInt.check(Schema.isLessThan(CODE_INTEL_COMPLETION_MAX_ITEMS)),
});
export type CodeIntelCompletionItemInput = typeof CodeIntelCompletionItemInput.Type;

export const CodeIntelCompletionItemResult = Schema.Struct({
  detail: Schema.optional(
    Schema.String.check(Schema.isMaxLength(CODE_INTEL_SIGNATURE_LABEL_MAX_LENGTH)),
  ),
  documentation: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(CODE_INTEL_DOCUMENTATION_MAX_LENGTH)),
  ),
  additionalEdits: Schema.optional(AdditionalEdits),
});
export type CodeIntelCompletionItemResult = typeof CodeIntelCompletionItemResult.Type;

export const CodeSignature = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(CODE_INTEL_SIGNATURE_LABEL_MAX_LENGTH)),
  documentation: Schema.optional(
    Schema.String.check(Schema.isMaxLength(CODE_INTEL_DOCUMENTATION_MAX_LENGTH)),
  ),
  /** Each parameter as UTF-16 offsets into `label`. */
  parameters: Schema.Array(Schema.Struct({ start: NonNegativeInt, end: NonNegativeInt })),
  activeParameter: Schema.optional(NonNegativeInt),
});
export type CodeSignature = typeof CodeSignature.Type;

export const CodeIntelSignatureHelpInput = Schema.Struct({
  document: CodeDocument,
  position: CodePosition,
  triggerCharacter: Schema.optional(Schema.String.check(Schema.isMaxLength(4))),
  /** The box is already showing: the server may keep its choice of signature. */
  isRetrigger: Schema.Boolean,
});
export type CodeIntelSignatureHelpInput = typeof CodeIntelSignatureHelpInput.Type;

export const CodeIntelSignatureHelpResult = Schema.Struct({
  signatures: Schema.Array(CodeSignature).check(Schema.isMaxLength(CODE_INTEL_SIGNATURES_MAX)),
  activeSignature: NonNegativeInt,
  activeParameter: Schema.optional(NonNegativeInt),
  revision: Schema.String,
});
export type CodeIntelSignatureHelpResult = typeof CodeIntelSignatureHelpResult.Type;

export const CodeDiagnosticSeverity = Schema.Literals(["error", "warning", "info", "hint"]);
export type CodeDiagnosticSeverity = typeof CodeDiagnosticSeverity.Type;

export const CodeDiagnostic = Schema.Struct({
  range: CodeRange,
  severity: CodeDiagnosticSeverity,
  message: Schema.String.check(Schema.isMaxLength(CODE_INTEL_DIAGNOSTIC_MESSAGE_MAX_LENGTH)),
  code: Schema.optional(Schema.String),
  /** Who reported it: "tsp", "ts". */
  source: Schema.optional(Schema.String),
});
export type CodeDiagnostic = typeof CodeDiagnostic.Type;

export const CodeIntelDiagnosticsResult = Schema.Struct({
  diagnostics: Schema.Array(CodeDiagnostic).check(Schema.isMaxLength(CODE_INTEL_DIAGNOSTICS_MAX)),
  /** More problems than the cap were reported. */
  truncated: Schema.Boolean,
  revision: Schema.String,
});
export type CodeIntelDiagnosticsResult = typeof CodeIntelDiagnosticsResult.Type;

export const CodeIntelOnTypeFormattingInput = Schema.Struct({
  document: CodeDocument,
  position: CodePosition,
  character: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  /** The editor's indent: spaces, and how many. */
  tabSize: PositiveInt.check(Schema.isLessThanOrEqualTo(16)),
  insertSpaces: Schema.Boolean,
});
export type CodeIntelOnTypeFormattingInput = typeof CodeIntelOnTypeFormattingInput.Type;

export const CodeIntelFormatInput = Schema.Struct({
  document: CodeDocument,
  tabSize: PositiveInt.check(Schema.isLessThanOrEqualTo(16)),
  insertSpaces: Schema.Boolean,
});
export type CodeIntelFormatInput = typeof CodeIntelFormatInput.Type;

export const CodeIntelTextEditsResult = Schema.Struct({
  /** Against the text of `revision`; a client whose text moved on drops them. */
  edits: Schema.Array(CodeTextChange).check(Schema.isMaxLength(CODE_INTEL_TEXT_EDITS_MAX)),
  revision: Schema.String,
});
export type CodeIntelTextEditsResult = typeof CodeIntelTextEditsResult.Type;

export const CodeIntelErrorReason = Schema.Literals([
  "unsupported_language",
  "server_unavailable",
  "server_failed",
  "timeout",
  "stale_document",
  "file_too_large",
  "not_found",
  "path_not_allowed",
  /** The buffer's base or result revision is not the server's: resend the whole text once. */
  "stale_buffer",
]);
export type CodeIntelErrorReason = typeof CodeIntelErrorReason.Type;

export class CodeIntelError extends Schema.TaggedError<CodeIntelError>()("CodeIntelError", {
  reason: CodeIntelErrorReason,
  message: Schema.String,
}) {}
