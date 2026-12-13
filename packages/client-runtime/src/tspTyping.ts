import rules from "./tspEditing/tsp-editing.json" with { type: "json" };
import { createKeyHandler, type TspAutoPair } from "./tspEditing/tsp-editing.mjs";

// TSP's own typing module and rules, vendored: tspEditing/README.md names the commit.
// This file only adapts the editor's per-key hook to the module's whole-keystroke API.

export type TspLanguage = "tsp" | "tspx";

interface Position {
  readonly line: number;
  readonly character: number;
}

/** What the editor's `typing` option receives: one key at a single collapsed caret. */
export interface TypingInput {
  readonly key:
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "enter" }
    | { readonly kind: "backspace" };
  readonly position: Position;
  readonly lineCount: number;
  lineAt(line: number): string;
  /** The document's version before the key; an unexpected one means a change made elsewhere. */
  readonly version: number;
}

export interface TypingResult {
  readonly edits: ReadonlyArray<{
    readonly range: { readonly start: Position; readonly end: Position };
    readonly newText: string;
  }>;
  readonly caret: Position;
}

/** A tracked closer in document positions, so it survives the window moving between keys. */
interface DocumentPair {
  readonly start: Position;
  readonly end: Position;
  readonly open: string;
  readonly close: string;
  readonly consumed: number;
}

/** Enough lines before the caret for the trailing-comma probe, which looks back 64 lines. */
const LOOKBACK_LINES = rules.brokenList.maxLookbackLines + 1;

/**
 * The first line the module needs. It reads nothing after the caret's line, and every probe
 * stops at the first line that takes the prefix past `maxContextUnits`. The module joins and
 * scans all it is given, so a whole document would cost every key in proportion to the file.
 */
function windowStart(input: TypingInput): number {
  let units = 0;
  for (let line = input.position.line - 1; line >= 0; line--) {
    units += input.lineAt(line).length + 1;
    if (units > rules.maxContextUnits) {
      return Math.max(0, Math.min(line, input.position.line - LOOKBACK_LINES));
    }
  }
  return 0;
}

function offsetIn(text: string, first: number, position: Position): number {
  let offset = 0;
  for (let line = first; line < position.line; line++) offset = text.indexOf("\n", offset) + 1;
  return offset + position.character;
}

function positionIn(text: string, first: number, offset: number): Position {
  const before = text.slice(0, offset);
  return {
    line: first + before.split("\n").length - 1,
    character: offset - before.lastIndexOf("\n") - 1,
  };
}

/**
 * The one edit that turns `before` into `after`, by their common prefix and suffix. The module
 * edits only the caret's line and the one above it, so the compare starts at `from` when the text
 * before it is unchanged: a native compare, where a character loop over 64 Ki costs a third of
 * the budget.
 */
function minimalEdit(before: string, after: string, from: number) {
  const limit = Math.min(before.length, after.length);
  let prefix = after.startsWith(before.slice(0, from)) ? from : 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    start: prefix,
    end: before.length - suffix,
    newText: after.slice(prefix, after.length - suffix),
  };
}

const KEY_NAMES = { enter: "\n", backspace: "Backspace" } as const;

/**
 * The editor's `typing` option for one TSP document. Keys the module answers as the editor would
 * (a plain character, a plain Backspace) are left to the editor, which keeps its undo grouping and
 * soft-tab delete; the module's pair state still follows them.
 */
export function createTspTyping(language: TspLanguage) {
  const handle = createKeyHandler(rules, language);
  let pairs: ReadonlyArray<DocumentPair> = [];
  let expectedVersion: number | undefined;

  return (input: TypingInput): TypingResult | undefined => {
    if (input.version !== expectedVersion) pairs = [];
    const { key, position } = input;
    const first = windowStart(input);
    const lines: string[] = [];
    for (let line = first; line <= position.line; line++) lines.push(input.lineAt(line));
    const before = lines.join("\n");
    const tracked: TspAutoPair[] = pairs
      .filter((pair) => pair.start.line >= first && pair.end.line <= position.line)
      .map((pair) => ({
        ...pair,
        start: offsetIn(before, first, pair.start),
        end: offsetIn(before, first, pair.end),
      }));

    const result = handle(
      lines,
      { line: position.line - first, character: position.character },
      key.kind === "text" ? key.text : KEY_NAMES[key.kind],
      tracked,
    );

    pairs = result.autoPairs.map((pair) => ({
      ...pair,
      start: positionIn(result.text, first, pair.start),
      end: positionIn(result.text, first, pair.end),
    }));
    const caretOffset = offsetIn(before, first, position);
    const lineAbove = Math.max(first, position.line - 1);
    const edit = minimalEdit(
      before,
      result.text,
      offsetIn(before, first, { line: lineAbove, character: 0 }),
    );
    const changed = edit.start !== edit.end || edit.newText !== "";
    expectedVersion = input.version + (changed ? 1 : 0);
    const linePrefix = lines.at(-1)!.slice(0, position.character);

    const plainInsert = edit.start === caretOffset && edit.end === caretOffset;
    if (key.kind === "text" && plainInsert && edit.newText === key.text) return undefined;
    if (key.kind === "backspace" && edit.newText === "" && edit.end === caretOffset) {
      // In leading whitespace the editor deletes a whole soft tab, which the pairs can't follow.
      if (/^[ \t]*$/.test(linePrefix)) expectedVersion = undefined;
      return undefined;
    }
    return {
      edits: changed
        ? [
            {
              range: {
                start: positionIn(before, first, edit.start),
                end: positionIn(before, first, edit.end),
              },
              newText: edit.newText,
            },
          ]
        : [],
      caret: { line: first + result.caret.line, character: result.caret.character },
    };
  };
}

/** `.tsp` is TSP; `.tspx`, whatever its inner extension, is a TSP template. */
export function tspLanguageOfPath(path: string): TspLanguage | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tspx")) return "tspx";
  if (lower.endsWith(".tsp")) return "tsp";
  return undefined;
}

export const TSP_INDENT_WIDTH = rules.indentWidth;

/** TSP has no line comment, so the line toggle wraps lines in the block comment. */
export function tspComments(language: TspLanguage) {
  const [open, close] = rules.languages[language].config.comments.blockComment;
  return { lineComment: null, blockComment: [open!, close!] as const };
}
