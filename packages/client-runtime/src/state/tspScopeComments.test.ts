import type { CodeScopeAnchor, CodeScopeSection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  lowerBlock,
  predictionTouchesScopeComment,
  scopeAsks,
  scopeChips,
  scopeComments,
  scopeResolutions,
  type ScopeComment,
  type ScopeModelResolution,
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
    expect(lines(lowered)[0]).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments; in shop/payments/pay.tsp, after the hold */",
    );
    expect(lines(lowered)[8]).toBe(
      "/* src/shop/contracts.tsp: namespace shop; src/shop/contracts.tsp */",
    );
    for (const index of [1, 2, 3, 4, 5, 6, 7, 9]) {
      expect(lines(lowered)[index]).toBe(lines(BLOCK)[index]);
    }
  });

  it("blanks a multi-line comment's later lines", () => {
    const text = "/* the\n   shop/pay.tsp file */\nlet a = 1;";

    expect(lowerBlock(text, resolve(text, [PAY]))).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments; the shop/pay.tsp file */\n\nlet a = 1;",
    );
  });

  it("leaves a canonical marker as written, and gives a root place no namespace directive", () => {
    const text = "/* shop/pay.tsp: namespace shop */\nlet a = 1;\n// main.tsp\nlet b = 2;";
    const [marker, root] = scopeComments(text);
    const lowered = lowerBlock(text, [
      { comment: marker!, anchor: { path: "other/x.tsp", namespace: "other" } },
      { comment: root!, anchor: { path: "main.tsp", namespace: "" } },
    ]);

    expect(lines(lowered)[0]).toBe(lines(text)[0]);
    expect(lines(lowered)[2]).toBe("/* main.tsp: main.tsp */");
  });

  it("never lets a root place's words read as a namespace directive", () => {
    const text = "// namespace evil; at the root\nlet a = 1;";
    const [comment] = scopeComments(text);
    const lowered = lowerBlock(text, [
      { comment: comment!, anchor: { path: "main.tsp", namespace: "" } },
    ]);

    expect(lines(lowered)[0]).toBe("/* main.tsp: ; namespace evil; at the root */");
  });

  it("breaks a block terminator in a line comment's words, so the marker stays one comment", () => {
    const text = "// pay */ here\nlet a = 1;";
    const [comment] = scopeComments(text);
    const lowered = lowerBlock(text, [{ comment: comment!, anchor: PAY }]);

    expect(lines(lowered)[0]).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments; pay * / here */",
    );
  });

  // TSP L12c reads `namespace <ns>` only at the tail's start, up to `,` or `;`.
  it("puts the namespace first and the words after it in a free tail", () => {
    const text = "/* draft for the cart page, in src/shop/detail.tsp */\nlet a = 1;";
    const lowered = lowerBlock(
      text,
      resolve(text, [{ path: "src/shop/detail.tsp", exists: true, namespace: "shop.Nested" }]),
    );

    expect(lines(lowered)[0]).toBe(
      "/* src/shop/detail.tsp: namespace shop.Nested; draft for the cart page, in src/shop/detail.tsp */",
    );
  });

  it("keeps a CRLF line's carriage return", () => {
    const text = "// shop/pay.tsp\r\nlet a = 1;";

    expect(lowerBlock(text, resolve(text, [PAY]))).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments; shop/pay.tsp */\r\nlet a = 1;",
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

describe("a free-form comment the model places", () => {
  const comments = scopeComments(BLOCK);
  const free = comments.find((comment) => comment.line === 3)!;
  const REFUNDS = { path: "shop/refunds.tsp", namespace: "shop.refunds" };
  const RETURNS = { path: "shop/returns.tsp", namespace: "shop.returns" };
  // TSP's tie: the code under the comment fits two places equally.
  const tie: CodeScopeSection = {
    range: { start: { line: 4, character: 0 }, end: { line: 8, character: 0 } },
    source: "none",
    placement: { namespace: "shop" },
    candidates: [REFUNDS, RETURNS],
  };
  const resolvedAs = (resolution: ScopeModelResolution | undefined) => (comment: ScopeComment) =>
    comment === free ? resolution : undefined;
  const anchors = (path: string): CodeScopeAnchor | undefined =>
    path === REFUNDS.path ? { path, exists: true, namespace: "shop", line: 14 } : undefined;
  const chipOf = (resolution: ScopeModelResolution | undefined) =>
    scopeChips(comments, 10, anchors, noPick, [tie], resolvedAs(resolution)).find(
      (chip) => chip.comment === free,
    );

  it("asks about a comment over a tie, once per candidate set, and never about a path comment", () => {
    expect(scopeAsks(comments, [tie], noPick, resolvedAs(undefined))).toEqual([
      { comment: free, candidates: [REFUNDS, RETURNS] },
    ]);
    // Answered for these candidates: no second ask, whatever the answer was.
    for (const resolution of [
      { _tag: "pending", candidates: [RETURNS, REFUNDS] },
      { _tag: "none", candidates: [REFUNDS, RETURNS] },
      { _tag: "failed", candidates: [REFUNDS, RETURNS] },
    ] as const) {
      expect(scopeAsks(comments, [tie], noPick, resolvedAs(resolution))).toEqual([]);
    }
    // Other code under it brought other candidates: asked again.
    const other = { ...tie, candidates: [REFUNDS, { path: "shop/fees.tsp", namespace: "shop" }] };
    expect(
      scopeAsks(
        comments,
        [other],
        noPick,
        resolvedAs({ _tag: "none", candidates: [REFUNDS, RETURNS] }),
      ),
    ).toHaveLength(1);
  });

  it("asks nothing when the server's evidence decides, a marker places it, or the user picked", () => {
    expect(
      scopeAsks(comments, [{ ...tie, source: "evidence" }], noPick, resolvedAs(undefined)),
    ).toEqual([]);
    expect(
      scopeAsks(comments, [{ ...tie, source: "marker" }], noPick, resolvedAs(undefined)),
    ).toEqual([]);
    expect(
      scopeAsks(comments, [{ ...tie, candidates: [] }], noPick, resolvedAs(undefined)),
    ).toEqual([]);
    expect(
      scopeAsks(
        comments,
        [tie],
        (comment) => (comment === free ? "none" : undefined),
        resolvedAs(undefined),
      ),
    ).toEqual([]);
  });

  // A model API that is down never leaves a chip dashed for good: its places stay pickable.
  it("offers the candidates while the model API is down, and asks again only when the host clears it", () => {
    const paused = { _tag: "paused", candidates: [REFUNDS, RETURNS] } as const;

    expect(scopeAsks(comments, [tie], noPick, resolvedAs(paused))).toEqual([]);
    expect(chipOf(paused)?.state).toEqual({ _tag: "unresolved", candidates: [REFUNDS, RETURNS] });
  });

  it("shows the dashed chip while the model runs, and the place with a count once it chose", () => {
    expect(chipOf({ _tag: "pending", candidates: [REFUNDS, RETURNS] })?.state).toEqual({
      _tag: "resolving",
    });
    const chip = chipOf({ _tag: "chosen", candidate: REFUNDS, candidates: [REFUNDS, RETURNS] });

    // The candidate's namespace stands, so the marker keeps its exact scope.
    expect(chip?.state).toEqual({
      _tag: "resolved",
      by: "model",
      anchor: { path: REFUNDS.path, exists: true, namespace: "shop.refunds", line: 14 },
      candidates: [REFUNDS, RETURNS],
    });
    expect(scopeResolutions([chip!])).toEqual([
      { comment: free, anchor: chip!.state._tag === "resolved" ? chip!.state.anchor : null },
    ]);
  });

  it("waits on a chosen place's lookup, as for a path comment", () => {
    expect(
      chipOf({ _tag: "chosen", candidate: RETURNS, candidates: [REFUNDS, RETURNS] })?.state,
    ).toEqual({ _tag: "resolving" });
  });

  it("offers the candidates when the model found none or failed", () => {
    for (const _tag of ["none", "failed"] as const) {
      expect(chipOf({ _tag, candidates: [REFUNDS, RETURNS] })?.state).toEqual({
        _tag: "unresolved",
        candidates: [REFUNDS, RETURNS],
      });
    }
  });

  it("lets a pick beat the model, and Not a place take the chip away", () => {
    const chosen = { _tag: "chosen", candidate: REFUNDS, candidates: [REFUNDS, RETURNS] } as const;
    const user: CodeScopeAnchor = {
      path: RETURNS.path,
      exists: true,
      namespace: RETURNS.namespace,
    };
    const picked = scopeChips(
      comments,
      10,
      anchors,
      (comment) => (comment === free ? user : undefined),
      [tie],
      resolvedAs(chosen),
    );
    const dismissed = scopeChips(
      comments,
      10,
      anchors,
      (comment) => (comment === free ? "none" : undefined),
      [tie],
      resolvedAs(chosen),
    );

    expect(picked.find((chip) => chip.comment === free)?.state).toMatchObject({
      by: "user",
      anchor: user,
    });
    expect(dismissed.some((chip) => chip.comment === free)).toBe(false);
  });

  it("lowers the model's choice with the comment's words in the tail", () => {
    const chip = chipOf({ _tag: "chosen", candidate: REFUNDS, candidates: [REFUNDS, RETURNS] })!;

    expect(lines(lowerBlock(BLOCK, scopeResolutions([chip])))[3]).toBe(
      "/* shop/refunds.tsp: namespace shop.refunds; a new function beside charge */",
    );
  });

  it("has no chip with no lookup, as before the model", () => {
    expect(chipOf(undefined)).toBeUndefined();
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
