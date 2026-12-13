import { EDIT_PREDICTION_MAX_HISTORY } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type PredictionHistory, recordPredictionEdit } from "./editPrediction.ts";

const PATH = "composer-1.tsp";
const record = (
  history: PredictionHistory,
  before: string,
  after: string,
  at: number,
  source: "user" | "prediction" = "user",
) => recordPredictionEdit(history, { path: PATH, before, after, source, at });

describe("recordPredictionEdit", () => {
  it("writes one edit as a unified hunk with three lines of context, as the file editor does", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h"].join("\n");
    const after = before.replace("e", "E");
    const [entry] = record([], before, after, 0);
    expect(entry?.source).toBe("user");
    expect(entry?.diff).toBe(
      [
        `--- a/${PATH}`,
        `+++ b/${PATH}`,
        "@@ -2,7 +2,7 @@",
        " b",
        " c",
        " d",
        "-e",
        "+E",
        " f",
        " g",
        " h",
      ].join("\n"),
    );
  });

  it("merges keys typed close together on nearby lines into one entry", () => {
    let history = record([], "let a", "let ab", 0);
    history = record(history, "let ab", "let abc", 400);
    expect(history).toHaveLength(1);
    expect(history[0]?.diff).toContain("-let a\n+let abc");
  });

  it("starts a new entry after a pause, for another source, or far away", () => {
    const text = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    const one = record([], text, text.replace("line 1\n", "line 1!\n"), 0);
    expect(record(one, one[0]!.last!.after, `${one[0]!.last!.after}?`, 1_500)).toHaveLength(2);
    expect(
      record(
        one,
        one[0]!.last!.after,
        one[0]!.last!.after.replace("line 2\n", "x\n"),
        100,
        "prediction",
      ),
    ).toHaveLength(2);
    expect(
      record(one, one[0]!.last!.after, one[0]!.last!.after.replace("line 25", "far"), 100),
    ).toHaveLength(2);
  });

  it("drops the entry when a merged edit undoes it", () => {
    const history = record(record([], "let a", "let ab", 0), "let ab", "let a", 200);
    expect(history).toHaveLength(0);
  });

  it("ignores an edit that changes nothing, and keeps the newest edits only", () => {
    expect(record([], "same", "same", 0)).toHaveLength(0);
    let history: PredictionHistory = [];
    let text = "x";
    for (let index = 0; index < EDIT_PREDICTION_MAX_HISTORY + 3; index += 1) {
      history = record(history, text, `${text}\nline ${index}`, index * 2_000);
      text = `${text}\nline ${index}`;
    }
    expect(history).toHaveLength(EDIT_PREDICTION_MAX_HISTORY);
    expect(history.at(-1)?.diff).toContain(`+line ${EDIT_PREDICTION_MAX_HISTORY + 2}`);
    // Only the newest entry keeps its texts, for the next merge.
    expect(history.slice(0, -1).every((entry) => entry.last === undefined)).toBe(true);
  });
});
