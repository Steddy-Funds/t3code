/** Reads language server answers as untrusted JSON and maps them to the contract's shapes. */
import {
  CODE_INTEL_COMPLETION_MAX_ITEMS,
  CODE_INTEL_DIAGNOSTICS_MAX,
  CODE_INTEL_TEXT_EDITS_MAX,
  type CodeCompletionItem,
  type CodeCompletionKind,
  type CodeDiagnostic,
  type CodeDiagnosticSeverity,
  type CodeHighlightKind,
  type CodePosition,
  type CodeRange,
  type CodeSignature,
  type CodeSymbol,
  type CodeSymbolKind,
  type CodeTextChange,
} from "@t3tools/contracts";

export interface LspLocation {
  readonly uri: string;
  readonly range: CodeRange;
}

export interface LspWorkspaceSymbol {
  readonly name: string;
  readonly kind: CodeSymbolKind;
  readonly containerName: string | undefined;
  readonly location: LspLocation;
}

const MAX_DOCUMENT_SYMBOLS = 5_000;
const MAX_SYMBOL_DEPTH = 32;
const MAX_HOVER_CHARS = 64 * 1024;

// LSP's SymbolKind, 1-based. Kinds the contract does not name are `other`.
const SYMBOL_KINDS: ReadonlyArray<CodeSymbolKind> = [
  "other",
  "file",
  "module",
  "namespace",
  "module",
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
  "other",
  "other",
  "other",
  "other",
  "other",
  "other",
  "other",
  "enumMember",
  "struct",
  "other",
  "other",
  "typeParameter",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const toPosition = (value: unknown): CodePosition | undefined =>
  isRecord(value) && isIndex(value.line) && isIndex(value.character)
    ? { line: value.line, character: value.character }
    : undefined;

export const toRange = (value: unknown): CodeRange | undefined => {
  if (!isRecord(value)) return undefined;
  const start = toPosition(value.start);
  const end = toPosition(value.end);
  return start === undefined || end === undefined ? undefined : { start, end };
};

const toLocation = (value: unknown): LspLocation | undefined => {
  if (!isRecord(value)) return undefined;
  // A link's selection range is the name itself; its full range is the whole declaration.
  const uri = value.targetUri ?? value.uri;
  const range = toRange(value.targetSelectionRange ?? value.targetRange ?? value.range);
  return typeof uri === "string" && range !== undefined ? { uri, range } : undefined;
};

/** `Location | Location[] | LocationLink[] | null`. */
export const toLocations = (result: unknown): ReadonlyArray<LspLocation> =>
  (Array.isArray(result) ? result : [result])
    .map(toLocation)
    .filter((location) => location !== undefined);

export const toSymbolKind = (kind: unknown): CodeSymbolKind =>
  (isIndex(kind) ? SYMBOL_KINDS[kind] : undefined) ?? "other";

/**
 * `DocumentSymbol[]` (a tree) or `SymbolInformation[]` (flat), bounded in size and depth. A flat
 * symbol names its own file: one in another file has no range in this one.
 */
export const toDocumentSymbols = (
  result: unknown,
  documentUri: string,
): ReadonlyArray<CodeSymbol> => {
  let remaining = MAX_DOCUMENT_SYMBOLS;
  const convert = (values: unknown, depth: number): Array<CodeSymbol> => {
    if (!Array.isArray(values) || depth > MAX_SYMBOL_DEPTH) return [];
    const symbols: Array<CodeSymbol> = [];
    for (const value of values) {
      if (remaining <= 0) break;
      if (!isRecord(value) || typeof value.name !== "string") continue;
      const flat = toLocation(value.location);
      if (flat !== undefined && flat.uri !== documentUri) continue;
      const range = toRange(value.range) ?? flat?.range;
      if (range === undefined) continue;
      remaining -= 1;
      symbols.push({
        name: value.name,
        ...(typeof value.detail === "string" && value.detail.length > 0
          ? { detail: value.detail }
          : {}),
        kind: toSymbolKind(value.kind),
        range,
        selectionRange: toRange(value.selectionRange) ?? range,
        children: convert(value.children, depth + 1),
      });
    }
    return symbols;
  };
  return convert(result, 0);
};

const markedString = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (!isRecord(value) || typeof value.value !== "string") return undefined;
  // `MarkedString`'s code form; `MarkupContent` carries `kind` and is already text.
  return typeof value.language === "string"
    ? `\`\`\`${value.language}\n${value.value}\n\`\`\``
    : value.value;
};

/** `MarkupContent | MarkedString | MarkedString[]`, as markdown. */
export const toHoverMarkdown = (contents: unknown): string | null => {
  const parts = (Array.isArray(contents) ? contents : [contents])
    .map(markedString)
    .filter((part) => part !== undefined && part.trim().length > 0);
  return parts.length === 0 ? null : parts.join("\n\n").slice(0, MAX_HOVER_CHARS);
};

const HIGHLIGHT_KINDS: Readonly<Record<number, CodeHighlightKind>> = { 2: "read", 3: "write" };

export const toHighlights = (
  result: unknown,
): ReadonlyArray<{ readonly range: CodeRange; readonly kind: CodeHighlightKind }> => {
  if (!Array.isArray(result)) return [];
  const highlights: Array<{ range: CodeRange; kind: CodeHighlightKind }> = [];
  for (const value of result) {
    const range = isRecord(value) ? toRange(value.range) : undefined;
    if (range === undefined || !isRecord(value)) continue;
    highlights.push({
      range,
      kind: (isIndex(value.kind) ? HIGHLIGHT_KINDS[value.kind] : undefined) ?? "text",
    });
  }
  return highlights;
};

/** `SymbolInformation[] | WorkspaceSymbol[]`; a symbol without a range is left out. */
export const toWorkspaceSymbols = (result: unknown): ReadonlyArray<LspWorkspaceSymbol> => {
  if (!Array.isArray(result)) return [];
  const symbols: Array<LspWorkspaceSymbol> = [];
  for (const value of result) {
    if (!isRecord(value) || typeof value.name !== "string") continue;
    const location = toLocation(value.location);
    if (location === undefined) continue;
    symbols.push({
      name: value.name,
      kind: toSymbolKind(value.kind),
      containerName:
        typeof value.containerName === "string" && value.containerName.length > 0
          ? value.containerName
          : undefined,
      location,
    });
  }
  return symbols;
};

const MAX_NAME_SEARCH_LINES = 64;
const IDENTIFIER_CHARACTER = /[\p{L}\p{N}_$]/u;
const STRING_LITERAL = /(["'`])(?:\\.|(?!\1).)*\1/g;

// `#` starts a Python comment, or a TypeScript private name.
const isCommentLine = (text: string, name: string) => {
  const code = text.trimStart();
  return (
    code.startsWith("//") ||
    code.startsWith("/*") ||
    (code.startsWith("#") && !name.startsWith("#"))
  );
};

/** A range that is exactly as wide as the name, on one line, already is the name. */
export const isNameRange = (range: CodeRange, name: string): boolean =>
  range.start.line === range.end.line &&
  range.end.character - range.start.character === name.length;

/**
 * Some servers (ty) place a workspace symbol at its whole declaration: decorators, keyword and
 * body. This finds the name in it, past decorator lines, so a jump lands on the name. The range
 * stays as it is when the name is not there.
 */
export const nameRange = (
  lines: ReadonlyArray<string>,
  range: CodeRange,
  name: string,
): CodeRange => {
  if (name.length === 0 || isNameRange(range, name)) return range;
  const lastLine = Math.min(range.end.line, range.start.line + MAX_NAME_SEARCH_LINES);
  let openDecoratorParens = 0;
  for (let line = range.start.line; line <= lastLine; line++) {
    const text = lines[line];
    if (text === undefined) break;
    // A decorator's arguments may span lines and name the symbol, as in `@register("Ledger")`.
    if (openDecoratorParens > 0 || text.trimStart().startsWith("@")) {
      const code = text.replace(STRING_LITERAL, "");
      openDecoratorParens = Math.max(
        0,
        openDecoratorParens + code.split("(").length - code.split(")").length,
      );
      continue;
    }
    if (isCommentLine(text, name)) continue;
    const end = line === range.end.line ? range.end.character : text.length;
    let index = text.indexOf(name, line === range.start.line ? range.start.character : 0);
    while (index >= 0 && index + name.length <= end) {
      const before = text[index - 1];
      const after = text[index + name.length];
      if (
        (before === undefined || !IDENTIFIER_CHARACTER.test(before)) &&
        (after === undefined || !IDENTIFIER_CHARACTER.test(after))
      ) {
        return {
          start: { line, character: index },
          end: { line, character: index + name.length },
        };
      }
      index = text.indexOf(name, index + 1);
    }
  }
  return range;
};

/** Exact name first, then names that start with the query, then the rest, each in server order. */
export const rankWorkspaceSymbols = <S extends { readonly name: string }>(
  symbols: ReadonlyArray<S>,
  query: string,
): ReadonlyArray<S> => {
  if (query.length === 0) return symbols;
  const lowerQuery = query.toLowerCase();
  const rank = (name: string) => {
    if (name === query) return 0;
    const lowerName = name.toLowerCase();
    if (lowerName === lowerQuery) return 1;
    if (name.startsWith(query)) return 2;
    return lowerName.startsWith(lowerQuery) ? 3 : 4;
  };
  return symbols
    .map((symbol, index) => ({ symbol, index, rank: rank(symbol.name) }))
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ symbol }) => symbol);
};

/** `SemanticTokens.data`: five non-negative integers a token; anything else is no tokens. */
export const toSemanticTokenData = (result: unknown): ReadonlyArray<number> => {
  const data = isRecord(result) ? result.data : undefined;
  return Array.isArray(data) && data.length % 5 === 0 && data.every(isIndex) ? data : [];
};

export const toSemanticTokensLegend = (
  provider: unknown,
):
  | { readonly tokenTypes: ReadonlyArray<string>; readonly tokenModifiers: ReadonlyArray<string> }
  | undefined => {
  const legend = isRecord(provider) ? provider.legend : undefined;
  if (!isRecord(legend)) return undefined;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  return { tokenTypes: strings(legend.tokenTypes), tokenModifiers: strings(legend.tokenModifiers) };
};

export const supportsRange = (provider: unknown): boolean =>
  isRecord(provider) && provider.range !== undefined && provider.range !== false;

// Wire caps the contract checks; an answer is cut to them here rather than refused there.
const MAX_LABEL_CHARS = 200;
const MAX_DETAIL_CHARS = 200;
const MAX_EDIT_CHARS = 2_000;
const MAX_ADDITIONAL_EDITS = 16;
const MAX_DOCUMENTATION_CHARS = 16 * 1024;
const MAX_SIGNATURES = 10;
const MAX_SIGNATURE_LABEL_CHARS = 1_000;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 2_000;
const MAX_TEXT_EDITS = CODE_INTEL_TEXT_EDITS_MAX;

// LSP's CompletionItemKind, 1-based.
const COMPLETION_KINDS: ReadonlyArray<CodeCompletionKind> = [
  "other",
  "text",
  "method",
  "function",
  "constructor",
  "field",
  "variable",
  "class",
  "interface",
  "module",
  "property",
  "value",
  "value",
  "enum",
  "keyword",
  "snippet",
  "value",
  "file",
  "other",
  "folder",
  "enumMember",
  "constant",
  "struct",
  "other",
  "operator",
  "typeParameter",
];

const DIAGNOSTIC_SEVERITIES: ReadonlyArray<CodeDiagnosticSeverity> = [
  "error",
  "error",
  "warning",
  "info",
  "hint",
];

const firstLine = (text: string, max: number) => {
  const newline = text.indexOf("\n");
  return (newline === -1 ? text : text.slice(0, newline)).trim().slice(0, max);
};

/**
 * A snippet as the text it inserts with every placeholder at its default: `${1:name}` is
 * `name`, `$1` and `$0` are nothing, `${2|a,b|}` is `a`. Tab stops are not kept.
 */
export function snippetToText(snippet: string): string {
  let out = "";
  for (let index = 0; index < snippet.length; index += 1) {
    const char = snippet[index];
    if (char === "\\" && index + 1 < snippet.length) {
      out += snippet[index + 1];
      index += 1;
    } else if (char === "$") {
      const rest = snippet.slice(index + 1);
      const bare = /^(\d+|[A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      if (bare !== null) {
        index += bare[0].length;
        continue;
      }
      if (!rest.startsWith("{")) {
        out += char;
        continue;
      }
      const [inner, closing] = braced(rest);
      out += inner;
      // Onto the closing brace; the loop steps past it.
      index += closing + 1;
    } else {
      out += char;
    }
  }
  return out;
}

/** `{...}` after a `$`: its default text, and the index of its closing brace in `rest`. */
function braced(rest: string): [string, number] {
  let depth = 0;
  let end = 0;
  for (; end < rest.length; end += 1) {
    if (rest[end] === "\\") {
      end += 1;
      continue;
    }
    if (rest[end] === "{") depth += 1;
    if (rest[end] === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const body = rest.slice(1, end);
  const choice = /^\d+\|([^,|]*)/.exec(body);
  if (choice !== null) return [choice[1] ?? "", end];
  const placeholder = /^(?:\d+|[A-Za-z_][A-Za-z0-9_]*):/.exec(body);
  return [placeholder === null ? "" : snippetToText(body.slice(placeholder[0].length)), end];
}

const toTextChange = (value: unknown): CodeTextChange | undefined => {
  if (!isRecord(value) || typeof value.newText !== "string") return undefined;
  const range = toRange(value.range);
  return range === undefined ? undefined : { range, text: value.newText };
};

/**
 * `TextEdit[]`. A set past the contract's cap is none at all: part of an edit set applied
 * alone would leave the text half changed.
 */
export const toTextEdits = (
  result: unknown,
  max: number = MAX_TEXT_EDITS,
): ReadonlyArray<CodeTextChange> => {
  const all = Array.isArray(result) ? result : [];
  if (all.length > max) return [];
  return all.map(toTextChange).filter((edit) => edit !== undefined);
};

export interface CompletionAnswer {
  readonly items: ReadonlyArray<CodeCompletionItem>;
  /** The server's own items, index for index with `items`, kept to resolve one later. */
  readonly raw: ReadonlyArray<unknown>;
  readonly isIncomplete: boolean;
}

/**
 * `CompletionItem[] | CompletionList`, sorted as the server asks and cut to the cap. `wordRange`
 * is what an item without its own edit replaces: the word being typed, up to the caret.
 */
export function toCompletion(result: unknown, wordRange: CodeRange): CompletionAnswer {
  const list = isRecord(result) && !Array.isArray(result) ? result : undefined;
  const items: ReadonlyArray<unknown> = Array.isArray(result)
    ? result
    : Array.isArray(list?.items)
      ? list.items
      : [];
  const defaults = isRecord(list?.itemDefaults) ? list.itemDefaults : {};
  const defaultRange = toEditRange(defaults.editRange) ?? wordRange;
  const defaultFormat = defaults.insertTextFormat;
  const mapped: Array<{
    readonly item: CodeCompletionItem;
    readonly raw: unknown;
    readonly key: string;
  }> = [];
  for (const raw of items) {
    if (!isRecord(raw) || typeof raw.label !== "string") continue;
    const format = raw.insertTextFormat ?? defaultFormat;
    const asText = (text: string) => (format === 2 ? snippetToText(text) : text);
    const own = isRecord(raw.textEdit) ? raw.textEdit : undefined;
    const range = toEditRange(own) ?? defaultRange;
    const text = asText(
      typeof own?.newText === "string"
        ? own.newText
        : typeof raw.insertText === "string"
          ? raw.insertText
          : raw.label,
    );
    const labelDetails = isRecord(raw.labelDetails) ? raw.labelDetails : {};
    const detailSource =
      typeof raw.detail === "string" && raw.detail.trim().length > 0
        ? raw.detail
        : [labelDetails.detail, labelDetails.description]
            .filter((part): part is string => typeof part === "string")
            .join(" ");
    const detail = firstLine(detailSource, MAX_DETAIL_CHARS);
    const additionalRaw = Array.isArray(raw.additionalTextEdits) ? raw.additionalTextEdits : [];
    // An item whose edit would not fit whole is left out rather than inserted in part.
    if (additionalRaw.length > MAX_ADDITIONAL_EDITS) continue;
    const additional = toTextEdits(additionalRaw);
    const tags = Array.isArray(raw.tags) ? raw.tags : [];
    const item: CodeCompletionItem = {
      label: raw.label.slice(0, MAX_LABEL_CHARS),
      kind: COMPLETION_KINDS[typeof raw.kind === "number" ? raw.kind : 0] ?? "other",
      ...(detail.length === 0 ? {} : { detail }),
      edit: { range, text },
      ...(typeof raw.filterText === "string" ? { filterText: raw.filterText } : {}),
      ...(typeof raw.sortText === "string" ? { sortText: raw.sortText } : {}),
      ...(raw.deprecated === true || tags.includes(1) ? { deprecated: true } : {}),
      ...(additional.length === 0 ? {} : { additionalEdits: additional }),
    };
    if (text.length > MAX_EDIT_CHARS) continue;
    mapped.push({ item, raw, key: item.sortText ?? item.label });
  }
  mapped.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const kept = mapped.slice(0, CODE_INTEL_COMPLETION_MAX_ITEMS);
  return {
    items: kept.map((entry) => entry.item),
    raw: kept.map((entry) => entry.raw),
    isIncomplete: list?.isIncomplete === true || mapped.length > kept.length,
  };
}

/** `Range`, or an `InsertReplaceEdit`'s insert range: the caret's text after it stays. */
const toEditRange = (value: unknown): CodeRange | undefined => {
  if (!isRecord(value)) return undefined;
  return toRange(value.insert) ?? toRange(value.range) ?? toRange(value);
};

/** A resolved `CompletionItem`'s documentation, detail and edits elsewhere. */
export function toCompletionDetails(item: unknown): {
  readonly detail: string | undefined;
  readonly documentation: string | null;
  readonly additionalEdits: ReadonlyArray<CodeTextChange>;
} {
  const record = isRecord(item) ? item : {};
  return {
    detail:
      typeof record.detail === "string" && record.detail.trim().length > 0
        ? record.detail.slice(0, MAX_SIGNATURE_LABEL_CHARS)
        : undefined,
    documentation: toHoverMarkdown(record.documentation)?.slice(0, MAX_DOCUMENTATION_CHARS) ?? null,
    additionalEdits: toTextEdits(record.additionalTextEdits, MAX_ADDITIONAL_EDITS),
  };
}

/** `SignatureHelp | null`, each parameter as offsets into its signature's label. */
export function toSignatureHelp(result: unknown): {
  readonly signatures: ReadonlyArray<CodeSignature>;
  readonly activeSignature: number;
  readonly activeParameter: number | undefined;
} {
  const help = isRecord(result) ? result : {};
  const signatures = (Array.isArray(help.signatures) ? help.signatures : [])
    .slice(0, MAX_SIGNATURES)
    .flatMap((value): Array<CodeSignature> => {
      if (!isRecord(value) || typeof value.label !== "string") return [];
      const label = value.label.slice(0, MAX_SIGNATURE_LABEL_CHARS);
      let searchFrom = 0;
      const parameters = (Array.isArray(value.parameters) ? value.parameters : []).flatMap(
        (parameter): Array<{ start: number; end: number }> => {
          if (!isRecord(parameter)) return [];
          const name = parameter.label;
          if (
            Array.isArray(name) &&
            isIndex(name[0]) &&
            isIndex(name[1]) &&
            name[0] <= name[1] &&
            name[1] <= label.length
          ) {
            searchFrom = name[1];
            return [{ start: name[0], end: name[1] }];
          }
          if (typeof name !== "string" || name.length === 0) return [];
          const start = label.indexOf(name, searchFrom);
          if (start === -1) return [];
          searchFrom = start + name.length;
          return [{ start, end: start + name.length }];
        },
      );
      const documentation = toHoverMarkdown(value.documentation)?.slice(0, MAX_DOCUMENTATION_CHARS);
      return [
        {
          label,
          ...(documentation === undefined ? {} : { documentation }),
          parameters,
          ...(isIndex(value.activeParameter) ? { activeParameter: value.activeParameter } : {}),
        },
      ];
    });
  const activeSignature = isIndex(help.activeSignature) ? help.activeSignature : 0;
  return {
    signatures,
    activeSignature: activeSignature < signatures.length ? activeSignature : 0,
    activeParameter: isIndex(help.activeParameter) ? help.activeParameter : undefined,
  };
}

/** `Diagnostic[]`, cut to the contract's cap. */
export function toDiagnostics(value: unknown): {
  readonly diagnostics: ReadonlyArray<CodeDiagnostic>;
  readonly truncated: boolean;
} {
  const all = Array.isArray(value) ? value : [];
  const diagnostics = all
    .slice(0, CODE_INTEL_DIAGNOSTICS_MAX)
    .flatMap((item): Array<CodeDiagnostic> => {
      if (!isRecord(item) || typeof item.message !== "string") return [];
      const range = toRange(item.range);
      if (range === undefined) return [];
      const code =
        typeof item.code === "string" || typeof item.code === "number"
          ? String(item.code)
          : undefined;
      return [
        {
          range,
          severity:
            DIAGNOSTIC_SEVERITIES[typeof item.severity === "number" ? item.severity : 1] ?? "error",
          message: item.message.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS),
          ...(code === undefined ? {} : { code }),
          ...(typeof item.source === "string" ? { source: item.source } : {}),
        },
      ];
    });
  return { diagnostics, truncated: all.length > CODE_INTEL_DIAGNOSTICS_MAX };
}

const WORD_CHARACTER = /[\p{L}\p{N}_$]/u;

/** The word ending at `position` on its line, as the range an item without its own edit replaces. */
export function wordRangeBefore(lineText: string, position: CodePosition): CodeRange {
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && WORD_CHARACTER.test(lineText[start - 1] ?? "")) start -= 1;
  return { start: { line: position.line, character: start }, end: position };
}
