import { describe, expect, it } from "vite-plus/test";

import { resolveTyping, type TypingPosition } from "./editing/typingRules";
import { caseInput } from "./tspEditing/caseInput";
import cases from "./tspEditing/editing.cases.json";
import { tspLanguageOfPath, tspTypingRules } from "./tspTyping";

function offsetOf(lines: ReadonlyArray<string>, position: TypingPosition): number {
  return lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character;
}

function positionOf(text: string, offset: number): TypingPosition {
  const before = text.slice(0, offset);
  return { line: before.split("\n").length - 1, character: offset - before.lastIndexOf("\n") - 1 };
}

/** One key typed at a caret, with the editor's own behaviour when the rules leave the key. */
function type(path: string, text: string, position: TypingPosition, typed: string) {
  const lines = text.split("\n");
  const result = resolveTyping(
    tspTypingRules(tspLanguageOfPath(path)!),
    caseInput(text, position, typed),
  );
  const offset = offsetOf(lines, position);
  if (result === undefined) {
    const inserted = typed === "\n" ? "\n" + /^[ \t]*/.exec(lines[position.line]!)![0] : typed;
    const next = text.slice(0, offset) + inserted + text.slice(offset);
    return { text: next, position: positionOf(next, offset + inserted.length) };
  }
  let next = text;
  for (const edit of result.edits.toReversed()) {
    next =
      next.slice(0, offsetOf(lines, edit.range.start)) +
      edit.newText +
      next.slice(offsetOf(lines, edit.range.end));
  }
  return { text: next, position: result.caret };
}

describe("TSP typing rules", () => {
  it.each(cases.map((entry, index) => [index + 1, JSON.stringify(entry.input), entry] as const))(
    "case %i: %s",
    (_index, _label, entry) => {
      expect(type(entry.file, entry.input, entry.position, entry.key)).toEqual(
        entry.expectation.edit,
      );
    },
  );
});
