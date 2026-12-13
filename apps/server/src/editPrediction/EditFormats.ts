import {
  type CodePosition,
  EDIT_PREDICTION_MAX_CHANGED_LINES,
  type EditPredictionEdit,
} from "@t3tools/contracts";

/** The lines round the caret the model sees and may change. Lines are zero-based. */
export interface Window {
  readonly startLine: number;
  readonly lines: ReadonlyArray<string>;
  readonly caret: CodePosition;
}

const WINDOW_LINES_BEFORE = 12;
const WINDOW_LINES_AFTER = 40;
const WINDOW_MAX_CHARS = 8_000;

const splitLines = (text: string) => text.split(/\r\n|\r|\n/);

/** Caret line -12 to +40, shrunk from the far end below the caret when the lines are long. */
export function cutWindow(text: string, caret: CodePosition): Window {
  const all = splitLines(text);
  const caretLine = Math.min(caret.line, all.length - 1);
  const startLine = Math.max(0, caretLine - WINDOW_LINES_BEFORE);
  let endLine = Math.min(all.length, caretLine + WINDOW_LINES_AFTER + 1);
  let size = all.slice(startLine, endLine).reduce((total, line) => total + line.length + 1, 0);
  while (size > WINDOW_MAX_CHARS && endLine > caretLine + 1) {
    endLine -= 1;
    size -= (all[endLine] ?? "").length + 1;
  }
  return { startLine, lines: all.slice(startLine, endLine), caret: { ...caret, line: caretLine } };
}

/** One change the model asked for, numbered as the window showed it (one-based). */
export type TaggedLine =
  | { readonly _tag: "replace"; readonly line: number; readonly text: string }
  | { readonly _tag: "insert"; readonly after: number; readonly text: string }
  | { readonly _tag: "delete"; readonly line: number };

export interface ParsedReply {
  readonly changes: ReadonlyArray<TaggedLine>;
  /** One-based, in the text after the edits. */
  readonly caret?: { readonly line: number; readonly column: number } | undefined;
  /** No more lines are read: the reply said NONE, reached the limit, or broke the format. */
  readonly done: boolean;
  /** A line broke the format: the changes before it stand, the reply is not a clean answer. */
  readonly malformed?: boolean | undefined;
}

export interface EditPrediction {
  readonly edits: ReadonlyArray<EditPredictionEdit>;
  readonly newCursor: CodePosition;
  /** The whole text once the edits are written. */
  readonly textAfter: string;
}

/** An output format: how the window is shown to the model, and how its reply is read back. */
export interface EditFormat {
  readonly id: string;
  /** The format's rules, the first and most stable part of the prompt. */
  readonly instructions: string;
  readonly render: (window: Window) => string;
  /** A parser fed the reply as it streams. */
  readonly parser: (window: Window) => ReplyParser;
  readonly toPrediction: (text: string, window: Window, reply: ParsedReply) => EditPrediction;
}

export interface ReplyParser {
  /** Takes the next piece of the reply; `done` once nothing after it can matter. */
  readonly feed: (chunk: string) => ParsedReply;
  /** The reply ended: the last line counts even without a newline. */
  readonly end: () => ParsedReply;
}

const CARET_MARK = "‸";
const LINE_RULE = "│";

const TAGGED_LINES_INSTRUCTIONS = `You are the tab completion of a code editor. You see the code round the caret, numbered, with the caret marked ${CARET_MARK} (the mark is not in the file). Predict the edit the programmer makes next: usually the rest of the line or the next one to three lines, sometimes a change elsewhere that their last edit calls for (a new enum member needs its switch arm, a renamed parameter its other uses).

Reply with NONE when there is nothing worth suggesting. Otherwise reply with at most ${EDIT_PREDICTION_MAX_CHANGED_LINES} changed lines, one per line, nothing else:
=N${LINE_RULE}text   line N becomes text
+N${LINE_RULE}text   a new line after line N; several +N lines go in the order given
-N        line N is deleted
@L:C      optional, last: put the caret at line L, column C (both from 1) of the text after your edits

N is a number shown in the code. text is the whole line with its indentation. Never repeat a line you do not change, never write prose or a code fence, and keep what is already typed before the caret.`;

const REPLACE = /^=(\d+)[│|](.*)$/;
const INSERT = /^\+(\d+)[│|](.*)$/;
const DELETE = /^-(\d+)\s*$/;
const CARET = /^@(\d+):(\d+)\s*$/;

/** Line numbers are the file's own, one-based, so a jump names a real line. */
function renderTaggedLines(window: Window): string {
  return window.lines
    .map((line, index) => {
      const lineNumber = window.startLine + index;
      const shown =
        lineNumber === window.caret.line
          ? `${line.slice(0, window.caret.character)}${CARET_MARK}${line.slice(window.caret.character)}`
          : line;
      return `${lineNumber + 1}${LINE_RULE}${shown}`;
    })
    .join("\n");
}

function taggedLineParser(window: Window): ReplyParser {
  const first = window.startLine + 1;
  const last = window.startLine + window.lines.length;
  const inWindow = (line: number) => line >= first && line <= last;
  const changes: Array<TaggedLine> = [];
  const replaced = new Set<number>();
  let caret: ParsedReply["caret"];
  let done = false;
  let malformed = false;
  let pending = "";

  const state = (): ParsedReply => ({ changes: [...changes], caret, done, malformed });

  const take = (raw: string) => {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "" || line.trimStart().startsWith("```")) return;
    if (line.trim() === "NONE") {
      done = true;
      return;
    }
    const replace = REPLACE.exec(line);
    const insert = replace ? null : INSERT.exec(line);
    const remove = replace || insert ? null : DELETE.exec(line);
    const caretMatch = replace || insert || remove ? null : CARET.exec(line);
    if (caretMatch) {
      caret = { line: Number(caretMatch[1]), column: Number(caretMatch[2]) };
      done = true;
      return;
    }
    const number = Number((replace ?? insert ?? remove)?.[1]);
    if (
      (replace === null && insert === null && remove === null) ||
      !inWindow(number) ||
      ((replace !== null || remove !== null) && replaced.has(number))
    ) {
      malformed = true;
      done = true;
      return;
    }
    // A model may copy the caret mark from the prompt: it is never part of the text.
    if (replace) {
      replaced.add(number);
      changes.push({
        _tag: "replace",
        line: number,
        text: (replace[2] ?? "").replaceAll(CARET_MARK, ""),
      });
    } else if (insert) {
      changes.push({
        _tag: "insert",
        after: number,
        text: (insert[2] ?? "").replaceAll(CARET_MARK, ""),
      });
    } else {
      replaced.add(number);
      changes.push({ _tag: "delete", line: number });
    }
    // The third changed line ends the reply: its upstream call stops here, with no wait for a caret.
    if (changes.length >= EDIT_PREDICTION_MAX_CHANGED_LINES) done = true;
  };

  return {
    feed: (chunk) => {
      if (done) return state();
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline !== -1 && !done) {
        take(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      return state();
    },
    end: () => {
      if (!done && pending.length > 0) take(pending);
      pending = "";
      done = true;
      return state();
    },
  };
}

interface LineEdit {
  replacement?: string;
  deleted: boolean;
  inserted: Array<string>;
}

function lineOffsets(text: string): ReadonlyArray<number> {
  const starts = [0];
  if (!text.includes("\r")) {
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", end + 1)) {
      starts.push(end + 1);
    }
    return starts;
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13 && text.charCodeAt(index + 1) === 10) {
      index += 1;
      starts.push(index + 1);
    } else if (code === 10 || code === 13) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function positionAt(starts: ReadonlyArray<number>, offset: number): CodePosition {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low, character: offset - (starts[low] ?? 0) };
}

function eolOf(text: string): string {
  const match = /\r\n|\r|\n/.exec(text);
  return match?.[0] ?? "\n";
}

interface OffsetEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Turns line changes into the fewest characters to change: one edit per run of changed lines,
 * trimmed to what differs, so typing at the caret reads as an insertion there.
 */
function taggedLinesToPrediction(text: string, window: Window, reply: ParsedReply): EditPrediction {
  const starts = lineOffsets(text);
  const lineCount = starts.length;
  const eol = eolOf(text);
  const lineEnd = (line: number) => {
    const next = starts[line + 1];
    if (next === undefined) return text.length;
    return text.charCodeAt(next - 2) === 13 && text.charCodeAt(next - 1) === 10
      ? next - 2
      : next - 1;
  };
  const byLine = new Map<number, LineEdit>();
  const at = (line: number) => {
    let entry = byLine.get(line);
    if (entry === undefined) {
      entry = { deleted: false, inserted: [] };
      byLine.set(line, entry);
    }
    return entry;
  };
  for (const change of reply.changes) {
    if (change._tag === "replace") at(change.line - 1).replacement = change.text;
    else if (change._tag === "delete") at(change.line - 1).deleted = true;
    else at(change.after - 1).inserted.push(change.text);
  }

  const edits: Array<OffsetEdit> = [];
  const changed = [...byLine.keys()].sort((left, right) => left - right);
  for (let index = 0; index < changed.length;) {
    const first = changed[index] as number;
    let last = first;
    while (changed[index + 1] === last + 1) {
      index += 1;
      last += 1;
    }
    index += 1;
    const newLines: Array<string> = [];
    for (let line = first; line <= last; line += 1) {
      const entry = byLine.get(line) as LineEdit;
      if (!entry.deleted)
        newLines.push(entry.replacement ?? text.slice(starts[line], lineEnd(line)));
      newLines.push(...entry.inserted);
    }
    let start = starts[first] ?? 0;
    let end = lineEnd(last);
    if (newLines.length === 0) {
      // Every line of the run goes: take a line break with them.
      if (last + 1 < lineCount) end = starts[last + 1] ?? end;
      else if (first > 0) start = lineEnd(first - 1);
    }
    const before = text.slice(start, end);
    const after = newLines.join(eol);
    let prefix = 0;
    const shorter = Math.min(before.length, after.length);
    while (prefix < shorter && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1;
    let suffix = 0;
    while (
      suffix < shorter - prefix &&
      before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
    ) {
      suffix += 1;
    }
    if (prefix === before.length && prefix === after.length) continue;
    edits.push({
      start: start + prefix,
      end: end - suffix,
      text: after.slice(prefix, after.length - suffix),
    });
  }

  let textAfter = text;
  for (let index = edits.length - 1; index >= 0; index -= 1) {
    const edit = edits[index] as OffsetEdit;
    textAfter = textAfter.slice(0, edit.start) + edit.text + textAfter.slice(edit.end);
  }
  const afterStarts = lineOffsets(textAfter);
  const lastEdit = edits.at(-1);
  const shift = edits
    .slice(0, -1)
    .reduce((total, e) => total + e.text.length - (e.end - e.start), 0);
  const defaultCursor =
    lastEdit === undefined
      ? window.caret
      : positionAt(afterStarts, lastEdit.start + shift + lastEdit.text.length);
  const asked = reply.caret;
  const newCursor =
    asked !== undefined && asked.line >= 1 && asked.line <= afterStarts.length
      ? clampToLine(textAfter, afterStarts, asked.line - 1, Math.max(0, asked.column - 1))
      : defaultCursor;

  return {
    edits: edits.map((edit) => ({
      range: { start: positionAt(starts, edit.start), end: positionAt(starts, edit.end) },
      newText: edit.text,
    })),
    newCursor,
    textAfter,
  };
}

function clampToLine(
  text: string,
  starts: ReadonlyArray<number>,
  line: number,
  column: number,
): CodePosition {
  const start = starts[line] ?? 0;
  const next = starts[line + 1];
  const end = next === undefined ? text.length : next - (text.charCodeAt(next - 2) === 13 ? 2 : 1);
  return { line, character: Math.min(column, end - start) };
}

const taggedLines: EditFormat = {
  id: "taggedLines",
  instructions: TAGGED_LINES_INSTRUCTIONS,
  render: renderTaggedLines,
  parser: taggedLineParser,
  toPrediction: taggedLinesToPrediction,
};

/** Output formats by id: a new one is a row. */
export const EDIT_FORMATS: Readonly<Record<string, EditFormat>> = {
  taggedLines,
};
