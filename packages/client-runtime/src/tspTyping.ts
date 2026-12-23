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
  offsetAt(position: Position): number;
  positionAt(offset: number): Position;
}

export interface TypingResult {
  readonly edits: ReadonlyArray<{
    readonly range: { readonly start: Position; readonly end: Position };
    readonly newText: string;
  }>;
  readonly caret: Position;
}

/** A document change as the editor's `onChange` reports it, in offsets before the change. */
export interface DocumentChange {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const TEMPLATE_CLOSER = new RegExp(rules.templateClose.closer);

/** A tracked closer in document offsets; the module takes and returns them relative to its text. */
type DocumentPair = TspAutoPair;

/** The module's own rule for a tracked pair across an edit: kept unless the edit cuts into it. */
function remapPairs(
  pairs: ReadonlyArray<DocumentPair>,
  change: DocumentChange,
): ReadonlyArray<DocumentPair> {
  const { start: from, end: to } = change;
  const delta = change.text.length - (to - from);
  return pairs
    .filter(
      (pair) =>
        to <= pair.start ||
        from >= pair.end + pair.close.length ||
        (from >= pair.start + pair.open.length && to <= pair.end),
    )
    .map((pair) => ({
      ...pair,
      start: to <= pair.start ? pair.start + delta : pair.start,
      end: to <= pair.end ? pair.end + delta : pair.end,
    }));
}

function shiftPairs(pairs: ReadonlyArray<DocumentPair>, by: number): TspAutoPair[] {
  return pairs.map((pair) => ({ ...pair, start: pair.start + by, end: pair.end + by }));
}

/**
 * Keys whose answer reads text above the caret's line: Enter and `>` (pipe break, comma, template
 * closer), and the last character of an opener barred from strings or comments. The module joins
 * and scans every line it is given, so the others get only the caret's line and the one above.
 */
function contextKeys(language: TspLanguage): ReadonlySet<string> {
  const keys = new Set(["\n", ">"]);
  for (const pair of rules.languages[language].config.autoClosingPairs) {
    if ("notIn" in pair && pair.notIn.length > 0) keys.add(pair.open.at(-1)!);
  }
  return keys;
}

// Past the prefix limit TSP declines pairing, pipe and comma probes. Only template
// closers can still match a nearby opener without scanning back to the start.
function contextStart(input: TypingInput, typed: string): number | undefined {
  const { line, character } = input.position;
  const start = input.offsetAt({ line, character: 0 });
  if (start <= rules.maxContextUnits) return 0;
  if (typed !== ">") return undefined;
  const text = input.lineAt(line);
  if (!TEMPLATE_CLOSER.test(text.slice(0, character) + typed + text.slice(character)))
    return undefined;
  return input.positionAt(start - rules.maxContextUnits - 1).line;
}

/**
 * The one edit that turns `before` into `after`, by their common prefix and suffix. The module
 * edits only the caret's line and the one above, so the compare starts at `from` when the text
 * before it is unchanged: one native compare, where a character loop over 64 Ki costs a third of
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
    text: after.slice(prefix, after.length - suffix),
  };
}

/** The editor's own answer to the key, which the module's answer may equal. */
function plainAction(before: string, caret: number, key: TypingInput["key"]) {
  if (key.kind === "text") {
    return {
      text: before.slice(0, caret) + key.text + before.slice(caret),
      caret: caret + key.text.length,
    };
  }
  if (key.kind === "backspace") {
    const width = /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(before.slice(0, caret)) ? 2 : 1;
    const from = Math.max(0, caret - width);
    return { text: before.slice(0, from) + before.slice(caret), caret: from };
  }
  return undefined;
}

const KEY_NAMES = { enter: "\n", backspace: "Backspace" } as const;

/**
 * The editor options for one TSP document: `typing` answers keys through TSP's module, and
 * `onChange` carries its auto-closed pairs through every other change (paste, undo, the editor's
 * own typing). Keys the module answers as the editor would are left to the editor, which keeps its
 * undo grouping and soft-tab delete.
 */
export function createTspTyping(language: TspLanguage) {
  const handle = createKeyHandler(rules, language);
  const pastLimit = createKeyHandler({ ...rules, maxContextUnits: 0 }, language);
  const needsContext = contextKeys(language);
  let pairs: ReadonlyArray<DocumentPair> = [];
  /** Our own edit, about to reach `onChange`, and the pairs as they stand after it. */
  let pending: { change: DocumentChange; pairs: ReadonlyArray<DocumentPair> } | undefined;

  const typing = (input: TypingInput): TypingResult | undefined => {
    pending = undefined;
    const { key, position } = input;
    // Literal text that spells a command name the module reserves.
    if (key.kind === "text" && key.text === KEY_NAMES.backspace) return undefined;
    const typed = key.kind === "text" ? key.text : KEY_NAMES[key.kind];
    const local = Math.max(0, position.line - 1);
    const context = needsContext.has(typed) ? contextStart(input, typed) : local;
    const first = context ?? local;
    const lines: string[] = [];
    for (let line = first; line <= position.line; line++) lines.push(input.lineAt(line));
    const base = input.offsetAt({ line: first, character: 0 });
    const before = lines.join("\n");
    const caret = input.offsetAt(position) - base;

    const result = (context === undefined ? pastLimit : handle)(
      lines,
      { line: position.line - first, character: position.character },
      typed,
      shiftPairs(pairs, -base),
    );

    let resultCaret = result.caret.character;
    for (let line = 0, at = 0; line < result.caret.line; line++) {
      at = result.text.indexOf("\n", at) + 1;
      resultCaret = at + result.caret.character;
    }
    const plain = plainAction(before, caret, key);
    if (plain !== undefined && plain.text === result.text && plain.caret === resultCaret) {
      return undefined;
    }
    const nextPairs = shiftPairs(result.autoPairs, base);
    const lineAbove = Math.max(first, position.line - 1);
    const edit = minimalEdit(
      before,
      result.text,
      input.offsetAt({ line: lineAbove, character: 0 }) - base,
    );
    const caretAfter = { line: first + result.caret.line, character: result.caret.character };
    if (edit.start === edit.end && edit.text === "") {
      pairs = nextPairs;
      return { edits: [], caret: caretAfter };
    }
    const change = { start: base + edit.start, end: base + edit.end, text: edit.text };
    pending = { change, pairs: nextPairs };
    return {
      edits: [
        {
          range: { start: input.positionAt(change.start), end: input.positionAt(change.end) },
          newText: change.text,
        },
      ],
      caret: caretAfter,
    };
  };

  const onChange = (event: { readonly changes: ReadonlyArray<DocumentChange> }) => {
    const own = pending;
    pending = undefined;
    const [only] = event.changes;
    if (
      own !== undefined &&
      event.changes.length === 1 &&
      only!.start === own.change.start &&
      only!.end === own.change.end &&
      only!.text === own.change.text
    ) {
      pairs = own.pairs;
      return;
    }
    for (const change of [...event.changes].sort((a, b) => b.start - a.start)) {
      pairs = remapPairs(pairs, change);
    }
  };

  return { typing, onChange };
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
