import type { CodeScopeAnchor, CodeScopeSection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  lowerBlock,
  predictionTouchesScopeComment,
  scopeChips,
  scopeComments,
  scopeResolutions,
  type ScopeComment,
} from "./tspScopeComments.ts";

const BLOCK = [
  "/* in shop/payments/pay.tsp, after the hold */",
  "let fee = feeFor(o);",
  "",
  "/* a new function beside charge */",
  "function feeFor(o: Order): int {",
  "    /* 3% in shop/x.tsp */",
  "    0",
  "}",
  "// src/shop/contracts.tsp",
  'record Fee(note: str = "/* not.tsp */");',
].join("\n");

const PAY: CodeScopeAnchor = {
  path: "shop/payments/pay.tsp",
  exists: true,
  namespace: "shop.payments",
  line: 25,
};
const CONTRACTS: CodeScopeAnchor = {
  path: "src/shop/contracts.tsp",
  exists: true,
  namespace: "shop",
  line: 58,
};

const lines = (text: string) => text.split("\n");
const noPick = () => undefined;

describe("scopeComments", () => {
  it("finds standalone top-level comments and the paths they name", () => {
    const found = scopeComments(BLOCK);

    expect(found.map((comment) => [comment.line, comment.path])).toEqual([
      [0, "shop/payments/pay.tsp"],
      [3, null],
      [8, "src/shop/contracts.tsp"],
    ]);
    expect(found[0]).toMatchObject({
      lineCount: 1,
      endCharacter: 46,
      words: "in shop/payments/pay.tsp, after the hold",
      marker: null,
    });
  });

  it("reads no comment inside braces, beside code, or inside a string", () => {
    const text = 'let x = 1; /* shop/a.tsp */\n{\n/* shop/b.tsp */\n}\nlet s = "/* shop/c.tsp */";';

    expect(scopeComments(text)).toEqual([]);
  });

  it("counts the lines of a multi-line string, so a later comment keeps its line", () => {
    const text = "let s = `one\ntwo\nthree`;\n// shop/pay.tsp\nlet a = 1;";

    expect(scopeComments(text).map((comment) => comment.line)).toEqual([3]);
  });

  it("spans a multi-line comment, and reads TSP's marker as one", () => {
    const text =
      "/* the shop's\n   contracts.tsp file */\nlet a = 1;\n/* shop/pay.tsp: namespace shop */";
    const [multi, marker] = scopeComments(text);

    expect(multi).toMatchObject({ line: 0, lineCount: 2, endCharacter: 24, path: "contracts.tsp" });
    expect(marker).toMatchObject({
      line: 3,
      marker: { path: "shop/pay.tsp", namespace: "shop" },
      path: "shop/pay.tsp",
    });
  });
});

describe("lowerBlock", () => {
  const resolve = (text: string, anchors: ReadonlyArray<CodeScopeAnchor>) => {
    const comments = scopeComments(text).filter((comment) => comment.path !== null);
    return comments.map((comment, index) => ({ comment, anchor: anchors[index]! }));
  };

  it("writes TSP's marker on a comment's line and keeps every other line byte for byte", () => {
    const lowered = lowerBlock(BLOCK, resolve(BLOCK, [PAY, CONTRACTS]));

    expect(lines(lowered)).toHaveLength(lines(BLOCK).length);
    expect(lines(lowered)[0]).toBe("/* shop/payments/pay.tsp: namespace shop.payments */");
    expect(lines(lowered)[8]).toBe("/* src/shop/contracts.tsp: namespace shop */");
    for (const index of [1, 2, 3, 4, 5, 6, 7, 9]) {
      expect(lines(lowered)[index]).toBe(lines(BLOCK)[index]);
    }
  });

  it("blanks a multi-line comment's later lines", () => {
    const text = "/* the\n   shop/pay.tsp file */\nlet a = 1;";

    expect(lowerBlock(text, resolve(text, [PAY]))).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments */\n\nlet a = 1;",
    );
  });

  it("leaves a canonical marker as written, and a root namespace TSP cannot read unlowered", () => {
    const text = "/* shop/pay.tsp: namespace shop */\nlet a = 1;\n// main.tsp\nlet b = 2;";
    const [marker, root] = scopeComments(text);
    const lowered = lowerBlock(text, [
      { comment: marker!, anchor: { path: "other/x.tsp", namespace: "other" } },
      { comment: root!, anchor: { path: "main.tsp", namespace: "" } },
    ]);

    expect(lowered).toBe(text);
  });

  // TSP L12c reads `namespace <ns>` only at the tail's start, up to `,` or `;`.
  it("puts the namespace first and the words after it in a free tail", () => {
    const text = "/* draft for the cart page, in src/shop/detail.tsp */\nlet a = 1;";
    const lowered = lowerBlock(
      text,
      resolve(text, [{ path: "src/shop/detail.tsp", exists: true, namespace: "shop.Nested" }]),
      { freeTail: true },
    );

    expect(lines(lowered)[0]).toBe(
      "/* src/shop/detail.tsp: namespace shop.Nested; draft for the cart page, in src/shop/detail.tsp */",
    );
  });

  it("keeps a CRLF line's carriage return", () => {
    const text = "// shop/pay.tsp\r\nlet a = 1;";

    expect(lowerBlock(text, resolve(text, [PAY]))).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments */\r\nlet a = 1;",
    );
  });
});

describe("scopeChips", () => {
  const comments = scopeComments(BLOCK);
  const lookup = (anchors: Record<string, CodeScopeAnchor | null>) => (path: string) =>
    Object.hasOwn(anchors, path) ? anchors[path] : undefined;
  const evidence: CodeScopeSection = {
    range: { start: { line: 3, character: 0 }, end: { line: 8, character: 0 } },
    source: "evidence",
    placement: { path: "shop/payments/pay.tsp", namespace: "shop.payments" },
    candidates: [
      { path: "shop/payments/pay.tsp", namespace: "shop.payments" },
      { path: "shop/refunds.tsp", namespace: "shop" },
    ],
  };

  it("resolves a path comment, waits on one not looked up, and says when a path has no place", () => {
    const chips = scopeChips(
      comments,
      10,
      lookup({ "shop/payments/pay.tsp": PAY, "src/shop/contracts.tsp": null }),
      noPick,
      [],
    );

    expect(chips.map((chip) => chip.state._tag)).toEqual(["resolved", "unresolved"]);
    expect(chips[0]!.governs).toEqual({ start: 0, end: 7 });
    expect(chips[1]!.governs).toEqual({ start: 8, end: 9 });
    expect(scopeChips(comments, 10, lookup({}), noPick, [])[0]!.state._tag).toBe("resolving");
  });

  it("gives a free-form comment a chip only where the server placed its section by evidence", () => {
    const chips = scopeChips(comments, 10, lookup({}), noPick, [evidence]);
    const free = chips.find((chip) => chip.comment.line === 3);

    expect(free?.state).toMatchObject({
      _tag: "resolved",
      by: "evidence",
      anchor: { path: "shop/payments/pay.tsp" },
      candidates: evidence.candidates,
    });
    expect(
      scopeChips(comments, 10, lookup({}), noPick, []).some((chip) => chip.comment.line === 3),
    ).toBe(false);
  });

  it("leaves the server's own evidence unlowered, so its chip stays put", () => {
    const chips = scopeChips(comments, 10, lookup({}), noPick, [evidence]);

    expect(scopeResolutions(chips)).toEqual([]);
  });

  it("lets a pick outrank the path, and lowers what was picked", () => {
    const refunds: CodeScopeAnchor = { path: "shop/refunds.tsp", exists: true, namespace: "shop" };
    const picked = (comment: ScopeComment) => (comment.line === 0 ? refunds : undefined);
    const chips = scopeChips(comments, 10, lookup({ "shop/payments/pay.tsp": PAY }), picked, []);

    expect(chips[0]!.state).toMatchObject({ _tag: "resolved", by: "user", anchor: refunds });
    expect(scopeResolutions(chips).map((resolution) => resolution.anchor.path)).toEqual([
      "shop/refunds.tsp",
    ]);
  });
});

describe("predictionTouchesScopeComment", () => {
  const comments = scopeComments(
    [
      "/* in shop/pay.tsp,",
      "   after the hold */",
      "let fee = 1;",
      "/* shop/x.tsp */",
      "let y = 2;",
    ].join("\n"),
  );
  const at = (line: number, character: number) => ({ line, character });
  const edit = (start: [number, number], end: [number, number], newText = "x") => ({
    range: { start: at(...start), end: at(...end) },
    newText,
  });

  it("refuses an edit on any line of a multi-line comment, an insertion included", () => {
    expect(predictionTouchesScopeComment([edit([1, 21], [1, 21])], comments)).toBe(true);
    expect(predictionTouchesScopeComment([edit([0, 3], [0, 5])], comments)).toBe(true);
  });

  it("refuses an edit whose range crosses a comment line", () => {
    expect(predictionTouchesScopeComment([edit([2, 0], [4, 0], "")], comments)).toBe(true);
  });

  it("refuses the prediction when one of its edits touches a comment", () => {
    expect(
      predictionTouchesScopeComment([edit([2, 12], [2, 12]), edit([3, 0], [3, 2])], comments),
    ).toBe(true);
  });

  it("allows edits on code lines, including the line right after a comment", () => {
    expect(
      predictionTouchesScopeComment([edit([2, 0], [2, 12]), edit([4, 0], [4, 0])], comments),
    ).toBe(false);
  });
});
