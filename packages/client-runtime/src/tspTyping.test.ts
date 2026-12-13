import { describe, expect, it } from "vite-plus/test";

import cases from "./tspEditing/editing.cases.json" with { type: "json" };
import { createTspTyping, tspLanguageOfPath, type TypingInput } from "./tspTyping.ts";

interface Position {
  line: number;
  character: number;
}

function offsetOf(text: string, position: Position): number {
  const lines = text.split("\n");
  return (
    lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) +
    position.character
  );
}

function positionOf(text: string, offset: number): Position {
  const before = text.slice(0, offset);
  return { line: before.split("\n").length - 1, character: offset - before.lastIndexOf("\n") - 1 };
}

function keyOf(name: string): TypingInput["key"] {
  if (name === "\n") return { kind: "enter" };
  if (name === "Backspace") return { kind: "backspace" };
  return { kind: "text", text: name };
}

/**
 * A document typed into as the editor does: the `typing` option first, the editor's own action
 * when it declines (Enter keeps the indent, Backspace deletes a four-space soft tab in leading
 * whitespace), and `onChange` for every change.
 */
function editorFor(path: string, text: string, caret: Position) {
  const { typing, onChange } = createTspTyping(tspLanguageOfPath(path)!);
  const state = { text, caret };
  const change = (start: number, end: number, inserted: string) => {
    state.text = state.text.slice(0, start) + inserted + state.text.slice(end);
    onChange({ changes: [{ start, end, text: inserted }] });
  };
  const answer = (key: TypingInput["key"]) => {
    const lines = state.text.split("\n");
    return typing({
      key,
      position: state.caret,
      lineCount: lines.length,
      lineAt: (line) => lines[line]!,
      offsetAt: (position) => offsetOf(state.text, position),
      positionAt: (offset) => positionOf(state.text, offset),
    });
  };
  const press = (name: string) => {
    const result = answer(keyOf(name));
    if (result !== undefined) {
      for (const edit of result.edits) {
        change(
          offsetOf(state.text, edit.range.start),
          offsetOf(state.text, edit.range.end),
          edit.newText,
        );
      }
      state.caret = result.caret;
      return;
    }
    const offset = offsetOf(state.text, state.caret);
    const line = state.text.split("\n")[state.caret.line]!;
    if (name === "Backspace") {
      const prefix = line.slice(0, state.caret.character);
      const width = /^ +$/.test(prefix) && prefix.length >= 4 ? 4 : 1;
      change(offset - width, offset, "");
      state.caret = positionOf(state.text, offset - width);
      return;
    }
    const inserted = name === "\n" ? "\n" + /^[ \t]*/.exec(line)![0] : name;
    change(offset, offset, inserted);
    state.caret = positionOf(state.text, offset + inserted.length);
  };
  const moveTo = (position: Position) => {
    state.caret = position;
  };
  return { state, answer, press, change, moveTo };
}

describe("TSP typing", () => {
  it.each(cases.map((entry) => [entry.id, entry] as const))("%s", (_id, entry) => {
    const editor = editorFor(entry.file, entry.input, entry.position);
    for (const key of [...(entry.setupKeys ?? []), entry.key]) editor.press(key);
    expect(editor.state).toEqual({
      text: entry.expectation.edit.text,
      caret: entry.expectation.edit.position,
    });
  });

  it("keeps the context limit for pairs and commas but aligns a nearby template closer", () => {
    const prefix = "/*x*/\n".repeat(12_000);
    const quote = editorFor("a.tsp", prefix + "let x = ", { line: 12_000, character: 8 });
    quote.press('"');
    expect(quote.state.text).toBe(prefix + 'let x = "');

    const list = editorFor("a.tsp", prefix + "f(\n    x", { line: 12_001, character: 5 });
    list.press("\n");
    expect(list.state.text).toBe(prefix + "f(\n    x\n    ");

    const closer = editorFor("a.tspx", prefix + "<?\n    ?", { line: 12_001, character: 5 });
    closer.press(">");
    expect(closer.state.text).toBe(prefix + "<?\n?>");
  });

  it("types over a closer the module moved to its own line", () => {
    const editor = editorFor("a.tsp", "f ", { line: 0, character: 2 });
    for (const key of ["{", "\n", "x"]) editor.press(key);
    editor.moveTo({ line: 2, character: 0 });
    editor.press("}");
    expect(editor.state).toEqual({ text: "f {\n    x\n}", caret: { line: 2, character: 1 } });
  });

  it("follows a pair through the editor's own soft-tab delete", () => {
    const editor = editorFor("a.tsp", "    ", { line: 0, character: 4 });
    editor.press("(");
    editor.moveTo({ line: 0, character: 4 });
    editor.press("Backspace");
    editor.moveTo({ line: 0, character: 1 });
    editor.press(")");
    expect(editor.state).toEqual({ text: "()", caret: { line: 0, character: 2 } });
  });

  it("forgets a pair a change elsewhere cut into", () => {
    const editor = editorFor("a.tsp", "let n = ", { line: 0, character: 8 });
    editor.press("(");
    editor.change(9, 10, "");
    editor.change(9, 9, ")");
    editor.press(")");
    expect(editor.state.text).toBe("let n = ())");
  });

  it.each([
    ["a letter in a run of the same letter", "aaa", 1, keyOf("a")],
    ["Backspace in leading whitespace", "        x", 4, keyOf("Backspace")],
    ["text that spells a command name", "abc", 3, { kind: "text", text: "Backspace" } as const],
  ])("leaves %s to the editor", (_name, text, character, key) => {
    const editor = editorFor("a.tsp", text, { line: 0, character });
    expect(editor.answer(key)).toBeUndefined();
  });
});
