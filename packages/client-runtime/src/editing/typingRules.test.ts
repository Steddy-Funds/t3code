import { describe, expect, it } from "vite-plus/test";

import {
  compileTypingRules,
  createTypingSession,
  resolveTyping,
  type TypingKey,
  type TypingResult,
} from "./typingRules";

const rules = compileTypingRules(
  {
    onEnterRules: [
      { beforeText: "\\{\\s*$", afterText: "^\\s*\\}", action: { indent: "indentOutdent" } },
      { beforeText: "\\{\\s*$", action: { indent: "indent" } },
    ],
    autoClosingPairs: [
      { open: "(", close: ")" },
      { open: "{", close: "}" },
      { open: '"', close: '"', notIn: ["string", "comment"] },
    ],
  },
  { indentWidth: 4 },
);

const text = (value: string): TypingKey => ({ kind: "text", text: value });

/** Types keys into a one-line document through one session, as an editor would. `|` is the caret. */
function typeAll(start: string, keys: ReadonlyArray<TypingKey>, inString = false) {
  const typing = createTypingSession(rules);
  let line = start.replace("|", "");
  let character = start.includes("|") ? start.indexOf("|") : start.length;
  for (const key of keys) {
    const result: TypingResult | undefined = typing({
      key,
      position: { line: 0, character },
      lineCount: 1,
      lineAt: () => line,
      inStringOrComment: () => inString,
    });
    if (result === undefined) {
      if (key.kind === "text") {
        line = line.slice(0, character) + key.text + line.slice(character);
        character += key.text.length;
      } else if (key.kind === "backspace") {
        line = line.slice(0, character - 1) + line.slice(character);
        character -= 1;
      }
      continue;
    }
    for (const edit of result.edits) {
      line = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character);
    }
    character = result.caret.character;
  }
  return { line, character };
}

describe("resolveTyping", () => {
  it.each([
    ["steps over the closer it inserted", "f", [text("("), text("x"), text(")")], "f(x)", 4],
    ["types a closer the user wrote", "f(x", [text(")"), text(")")], "f(x))", 5],
    ["deletes both halves of an empty pair it inserted", "f", [text("("), { kind: "backspace" }], "f", 1],
    ["leaves a pair it did not insert", "f(|)", [{ kind: "backspace" }], "f)", 1],
    ["closes a quote outside a string", "x = ", [text('"')], 'x = ""', 5],
  ] as const)("%s", (_name, start, keys, line, character) => {
    expect(typeAll(start, keys)).toEqual({ line, character });
  });

  it("leaves a quote typed inside a string open", () => {
    expect(typeAll('x = "a', [text('"')], true)).toEqual({ line: 'x = "a"', character: 7 });
  });

  it("indents with the line's own tabs", () => {
    const result = resolveTyping(rules, {
      key: { kind: "enter" },
      position: { line: 0, character: 3 },
      lineCount: 1,
      lineAt: () => "\tf{}",
      inStringOrComment: () => false,
    });
    expect(result?.edits[0]?.newText).toBe("\n\t\t\n\t");
  });
});
