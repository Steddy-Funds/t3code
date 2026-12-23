import { describe, expect, it } from "@effect/vitest";
import type { CodePosition } from "@t3tools/contracts";

import { cutWindow, EDIT_FORMATS, type EditFormat, type ParsedReply } from "./EditFormats.ts";

const taggedLines: EditFormat = (() => {
  const format = EDIT_FORMATS.taggedLines;
  if (format === undefined) throw new Error("the taggedLines format is not registered");
  return format;
})();

const numbered = (count: number, text = (line: number) => `line ${line}`) =>
  Array.from({ length: count }, (_, index) => text(index + 1));

const at = (line: number, character: number): CodePosition => ({ line, character });

/** `chunks` is the reply as the model streams it; by default all of it at once. */
function run(
  text: string,
  caret: CodePosition,
  reply: string,
  chunks: ReadonlyArray<string> = [reply],
) {
  const window = cutWindow(text, caret);
  const parser = taggedLines.parser(window);
  for (const chunk of chunks) parser.feed(chunk);
  const parsed: ParsedReply = parser.end();
  return { window, parsed, prediction: taggedLines.toPrediction(text, window, parsed) };
}

describe("tagged lines: a reply read back as edits", () => {
  it("turns the rest of the caret's line into an insertion at the caret", () => {
    const lines = numbered(30);
    lines[22] = "    if (o.paid) ";
    const caret = at(22, "    if (o.paid) ".length);
    const { prediction } = run(
      lines.join("\n"),
      caret,
      '=23│    if (o.paid) return Err("paid");\n',
    );

    expect(prediction.edits).toEqual([
      { range: { start: caret, end: caret }, newText: 'return Err("paid");' },
    ]);
    expect(prediction.newCursor).toEqual(at(22, caret.character + 'return Err("paid");'.length));
  });

  it("trims what is already typed from both ends when completing mid-word", () => {
    const { prediction } = run("let tot", at(0, 7), "=1│let total = 0;\n");

    expect(prediction.edits).toEqual([
      { range: { start: at(0, 7), end: at(0, 7) }, newText: "al = 0;" },
    ]);
    expect(prediction.textAfter).toBe("let total = 0;");
  });

  it("replaces only the characters that differ inside a line", () => {
    const line = "    let x = price * amount + fee;";
    const { prediction } = run(line, at(0, 4), "=1│    let x = price * total + fee;\n");

    const start = line.indexOf("amount");
    expect(prediction.edits).toEqual([
      { range: { start: at(0, start), end: at(0, start + "amount".length) }, newText: "total" },
    ]);
  });

  it("joins inserted lines into one edit at the end of the line they follow", () => {
    const lines = numbered(40);
    const text = lines.join("\n");
    const { prediction, parsed } = run(text, at(22, 0), "+23│a\n+23│b\n+23│c\n");

    expect(parsed.changes).toHaveLength(3);
    expect(prediction.edits).toEqual([
      {
        range: { start: at(22, "line 23".length), end: at(22, "line 23".length) },
        newText: "\na\nb\nc",
      },
    ]);
    expect(prediction.textAfter.split("\n").slice(22, 27)).toEqual([
      "line 23",
      "a",
      "b",
      "c",
      "line 24",
    ]);
  });

  it("is done after the third changed line and ignores what comes after", () => {
    const window = cutWindow(numbered(40).join("\n"), at(22, 0));
    const parser = taggedLines.parser(window);

    expect(parser.feed("+23│a\n+23│b\n").done).toBe(false);
    expect(parser.feed("+23│c\n").done).toBe(true);
    const after = parser.feed("+23│d\n=24│e\n");
    expect(after.done).toBe(true);
    expect(after.changes).toEqual([
      { _tag: "insert", after: 23, text: "a" },
      { _tag: "insert", after: 23, text: "b" },
      { _tag: "insert", after: 23, text: "c" },
    ]);
  });

  it("reads the same reply however it is cut into chunks", () => {
    const text = numbered(40).join("\n");
    const reply = "=23│line 23 plus\n+23│new\n-25\n";
    const whole = run(text, at(22, 7), reply);
    expect(whole.parsed.changes).toHaveLength(3);

    for (let cut = 0; cut <= reply.length; cut += 1) {
      const split = run(text, at(22, 7), reply, [reply.slice(0, cut), reply.slice(cut)]);
      expect(split.parsed).toEqual(whole.parsed);
      expect(split.prediction).toEqual(whole.prediction);
    }
    const bytes = run(text, at(22, 7), reply, [...reply]);
    expect(bytes.parsed).toEqual(whole.parsed);
    expect(bytes.prediction).toEqual(whole.prediction);
  });

  it("accepts | for the line rule and counts a last line with no newline", () => {
    const { parsed } = run("a\nb", at(0, 0), "=2|c");
    expect(parsed.changes).toEqual([{ _tag: "replace", line: 2, text: "c" }]);
  });

  it("names a jump to a far line by the file's own number, away from the caret line", () => {
    const lines = numbered(60);
    const { prediction } = run(
      lines.join("\n"),
      at(12, 0),
      "+47│        Method.Crypto(let wallet) =>\n",
    );

    const end = at(46, "line 47".length);
    expect(prediction.edits).toEqual([
      { range: { start: end, end }, newText: "\n        Method.Crypto(let wallet) =>" },
    ]);
    expect(prediction.edits[0]?.range.start.line).toBe(46);
  });

  it("deletes whole lines together with one line break", () => {
    const lines = numbered(60);
    const { prediction } = run(lines.join("\n"), at(34, 0), "-35\n-36\n");

    expect(prediction.edits).toEqual([
      { range: { start: at(34, 0), end: at(36, 0) }, newText: "" },
    ]);
    const after = prediction.textAfter.split("\n");
    expect(after).toHaveLength(58);
    expect(after.slice(33, 36)).toEqual(["line 34", "line 37", "line 38"]);
  });

  it("takes the break before the last line when that line is deleted", () => {
    const { prediction } = run("a\nb\nc", at(0, 0), "-3\n");

    expect(prediction.edits).toEqual([{ range: { start: at(1, 1), end: at(2, 1) }, newText: "" }]);
    expect(prediction.textAfter).toBe("a\nb");
  });

  it("keeps CRLF in the line breaks it inserts", () => {
    const text = ["a", "b", "c"].join("\r\n");
    const { prediction } = run(text, at(0, 0), "+2│x\n");

    expect(prediction.edits).toEqual([
      { range: { start: at(1, 1), end: at(1, 1) }, newText: "\r\nx" },
    ]);
    expect(prediction.textAfter).toBe("a\r\nb\r\nx\r\nc");
  });

  it.each([
    ["prose", "=23│first\nHere is the edit you asked for\n=24│second\n"],
    ["a line outside the window", "=23│first\n=999│second\n=24│third\n"],
    ["a second = for the same line", "=23│first\n=23│second\n=24│third\n"],
  ])("stops at %s: earlier changes are kept, later ones ignored", (_name, reply) => {
    const { parsed, prediction } = run(numbered(40).join("\n"), at(22, 0), reply);

    expect(parsed.done).toBe(true);
    // A line that broke the format marks the reply, so a race can drop it for a clean one.
    expect(parsed.malformed).toBe(true);
    expect(parsed.changes).toEqual([{ _tag: "replace", line: 23, text: "first" }]);
    expect(prediction.textAfter.split("\n").slice(22, 24)).toEqual(["first", "line 24"]);
  });

  it("does not call a clean reply malformed", () => {
    const text = numbered(40).join("\n");
    for (const reply of ["NONE\n", "=23│first\n", "```\n=23│first\n```\n", "=23│first\n@23:2\n"]) {
      expect(run(text, at(22, 0), reply).parsed.malformed).toBe(false);
    }
  });

  it("says nothing to change for NONE, leaving the caret where it is", () => {
    const caret = at(22, 3);
    const { parsed, prediction } = run(numbered(40).join("\n"), caret, "NONE\n");

    expect(parsed).toEqual({ changes: [], caret: undefined, done: true, malformed: false });
    expect(prediction.edits).toEqual([]);
    expect(prediction.newCursor).toEqual(caret);
  });

  it("skips code fence lines", () => {
    const { parsed, prediction } = run("a\nb\nc", at(0, 0), "```\n=2│x\n```\n");

    expect(parsed.changes).toEqual([{ _tag: "replace", line: 2, text: "x" }]);
    expect(prediction.textAfter).toBe("a\nx\nc");
  });

  it("places the caret where @L:C says, zero-based and clamped to the line", () => {
    const text = numbered(40).join("\n");
    expect(run(text, at(22, 0), "=23│foo\n@23:2\n").prediction.newCursor).toEqual(at(22, 1));
    expect(run(text, at(22, 0), "+23│foo\n@24:99\n").prediction.newCursor).toEqual(at(23, 3));
  });

  it("is done once the caret line is read", () => {
    const parser = taggedLines.parser(cutWindow(numbered(40).join("\n"), at(22, 0)));
    expect(parser.feed("=23│foo\n@23:2\n=24│never\n")).toMatchObject({
      done: true,
      caret: { line: 23, column: 2 },
      changes: [{ _tag: "replace", line: 23, text: "foo" }],
    });
  });
});

describe("tagged lines: the window", () => {
  it("runs from 12 lines above the caret line to 40 below", () => {
    const text = numbered(100).join("\n");

    const middle = cutWindow(text, at(50, 4));
    expect(middle.startLine).toBe(38);
    expect(middle.lines).toHaveLength(53);
    expect(middle.lines[0]).toBe("line 39");
    expect(middle.lines.at(-1)).toBe("line 91");

    expect(cutWindow(text, at(5, 0)).startLine).toBe(0);
    expect(cutWindow(text, at(95, 0)).lines.at(-1)).toBe("line 100");
    expect(cutWindow(text, at(999, 0)).caret.line).toBe(99);
  });

  it("shrinks from the far end when the lines are long", () => {
    const text = numbered(100, () => "x".repeat(500)).join("\n");
    const window = cutWindow(text, at(50, 0));

    expect(window.startLine).toBe(38);
    expect(window.lines.length).toBeGreaterThan(12);
    expect(window.lines.reduce((total, line) => total + line.length + 1, 0)).toBeLessThanOrEqual(
      8_000,
    );
    expect(window.startLine + window.lines.length - 1).toBeGreaterThanOrEqual(50);
  });

  it("never drops the caret line, however long the lines", () => {
    const text = numbered(100, () => "x".repeat(9_000)).join("\n");
    const window = cutWindow(text, at(50, 0));

    expect(window.startLine + window.lines.length - 1).toBe(50);
    expect(window.lines.at(-1)).toHaveLength(9_000);
  });

  it("numbers lines from startLine + 1 and marks the caret in its line", () => {
    const window = cutWindow(numbered(30).join("\n"), at(14, 3));

    const shown = taggedLines.render(window).split("\n");
    expect(shown[0]).toBe("3│line 3");
    expect(shown[12]).toBe("15│lin‸e 15");
    expect(shown).toHaveLength(window.lines.length);
    expect(shown.filter((line) => line.includes("‸"))).toHaveLength(1);
  });
});

describe("tagged lines: the caret mark", () => {
  it("never writes the prompt's caret mark into the file when a model copies it", () => {
    const lines = numbered(30);
    lines[22] = "    let total = ";
    const caret = at(22, lines[22].length);
    const { prediction } = run(lines.join("\n"), caret, "=23│    let total = ‸sum(xs);\n");

    expect(prediction.edits).toEqual([
      { range: { start: caret, end: caret }, newText: "sum(xs);" },
    ]);
  });
});
