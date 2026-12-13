/**
 * Answers a typed key from a language's rules, the way VS Code reads a
 * language-configuration file: Enter rules, a closer moving back out, auto-closed
 * pairs, and a language's own on-type edits. It holds no language's rules itself.
 */

export interface TypingPosition {
  readonly line: number;
  readonly character: number;
}

export interface TypingEdit {
  readonly range: { readonly start: TypingPosition; readonly end: TypingPosition };
  readonly newText: string;
}

/** A read-only view of a document's lines, without line breaks. */
export interface TypingDocument {
  readonly lineCount: number;
  lineAt(line: number): string;
}

export type TypingKey =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "enter" }
  | { readonly kind: "backspace" };

/** A closer this interpreter inserted, found again by its distance from the line's end. */
export interface AutoClosedPair {
  readonly line: number;
  readonly fromEnd: number;
  readonly close: string;
}

export interface TypingInput extends TypingDocument {
  readonly key: TypingKey;
  readonly position: TypingPosition;
  /** Whether the character at this position is in a string, comment or regexp. */
  inStringOrComment(line: number, character: number): boolean;
  readonly autoClosed?: ReadonlyArray<AutoClosedPair>;
}

/** One edit in the document's coordinates before the key, and the caret after it. */
export interface TypingResult {
  readonly edits: ReadonlyArray<TypingEdit>;
  readonly caret: TypingPosition;
  readonly autoClosed: ReadonlyArray<AutoClosedPair>;
}

export type IndentAction = "none" | "indent" | "indentOutdent" | "outdent";

export interface OnEnterRule {
  readonly beforeText: RegExp;
  readonly afterText?: RegExp | undefined;
  readonly previousLineText?: RegExp | undefined;
  readonly action: {
    readonly indent: IndentAction;
    readonly appendText?: string | undefined;
    readonly removeText?: number | undefined;
  };
}

export interface AutoClosingPair {
  readonly open: string;
  readonly close: string;
  /** The tokenizer tells strings from comments only together, so either entry excludes both. */
  readonly notIn: boolean;
}

export interface OnTypeContext {
  readonly indentWidth: number;
  /** The tokenizer's answer for the document before the key: exact up to the caret's line. */
  inStringOrComment(line: number, character: number): boolean;
}

/**
 * A language's own edits after a key, in the document as it stands once the key is applied:
 * VS Code's on-type formatting. `key` is the typed text, `"\n"` for Enter.
 */
export type OnTypeEdits = (
  document: TypingDocument,
  position: TypingPosition,
  key: string,
  context: OnTypeContext,
) => ReadonlyArray<TypingEdit>;

export interface TypingRules {
  readonly indentWidth: number;
  readonly onEnterRules: ReadonlyArray<OnEnterRule>;
  readonly increaseIndentPattern?: RegExp | undefined;
  readonly decreaseIndentPattern?: RegExp | undefined;
  readonly autoClosingPairs: ReadonlyArray<AutoClosingPair>;
  readonly autoCloseBefore: string;
  readonly onType?: OnTypeEdits | undefined;
}

/** VS Code's `language-configuration.json` fields this interpreter reads, as written in JSON. */
export interface LanguageConfiguration {
  readonly onEnterRules?: ReadonlyArray<{
    readonly beforeText: string;
    readonly afterText?: string;
    readonly previousLineText?: string;
    readonly action: { readonly indent: string; readonly appendText?: string; readonly removeText?: number };
  }>;
  readonly indentationRules?: {
    readonly increaseIndentPattern?: string;
    readonly decreaseIndentPattern?: string;
  };
  readonly autoClosingPairs?: ReadonlyArray<{
    readonly open: string;
    readonly close: string;
    readonly notIn?: ReadonlyArray<string>;
  }>;
  readonly autoCloseBefore?: string;
}

const DEFAULT_AUTO_CLOSE_BEFORE = ";:.,=}])> \n\t";
const INDENT_ACTIONS: ReadonlyArray<IndentAction> = ["none", "indent", "indentOutdent", "outdent"];

function indentAction(value: string): IndentAction {
  const action = INDENT_ACTIONS.find((candidate) => candidate === value);
  if (action === undefined) throw new Error(`Unknown onEnter indent action: ${value}`);
  return action;
}

function optionalPattern(source: string | undefined): RegExp | undefined {
  return source === undefined ? undefined : new RegExp(source);
}

export function compileTypingRules(
  configuration: LanguageConfiguration,
  options: { readonly indentWidth: number; readonly onType?: OnTypeEdits },
): TypingRules {
  return {
    indentWidth: options.indentWidth,
    onEnterRules: (configuration.onEnterRules ?? []).map((rule) => ({
      beforeText: new RegExp(rule.beforeText),
      afterText: optionalPattern(rule.afterText),
      previousLineText: optionalPattern(rule.previousLineText),
      action: {
        indent: indentAction(rule.action.indent),
        appendText: rule.action.appendText,
        removeText: rule.action.removeText,
      },
    })),
    increaseIndentPattern: optionalPattern(configuration.indentationRules?.increaseIndentPattern),
    decreaseIndentPattern: optionalPattern(configuration.indentationRules?.decreaseIndentPattern),
    autoClosingPairs: (configuration.autoClosingPairs ?? []).map((pair) => ({
      open: pair.open,
      close: pair.close,
      notIn: (pair.notIn?.length ?? 0) > 0,
    })),
    autoCloseBefore: configuration.autoCloseBefore ?? DEFAULT_AUTO_CLOSE_BEFORE,
    onType: options.onType,
  };
}

function leadingWhitespace(text: string): string {
  return /^[ \t]*/.exec(text)![0];
}

function indentColumns(whitespace: string, tabSize: number): number {
  let columns = 0;
  for (const char of whitespace) columns += char === "\t" ? tabSize - (columns % tabSize) : 1;
  return columns;
}

/** VS Code's `normalizeIndentation`, keeping tabs when the reference indent uses them. */
function normalizeIndentation(text: string, useTabs: boolean, tabSize: number): string {
  const whitespace = leadingWhitespace(text);
  const columns = indentColumns(whitespace, tabSize);
  const indent = useTabs
    ? "\t".repeat(Math.floor(columns / tabSize)) + " ".repeat(columns % tabSize)
    : " ".repeat(columns);
  return indent + text.slice(whitespace.length);
}

function outdent(whitespace: string, useTabs: boolean, tabSize: number): string {
  const columns = Math.max(0, indentColumns(whitespace, tabSize) - tabSize);
  return normalizeIndentation(" ".repeat(columns), useTabs, tabSize);
}

/** The lines `[startLine, startLine + lineCount)` of the document, rewritten as `text`. */
interface Draft {
  readonly startLine: number;
  readonly lineCount: number;
  readonly text: string;
  readonly caret: number;
}

function draftLines(document: TypingDocument, startLine: number, lineCount: number): string {
  const lines: string[] = [];
  for (let line = startLine; line < startLine + lineCount; line++) lines.push(document.lineAt(line));
  return lines.join("\n");
}

/** Replaces `[from, to)` of the caret's line and puts the caret `caretAfter` past `from`. */
function lineDraft(
  input: TypingInput,
  from: number,
  to: number,
  newText: string,
  caretAfter: number,
): Draft {
  const text = input.lineAt(input.position.line);
  return {
    startLine: input.position.line,
    lineCount: 1,
    text: text.slice(0, from) + newText + text.slice(to),
    caret: from + caretAfter,
  };
}

function draftView(document: TypingDocument, draft: Draft): TypingDocument {
  const lines = draft.text.split("\n");
  return {
    lineCount: document.lineCount - draft.lineCount + lines.length,
    lineAt: (line) => {
      if (line < draft.startLine) return document.lineAt(line);
      const index = line - draft.startLine;
      if (index < lines.length) return lines[index]!;
      return document.lineAt(line - lines.length + draft.lineCount);
    },
  };
}

function draftPosition(draft: Draft, offset: number): TypingPosition {
  const before = draft.text.slice(0, offset);
  return {
    line: draft.startLine + before.split("\n").length - 1,
    character: offset - before.lastIndexOf("\n") - 1,
  };
}

/** Grows the draft to cover `[first, last]` in its own line numbering. */
function coverLines(document: TypingDocument, draft: Draft, first: number, last: number): Draft {
  const draftLineCount = draft.text.split("\n").length;
  const above = Math.max(0, draft.startLine - first);
  const below = Math.max(0, last - (draft.startLine + draftLineCount - 1));
  if (above === 0 && below === 0) return draft;
  const head = above > 0 ? draftLines(document, draft.startLine - above, above) + "\n" : "";
  const baseEnd = draft.startLine + draft.lineCount;
  const tail = below > 0 ? "\n" + draftLines(document, baseEnd, below) : "";
  return {
    startLine: draft.startLine - above,
    lineCount: draft.lineCount + above + below,
    text: head + draft.text + tail,
    caret: draft.caret + head.length,
  };
}

function draftOffset(draft: Draft, position: TypingPosition): number {
  let offset = 0;
  for (let line = draft.startLine; line < position.line; line++) {
    offset = draft.text.indexOf("\n", offset) + 1;
  }
  return offset + position.character;
}

/** Applies edits given in the draft's own coordinates, carrying the caret through them. */
function applyToDraft(
  document: TypingDocument,
  draft: Draft,
  edits: ReadonlyArray<TypingEdit>,
): Draft {
  if (edits.length === 0) return draft;
  const first = Math.min(...edits.map((edit) => edit.range.start.line));
  const last = Math.max(...edits.map((edit) => edit.range.end.line));
  const next = coverLines(document, draft, first, last);
  const ranges = edits
    .map((edit) => ({
      start: draftOffset(next, edit.range.start),
      end: draftOffset(next, edit.range.end),
      newText: edit.newText,
    }))
    .toSorted((a, b) => b.start - a.start);
  let { text, caret } = next;
  for (const { start, end, newText } of ranges) {
    text = text.slice(0, start) + newText + text.slice(end);
    if (end <= caret) caret += newText.length - (end - start);
    else if (start < caret) caret = start + newText.length;
  }
  return { ...next, text, caret };
}

/** The draft as one minimal edit against the document before the key. */
function toResult(
  document: TypingDocument,
  draft: Draft,
  autoClosed: ReadonlyArray<AutoClosedPair>,
): TypingResult {
  const original = draftLines(document, draft.startLine, draft.lineCount);
  const limit = Math.min(original.length, draft.text.length);
  let prefix = 0;
  while (prefix < limit && original[prefix] === draft.text[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    original[original.length - 1 - suffix] === draft.text[draft.text.length - 1 - suffix]
  ) {
    suffix++;
  }
  const originalDraft: Draft = { ...draft, text: original };
  const edits: TypingEdit[] =
    prefix === original.length && prefix === draft.text.length
      ? []
      : [
          {
            range: {
              start: draftPosition(originalDraft, prefix),
              end: draftPosition(originalDraft, original.length - suffix),
            },
            newText: draft.text.slice(prefix, draft.text.length - suffix),
          },
        ];
  return { edits, caret: draftPosition(draft, draft.caret), autoClosed };
}

function enterDraft(rules: TypingRules, input: TypingInput): Draft | undefined {
  const { line, character } = input.position;
  const text = input.lineAt(line);
  const before = text.slice(0, character);
  const after = text.slice(character);
  const previous = line > 0 ? input.lineAt(line - 1) : "";
  const rule = rules.onEnterRules.find(
    (candidate) =>
      candidate.beforeText.test(before) &&
      (candidate.afterText?.test(after) ?? true) &&
      (candidate.previousLineText?.test(previous) ?? true),
  );
  if (rule === undefined) return undefined;
  const tabSize = rules.indentWidth;
  const useTabs = text.startsWith("\t");
  // A tab, as VS Code appends: normalizing then aligns the new level to the next tab stop.
  const unit = "\t";
  const { indent, appendText, removeText = 0 } = rule.action;
  let indentation = leadingWhitespace(text).slice(0, character);
  if (removeText > 0) indentation = indentation.slice(0, Math.max(0, indentation.length - removeText));
  const normalize = (value: string) => normalizeIndentation(value, useTabs, tabSize);
  // VS Code's getEnterAction: `indent` adds a unit before appendText; `indentOutdent` lets appendText stand for it.
  switch (indent) {
    case "none": {
      const inserted = "\n" + normalize(indentation + (appendText ?? ""));
      return lineDraft(input, character, character, inserted, inserted.length);
    }
    case "indent": {
      const inserted = "\n" + normalize(indentation + unit + (appendText ?? ""));
      return lineDraft(input, character, character, inserted, inserted.length);
    }
    case "indentOutdent": {
      const increased = "\n" + normalize(indentation + (appendText ?? unit));
      return lineDraft(
        input,
        character,
        character,
        increased + "\n" + normalize(indentation),
        increased.length,
      );
    }
    case "outdent": {
      const inserted = "\n" + normalize(outdent(indentation, useTabs, tabSize) + (appendText ?? ""));
      return lineDraft(input, character, character, inserted, inserted.length);
    }
  }
}

/** The editor's own Enter: a line break and the line's whole leading whitespace. */
function defaultEnterDraft(input: TypingInput): Draft {
  const { line, character } = input.position;
  const inserted = "\n" + leadingWhitespace(input.lineAt(line));
  return lineDraft(input, character, character, inserted, inserted.length);
}

/** A closer typed at a line's start moves back out, as VS Code's `decreaseIndentPattern` does. */
function outdentDraft(rules: TypingRules, input: TypingInput, char: string): Draft | undefined {
  const decrease = rules.decreaseIndentPattern;
  if (decrease === undefined) return undefined;
  const { line, character } = input.position;
  const text = input.lineAt(line);
  const before = text.slice(0, character);
  const after = text.slice(character);
  if (decrease.test(before + after) || !decrease.test(before + char + after)) return undefined;
  let reference = line - 1;
  while (reference >= 0 && input.lineAt(reference).trim() === "") reference--;
  const tabSize = rules.indentWidth;
  const referenceText = reference >= 0 ? input.lineAt(reference) : "";
  const useTabs = referenceText.startsWith("\t");
  const referenceIndent = leadingWhitespace(referenceText);
  const indentation =
    reference >= 0 && rules.increaseIndentPattern?.test(referenceText) === true
      ? normalizeIndentation(referenceIndent, useTabs, tabSize)
      : outdent(referenceIndent, useTabs, tabSize);
  const current = leadingWhitespace(text);
  if (indentation === current) return undefined;
  const code = before.slice(leadingWhitespace(before).length);
  const typed = indentation + code + char;
  return lineDraft(input, 0, character, typed, typed.length);
}

function closerAt(
  input: TypingInput,
  closers: ReadonlyArray<AutoClosedPair>,
): AutoClosedPair | undefined {
  const { line, character } = input.position;
  const length = input.lineAt(line).length;
  return closers.find((closer) => closer.line === line && length - closer.fromEnd === character);
}

function isWordCharacter(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_]/u.test(char);
}

function autoCloseDraft(
  rules: TypingRules,
  input: TypingInput,
  char: string,
): { draft: Draft; pair: AutoClosingPair } | undefined {
  const { line, character } = input.position;
  const text = input.lineAt(line);
  const typed = text.slice(0, character) + char;
  const pair = rules.autoClosingPairs
    .filter((candidate) => typed.endsWith(candidate.open))
    .reduce<AutoClosingPair | undefined>(
      (longest, candidate) =>
        longest === undefined || candidate.open.length > longest.open.length ? candidate : longest,
      undefined,
    );
  if (pair === undefined) return undefined;
  const next = text[character];
  if (next !== undefined && !rules.autoCloseBefore.includes(next)) return undefined;
  const isQuote = pair.open === pair.close && pair.open.length === 1;
  if (isQuote && isWordCharacter(text[character - 1])) return undefined;
  // Asked of the character before the opener, since an opener such as `/**` starts a comment itself.
  const openStart = character + char.length - pair.open.length;
  if (pair.notIn && openStart > 0 && input.inStringOrComment(line, openStart - 1)) return undefined;
  return {
    draft: lineDraft(input, character, character, char + pair.close, char.length),
    pair,
  };
}

function backspaceDraft(
  rules: TypingRules,
  input: TypingInput,
  closer: AutoClosedPair | undefined,
): Draft | undefined {
  if (closer === undefined) return undefined;
  const { line, character } = input.position;
  const before = input.lineAt(line).slice(0, character);
  const pair = rules.autoClosingPairs.find(
    (candidate) => candidate.close === closer.close && before.endsWith(candidate.open),
  );
  if (pair === undefined || character === 0) return undefined;
  return lineDraft(input, character - 1, character + closer.close.length, "", 0);
}

function onTypeDraft(rules: TypingRules, input: TypingInput, draft: Draft, key: string): Draft {
  if (rules.onType === undefined) return draft;
  const context: OnTypeContext = {
    indentWidth: rules.indentWidth,
    inStringOrComment: (line, character) => input.inStringOrComment(line, character),
  };
  const edits = rules.onType(draftView(input, draft), draftPosition(draft, draft.caret), key, context);
  return applyToDraft(input, draft, edits);
}

/**
 * The edit for one key at a single collapsed caret, or undefined to leave the key to the
 * editor. VS Code's order: Enter rules; a closer moving out; stepping over an auto-inserted
 * closer; auto-closing an opener; then the language's on-type edits over the result.
 */
export function resolveTyping(rules: TypingRules, input: TypingInput): TypingResult | undefined {
  const { key, position } = input;
  const live = (input.autoClosed ?? []).filter((closer) => {
    if (closer.line !== position.line) return false;
    const text = input.lineAt(closer.line);
    const start = text.length - closer.fromEnd;
    return start >= position.character && text.startsWith(closer.close, start);
  });
  const closer = closerAt(input, live);
  const without = (removed: AutoClosedPair | undefined) =>
    live.filter((candidate) => candidate !== removed);

  if (key.kind === "backspace") {
    const draft = backspaceDraft(rules, input, closer);
    return draft === undefined ? undefined : toResult(input, draft, without(closer));
  }

  if (key.kind === "enter") {
    const ruled = enterDraft(rules, input);
    const draft = ruled ?? defaultEnterDraft(input);
    const formatted = onTypeDraft(rules, input, draft, "\n");
    if (ruled === undefined && formatted === draft) return undefined;
    return toResult(input, formatted, []);
  }

  const char = key.text;
  if (char.length !== 1) return undefined;
  const text = input.lineAt(position.line);
  if (closer !== undefined && closer.close === char && text[position.character] === char) {
    return {
      edits: [],
      caret: { line: position.line, character: position.character + 1 },
      autoClosed: without(closer),
    };
  }
  const outdented = outdentDraft(rules, input, char);
  const closed = outdented === undefined ? autoCloseDraft(rules, input, char) : undefined;
  const draft = outdented ?? closed?.draft ?? lineDraft(input, position.character, position.character, char, 1);
  const formatted = onTypeDraft(rules, input, draft, char);
  if (outdented === undefined && closed === undefined && formatted === draft) return undefined;
  const autoClosed =
    closed !== undefined && formatted === draft
      ? [
          ...live,
          {
            line: position.line,
            fromEnd: text.length - position.character + closed.pair.close.length,
            close: closed.pair.close,
          },
        ]
      : live;
  return toResult(input, formatted, autoClosed);
}

/** Keeps the auto-inserted closers between keys, for an editor's `typing` option. */
export function createTypingSession(
  rules: TypingRules,
): (input: Omit<TypingInput, "autoClosed">) => TypingResult | undefined {
  let autoClosed: ReadonlyArray<AutoClosedPair> = [];
  return (input) => {
    const result = resolveTyping(rules, { ...input, autoClosed });
    autoClosed = result?.autoClosed ?? autoClosed;
    return result;
  };
}
