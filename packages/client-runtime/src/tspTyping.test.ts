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

/** A document typed into through the `typing` option, doing the editor's own action when it declines. */
function editorFor(path: string, text: string, caret: Position) {
  const typing = createTspTyping(tspLanguageOfPath(path)!);
  let version = 0;
  const state = { text, caret };
  const press = (name: string) => {
    const key: TypingInput["key"] =
      name === "\n"
        ? { kind: "enter" }
        : name === "Backspace"
          ? { kind: "backspace" }
          : { kind: "text", text: name };
    const lines = state.text.split("\n");
    const result = typing({
      key,
      position: state.caret,
      lineCount: lines.length,
      lineAt: (line) => lines[line]!,
      version,
    });
    const offset = offsetOf(state.text, state.caret);
    if (result === undefined) {
      const [from, inserted] =
        key.kind === "backspace"
          ? [offset - 1, ""]
          : [
              offset,
              key.kind === "enter" ? "\n" + /^[ \t]*/.exec(lines[state.caret.line]!)![0] : key.text,
            ];
      state.text = state.text.slice(0, from) + inserted + state.text.slice(offset);
      state.caret = positionOf(state.text, from + inserted.length);
      version++;
      return;
    }
    for (const edit of result.edits) {
      state.text =
        state.text.slice(0, offsetOf(state.text, edit.range.start)) +
        edit.newText +
        state.text.slice(offsetOf(state.text, edit.range.end));
      version++;
    }
    state.caret = result.caret;
  };
  /** Another editor action, such as a paste or an undo, bumps the version without a key. */
  const editElsewhere = (next: string) => {
    state.text = next;
    version++;
  };
  return { state, press, editElsewhere };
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

  it("forgets its auto-closed pairs after a change made elsewhere", () => {
    const editor = editorFor("a.tsp", "let n = ", { line: 0, character: 8 });
    editor.press("(");
    editor.editElsewhere("let n = ()");
    editor.press(")");
    expect(editor.state.text).toBe("let n = ())");
  });
});
