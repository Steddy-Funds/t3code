import type { EditPredictRequest } from "@pierre/diffs/edit";
import { describe, expect, it } from "vite-plus/test";

import { caretOf } from "./useEditPrediction";

/** Only what `caretOf` reads: the excerpt, where it starts, and the caret's offset in it. */
const request = (excerptText: string, cursorOffsetInExcerpt: number, excerptStartLine = 0) =>
  ({ excerptText, cursorOffsetInExcerpt, excerptStartLine }) as EditPredictRequest;

describe("caretOf", () => {
  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("reads the caret's line and column from an excerpt with %s lines", (_name, eol) => {
    const excerpt = ["alpha", "beta gamma", "delta"].join(eol);
    const lineStart = "alpha".length + eol.length;
    const caretOffset = lineStart + "beta ".length;

    expect(caretOf(request(excerpt, caretOffset, 40))).toEqual({
      caret: { line: 41, character: 5 },
      lineText: "beta gamma",
    });
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("counts each %s break once, whatever the lines before it", (_name, eol) => {
    const excerpt = ["a", "", "ccc", "dd"].join(eol);
    const caretOffset = ["a", "", "ccc", "d"].join(eol).length;

    expect(caretOf(request(excerpt, caretOffset, 10))).toEqual({
      caret: { line: 13, character: 1 },
      lineText: "dd",
    });
  });

  it("puts a caret at the start of a line at column 0, and the end of one after its last character", () => {
    const excerpt = "one\r\ntwo\r\nthree";
    expect(caretOf(request(excerpt, "one\r\n".length, 0))).toEqual({
      caret: { line: 1, character: 0 },
      lineText: "two",
    });
    expect(caretOf(request(excerpt, excerpt.length, 0))).toEqual({
      caret: { line: 2, character: 5 },
      lineText: "three",
    });
  });

  it("reads the first line of an excerpt that has no breaks before the caret", () => {
    expect(caretOf(request("first\nsecond", 2, 7))).toEqual({
      caret: { line: 7, character: 2 },
      lineText: "first",
    });
  });
});
