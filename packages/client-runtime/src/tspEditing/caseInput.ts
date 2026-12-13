import type { TypingInput, TypingKey, TypingPosition } from "../editing/typingRules";

const QUOTES = new Set(['"', "'", "`"]);

/**
 * Stands in for the editor's tokenizer in tests: which characters sit in a block comment or a
 * string. Enough for the shared cases, which have no embedded languages.
 */
function stringsAndComments(text: string): (line: number, character: number) => boolean {
  const opaque = new Set<number>();
  let closer: string | undefined;
  for (let index = 0; index < text.length; index++) {
    if (closer === undefined) {
      if (text.startsWith("/*", index)) closer = "*/";
      else if (QUOTES.has(text[index]!)) closer = text[index];
      if (closer === undefined) continue;
      opaque.add(index);
      if (closer === "*/") opaque.add(++index);
      continue;
    }
    opaque.add(index);
    if (closer.length === 1 && text[index] === "\\") opaque.add(++index);
    else if (text.startsWith(closer, index)) {
      for (let rest = 1; rest < closer.length; rest++) opaque.add(++index);
      closer = undefined;
    }
  }
  const lineStarts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lineStarts.push(index + 1);
  }
  return (line, character) => opaque.has(lineStarts[line]! + character);
}

/** A shared case's text, caret and key as an editor hands them to `resolveTyping`. */
export function caseInput(text: string, position: TypingPosition, typed: string): TypingInput {
  const lines = text.split("\n");
  const key: TypingKey = typed === "\n" ? { kind: "enter" } : { kind: "text", text: typed };
  return {
    key,
    position,
    lineCount: lines.length,
    lineAt: (line) => lines[line]!,
    inStringOrComment: stringsAndComments(text),
  };
}
