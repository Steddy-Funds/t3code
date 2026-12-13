import { describe, expect, it } from "@effect/vitest";

import {
  nameRange,
  rankWorkspaceSymbols,
  snippetToText,
  supportsRange,
  toCompletion,
  toCompletionDetails,
  toDiagnostics,
  toDocumentSymbols,
  toHighlights,
  toHoverMarkdown,
  toLocations,
  toRange,
  toSemanticTokenData,
  toSemanticTokensLegend,
  toSignatureHelp,
  toSymbolKind,
  toTextEdits,
  toWorkspaceSymbols,
  wordRangeBefore,
} from "./lspResults.ts";

const FILE = "file:///a.py";

const range = (line: number, start: number, end: number) => ({
  start: { line, character: start },
  end: { line, character: end },
});

describe("lspResults", () => {
  describe("toRange", () => {
    it.each([
      ["not an object", 1],
      ["an array", [0, 1]],
      ["a missing end", { start: { line: 0, character: 0 } }],
      ["a negative line", { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } }],
      [
        "a fractional character",
        { start: { line: 0, character: 0.5 }, end: { line: 0, character: 1 } },
      ],
      ["a string line", { start: { line: "0", character: 0 }, end: { line: 0, character: 1 } }],
    ])("rejects %s", (_name, value) => {
      expect(toRange(value)).toBeUndefined();
    });

    it("keeps a well formed range", () => {
      expect(toRange(range(2, 3, 9))).toEqual(range(2, 3, 9));
    });
  });

  describe("toLocations", () => {
    it("reads a single location, a list, and null", () => {
      const location = { uri: "file:///a.py", range: range(0, 0, 1) };
      expect(toLocations(location)).toEqual([location]);
      expect(toLocations([location, location])).toEqual([location, location]);
      expect(toLocations(null)).toEqual([]);
      expect(toLocations(undefined)).toEqual([]);
    });

    it("reads a location link by its selection range, not its whole declaration", () => {
      expect(
        toLocations([
          {
            targetUri: "file:///a.py",
            targetRange: range(0, 0, 40),
            targetSelectionRange: range(0, 4, 9),
          },
        ]),
      ).toEqual([{ uri: "file:///a.py", range: range(0, 4, 9) }]);
    });

    it("falls back to the full target range of a link without a selection range", () => {
      expect(toLocations([{ targetUri: "file:///a.py", targetRange: range(1, 0, 5) }])).toEqual([
        { uri: "file:///a.py", range: range(1, 0, 5) },
      ]);
    });

    it("drops entries that are not locations without failing the rest", () => {
      const good = { uri: "file:///a.py", range: range(0, 0, 1) };
      expect(
        toLocations([
          good,
          null,
          "x",
          { uri: 7, range: range(0, 0, 1) },
          { uri: "file:///b.py" },
          { uri: "file:///b.py", range: { start: 1 } },
        ]),
      ).toEqual([good]);
    });
  });

  describe("toSymbolKind", () => {
    it.each([
      [5, "class"],
      [6, "method"],
      [12, "function"],
      [13, "variable"],
      [22, "enumMember"],
      [23, "struct"],
      [4, "module"],
      [26, "typeParameter"],
      [16, "other"],
      [0, "other"],
      [99, "other"],
      [-1, "other"],
      ["5", "other"],
      [undefined, "other"],
    ])("maps %s to %s", (kind, expected) => {
      expect(toSymbolKind(kind)).toBe(expected);
    });
  });

  describe("toDocumentSymbols", () => {
    it("keeps the tree and fills the selection range from the range when absent", () => {
      expect(
        toDocumentSymbols(
          [
            {
              name: "Greeter",
              kind: 5,
              detail: "class",
              range: range(0, 0, 10),
              selectionRange: range(0, 6, 13),
              children: [{ name: "greet", kind: 6, range: range(1, 2, 8) }],
            },
          ],
          FILE,
        ),
      ).toEqual([
        {
          name: "Greeter",
          detail: "class",
          kind: "class",
          range: range(0, 0, 10),
          selectionRange: range(0, 6, 13),
          children: [
            {
              name: "greet",
              kind: "method",
              range: range(1, 2, 8),
              selectionRange: range(1, 2, 8),
              children: [],
            },
          ],
        },
      ]);
    });

    it("reads the flat form by its location range, omits an empty detail, and keeps only this file's", () => {
      expect(
        toDocumentSymbols(
          [
            { name: "f", kind: 12, detail: "", location: { uri: FILE, range: range(3, 0, 4) } },
            {
              name: "g",
              kind: 12,
              location: { uri: "file:///opt/t3/lib.py", range: range(0, 0, 1) },
            },
          ],
          FILE,
        ),
      ).toEqual([
        {
          name: "f",
          kind: "function",
          range: range(3, 0, 4),
          selectionRange: range(3, 0, 4),
          children: [],
        },
      ]);
    });

    it("skips an entry without a name or a range, and anything that is not a list", () => {
      expect(
        toDocumentSymbols(
          [{ kind: 12, range: range(0, 0, 1) }, { name: "x", kind: 12 }, 5, null],
          FILE,
        ),
      ).toEqual([]);
      expect(toDocumentSymbols(null, FILE)).toEqual([]);
      expect(toDocumentSymbols({ name: "x" }, FILE)).toEqual([]);
    });

    it("stops at 5000 symbols", () => {
      const many = Array.from({ length: 6_000 }, (_, index) => ({
        name: `s${index}`,
        kind: 12,
        range: range(index, 0, 1),
      }));
      expect(toDocumentSymbols(many, FILE)).toHaveLength(5_000);
    });

    it("stops descending at depth 32", () => {
      let node: Record<string, unknown> = { name: "leaf", kind: 12, range: range(0, 0, 1) };
      for (let depth = 0; depth < 50; depth++) {
        node = { name: `n${depth}`, kind: 12, range: range(0, 0, 1), children: [node] };
      }
      let levels = 0;
      let current: ReadonlyArray<{ children: ReadonlyArray<unknown> }> = toDocumentSymbols(
        [node],
        FILE,
      ) as never;
      while (current.length > 0) {
        levels += 1;
        current = current[0]!.children as never;
      }
      expect(levels).toBe(33);
    });
  });

  describe("toHoverMarkdown", () => {
    it("reads MarkupContent, a string, and a list of both forms joined by a blank line", () => {
      expect(toHoverMarkdown({ kind: "markdown", value: "**a**" })).toBe("**a**");
      expect(toHoverMarkdown("plain")).toBe("plain");
      expect(
        toHoverMarkdown([
          "one",
          { language: "python", value: "def f()" },
          { kind: "plaintext", value: "two" },
        ]),
      ).toBe("one\n\n```python\ndef f()\n```\n\ntwo");
    });

    it("is null for nothing worth showing", () => {
      expect(toHoverMarkdown(null)).toBeNull();
      expect(toHoverMarkdown("   ")).toBeNull();
      expect(toHoverMarkdown([{ value: 1 }, 2])).toBeNull();
      expect(toHoverMarkdown({ kind: "markdown", value: "" })).toBeNull();
    });

    it("caps the text at 64 KiB", () => {
      expect(toHoverMarkdown("a".repeat(100_000))?.length).toBe(64 * 1024);
    });
  });

  describe("toHighlights", () => {
    it("maps read and write and treats the rest as text", () => {
      expect(
        toHighlights([
          { range: range(0, 0, 1), kind: 2 },
          { range: range(1, 0, 1), kind: 3 },
          { range: range(2, 0, 1), kind: 1 },
          { range: range(3, 0, 1) },
          { range: { nope: true }, kind: 2 },
          null,
        ]),
      ).toEqual([
        { range: range(0, 0, 1), kind: "read" },
        { range: range(1, 0, 1), kind: "write" },
        { range: range(2, 0, 1), kind: "text" },
        { range: range(3, 0, 1), kind: "text" },
      ]);
      expect(toHighlights(null)).toEqual([]);
    });
  });

  describe("toWorkspaceSymbols", () => {
    it("reads the location, the kind and the container, leaving out empty containers", () => {
      const location = { uri: "file:///a.py", range: range(0, 4, 9) };
      expect(
        toWorkspaceSymbols([
          { name: "greet", kind: 12, containerName: "Greeter", location },
          { name: "other", kind: 5, containerName: "", location },
        ]),
      ).toEqual([
        { name: "greet", kind: "function", containerName: "Greeter", location },
        { name: "other", kind: "class", containerName: undefined, location },
      ]);
    });

    it("drops a symbol with no range, such as a WorkspaceSymbol with only a uri", () => {
      expect(
        toWorkspaceSymbols([
          { name: "lazy", kind: 12, location: { uri: "file:///a.py" } },
          { kind: 12, location: { uri: "file:///a.py", range: range(0, 0, 1) } },
        ]),
      ).toEqual([]);
      expect(toWorkspaceSymbols(null)).toEqual([]);
    });
  });

  describe("rankWorkspaceSymbols", () => {
    const named = (...names: ReadonlyArray<string>) => names.map((name) => ({ name }));

    it("ranks the exact name, then the same name in another case, then prefixes, then the rest", () => {
      expect(
        rankWorkspaceSymbols(
          named("a_greet", "greeter", "Greet", "greet", "Greeting", "xgreetx"),
          "greet",
        ).map((symbol) => symbol.name),
      ).toEqual(["greet", "Greet", "greeter", "Greeting", "a_greet", "xgreetx"]);
    });

    it("keeps the server's order inside a rank", () => {
      expect(
        rankWorkspaceSymbols(named("zeta_greet", "alpha_greet", "greet_b", "greet_a"), "greet").map(
          (symbol) => symbol.name,
        ),
      ).toEqual(["greet_b", "greet_a", "zeta_greet", "alpha_greet"]);
    });

    it("returns the list as is for an empty query", () => {
      const symbols = named("b", "a");
      expect(rankWorkspaceSymbols(symbols, "")).toBe(symbols);
    });

    it("does not change its input", () => {
      const symbols = named("b_x", "x");
      rankWorkspaceSymbols(symbols, "x");
      expect(symbols.map((symbol) => symbol.name)).toEqual(["b_x", "x"]);
    });
  });

  describe("nameRange", () => {
    // ty 0.0.94's workspace symbol ranges: the whole declaration, from its first decorator.
    const SOURCE = [
      '@register("Ledger")',
      "@dataclass(",
      "    frozen=True,",
      '    name="Ledger",',
      ")",
      "class Ledger(LedgerBase):",
      "    @property",
      "    def balance(self) -> int:",
      "        return 0",
      "",
      "def ledger_total(ledger: Ledger) -> int:",
      "    return ledger.balance",
      "LEDGER_LIMIT = 10",
      "export default class {}",
      '@route("/receipt(")',
      "class Receipt(Base):",
      "    total = 0",
      "@dataclass",
      "# Payout rows, newest first",
      "class Payout:",
    ];
    const span = (
      startLine: number,
      startCharacter: number,
      endLine: number,
      endCharacter: number,
    ) => ({
      start: { line: startLine, character: startCharacter },
      end: { line: endLine, character: endCharacter },
    });

    it.each([
      [
        "a class past decorators that name it, one spanning lines",
        "Ledger",
        span(0, 0, 8, 16),
        range(5, 6, 12),
      ],
      ["a decorated method", "balance", span(6, 4, 8, 16), range(7, 8, 15)],
      [
        "a function at its keyword, not its parameter's type",
        "ledger_total",
        span(10, 0, 11, 25),
        range(10, 4, 16),
      ],
      [
        "a constant whose range starts at its name",
        "LEDGER_LIMIT",
        span(12, 0, 12, 17),
        range(12, 0, 12),
      ],
      [
        "a class past a decorator whose string holds a bracket",
        "Receipt",
        span(14, 0, 16, 13),
        range(15, 6, 13),
      ],
      ["a class past a comment that names it", "Payout", span(17, 0, 19, 13), range(19, 6, 12)],
    ])("finds %s", (_name, name, given, expected) => {
      expect(nameRange(SOURCE, given, name)).toEqual(expected);
    });

    it.each([
      ["already exactly the name", SOURCE, "Ledger", range(5, 6, 12)],
      ["for a name that is not in the range", SOURCE, "Missing", span(13, 0, 13, 23)],
      [
        "for a name only a longer word holds before the range ends",
        SOURCE,
        "ledger",
        span(10, 0, 10, 16),
      ],
      ["for a file that could not be read", [], "Ledger", span(0, 0, 8, 16)],
    ])("keeps the range %s", (_label, lines, name, given) => {
      expect(nameRange(lines, given, name)).toEqual(given);
    });
  });

  describe("semantic tokens", () => {
    it("keeps whole tokens of non-negative integers and nothing else", () => {
      expect(toSemanticTokenData({ data: [0, 1, 2, 3, 4, 1, 0, 2, 1, 0] })).toEqual([
        0, 1, 2, 3, 4, 1, 0, 2, 1, 0,
      ]);
      expect(toSemanticTokenData({ data: [0, 1, 2, 3] })).toEqual([]);
      expect(toSemanticTokenData({ data: [0, 1, 2, 3, -4] })).toEqual([]);
      expect(toSemanticTokenData({ data: [0, 1, 2, 3, 0.5] })).toEqual([]);
      expect(toSemanticTokenData({ data: "no" })).toEqual([]);
      expect(toSemanticTokenData(null)).toEqual([]);
    });

    it("reads the legend and ignores non-string entries", () => {
      expect(
        toSemanticTokensLegend({
          legend: { tokenTypes: ["class", 1, "function"], tokenModifiers: "x" },
        }),
      ).toEqual({ tokenTypes: ["class", "function"], tokenModifiers: [] });
      expect(toSemanticTokensLegend({})).toBeUndefined();
      expect(toSemanticTokensLegend(undefined)).toBeUndefined();
    });

    it("supports a range only when the provider says so", () => {
      expect(supportsRange({ range: true })).toBe(true);
      expect(supportsRange({ range: {} })).toBe(true);
      expect(supportsRange({ range: false })).toBe(false);
      expect(supportsRange({ full: true })).toBe(false);
      expect(supportsRange(undefined)).toBe(false);
    });
  });

  describe("snippetToText", () => {
    it.each([
      ["placeholders at their defaults", "foo(${1:a}, ${2:b})$0", "foo(a, b)"],
      ["a choice at its first entry", "${1|x,y|}", "x"],
      ["an escaped dollar", "\\$1", "$1"],
      ["a nested placeholder", "${1:a${2:b}}", "ab"],
      ["a variable, which is nothing", "$TM_FILENAME", ""],
      ["a braced variable with a default", "${name:fallback}", "fallback"],
      ["a dollar with nothing after it", "cost $", "cost $"],
    ])("reads %s", (_name, snippet, text) => {
      expect(snippetToText(snippet)).toBe(text);
    });
  });

  describe("wordRangeBefore", () => {
    it.each([
      ["the word before the caret", "  greet", 7, 2],
      ["nothing after a dot", "a.", 2, 2],
      ["letters, digits, underscores and dollars", "x$_9é", 5, 0],
      ["a caret past the line's end", "ab", 9, 0],
    ])("finds %s", (_name, line, character, start) => {
      expect(wordRangeBefore(line, { line: 3, character })).toEqual({
        start: { line: 3, character: start },
        end: { line: 3, character },
      });
    });
  });

  describe("toTextEdits", () => {
    it("maps TextEdits and drops ones that are not", () => {
      expect(
        toTextEdits([
          { range: range(0, 1, 2), newText: "x" },
          { range: range(0, 1, 2) },
          { newText: "y" },
          "no",
        ]),
      ).toEqual([{ range: range(0, 1, 2), text: "x" }]);
      expect(toTextEdits(null)).toEqual([]);
    });

    it("answers none at all for a set over its cap, rather than the first of them", () => {
      const edits = (count: number) =>
        Array.from({ length: count }, () => ({ range: range(0, 0, 0), newText: "x" }));
      expect(toTextEdits(edits(5000))).toHaveLength(5000);
      expect(toTextEdits(edits(5001))).toEqual([]);
      expect(toTextEdits(edits(3), 3)).toHaveLength(3);
      expect(toTextEdits(edits(4), 3)).toEqual([]);
    });
  });

  describe("toCompletion", () => {
    const word = range(4, 2, 3);

    it("uses an item's own textEdit range and text", () => {
      const answer = toCompletion(
        [{ label: "greet", textEdit: { range: range(1, 0, 3), newText: "greeting" } }],
        word,
      );
      expect(answer.items[0]?.edit).toEqual({ range: range(1, 0, 3), text: "greeting" });
    });

    it("uses the insert range of an InsertReplaceEdit", () => {
      const answer = toCompletion(
        [
          {
            label: "greet",
            textEdit: { insert: range(1, 0, 2), replace: range(1, 0, 5), newText: "greet" },
          },
        ],
        word,
      );
      expect(answer.items[0]?.edit.range).toEqual(range(1, 0, 2));
    });

    it("falls back to the word before the caret, and to the label for its text", () => {
      const answer = toCompletion(
        [{ label: "plain" }, { label: "shown", insertText: "inserted" }],
        word,
      );
      expect(answer.items.map((item) => item.edit)).toEqual([
        { range: word, text: "plain" },
        { range: word, text: "inserted" },
      ]);
    });

    it("applies the list's itemDefaults to the items without their own", () => {
      const answer = toCompletion(
        {
          itemDefaults: { editRange: range(2, 0, 4), insertTextFormat: 2 },
          items: [
            { label: "a", insertText: "a(${1:x})" },
            { label: "b", textEdit: { range: range(3, 0, 1), newText: "b" } },
          ],
        },
        word,
      );
      expect(answer.items.map((item) => item.edit)).toEqual([
        { range: range(2, 0, 4), text: "a(x)" },
        { range: range(3, 0, 1), text: "b" },
      ]);
    });

    it("turns a snippet into plain text", () => {
      const answer = toCompletion(
        [{ label: "f", insertText: "f(${1:a}, $2)$0", insertTextFormat: 2 }],
        word,
      );
      expect(answer.items[0]?.edit.text).toBe("f(a, )");
    });

    it("takes the detail from the item, else from its label details, as one short line", () => {
      const answer = toCompletion(
        [
          { label: "a", detail: "def a()\nmore" },
          { label: "b", labelDetails: { detail: "(x)", description: "mod" } },
          { label: "c", detail: "  ", labelDetails: { description: "only" } },
          { label: "d", detail: "z".repeat(300) },
          { label: "e" },
        ],
        word,
      );
      expect(answer.items.map((item) => item.detail)).toEqual([
        "def a()",
        "(x) mod",
        "only",
        "z".repeat(200),
        undefined,
      ]);
    });

    it("maps the kind number, and anything out of range to other", () => {
      const answer = toCompletion(
        [
          { label: "a", kind: 14 },
          { label: "b", kind: 3 },
          { label: "c", kind: 99 },
          { label: "d", kind: 0 },
          { label: "e" },
        ],
        word,
      );
      expect(answer.items.map((item) => item.kind)).toEqual([
        "keyword",
        "function",
        "other",
        "other",
        "other",
      ]);
    });

    it("marks deprecated by the flag or by tag 1", () => {
      const answer = toCompletion(
        [
          { label: "a", deprecated: true },
          { label: "b", tags: [1] },
          { label: "c", tags: [2] },
        ],
        word,
      );
      expect(answer.items.map((item) => item.deprecated)).toEqual([true, true, undefined]);
    });

    it("cuts a label to 200, and skips items with no label", () => {
      const answer = toCompletion([{ label: "l".repeat(300) }, { label: 1 }, null], word);
      expect(answer.items).toHaveLength(1);
      expect(answer.items[0]?.label).toHaveLength(200);
    });

    it("leaves out an item whose edit text is over 2,000 characters, rather than cut it", () => {
      const answer = toCompletion(
        [
          { label: "fits", insertText: "t".repeat(2000) },
          { label: "over", insertText: "t".repeat(2001) },
        ],
        word,
      );
      expect(answer.items.map((item) => item.label)).toEqual(["fits"]);
      expect(answer.items[0]?.edit.text).toHaveLength(2000);
      expect(answer.raw).toHaveLength(1);
    });

    it("leaves out an item with more than 16 additional edits, rather than keep part of them", () => {
      const edits = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          range: range(0, 0, 0),
          newText: String(index),
        }));
      const answer = toCompletion(
        [
          { label: "fits", additionalTextEdits: edits(16) },
          { label: "over", additionalTextEdits: edits(17) },
        ],
        word,
      );
      expect(answer.items.map((item) => item.label)).toEqual(["fits"]);
      expect(answer.items[0]?.additionalEdits).toHaveLength(16);
      expect(answer.raw).toHaveLength(1);
    });

    it("sorts by sortText, then by label, and keeps the server's own item for each", () => {
      const answer = toCompletion(
        [
          { label: "b" },
          { label: "c", sortText: "0" },
          { label: "a" },
          { label: "z", sortText: "a" },
        ],
        word,
      );
      // An item without sortText sorts by its label.
      expect(answer.items.map((item) => item.label)).toEqual(["c", "a", "z", "b"]);
      expect(answer.raw).toEqual([
        { label: "c", sortText: "0" },
        { label: "a" },
        { label: "z", sortText: "a" },
        { label: "b" },
      ]);
    });

    it("keeps 200 of 250, in sort order, and says the list is incomplete", () => {
      const items = Array.from({ length: 250 }, (_, index) => ({
        label: `item${index}`,
        sortText: String(250 - index).padStart(4, "0"),
      }));
      const answer = toCompletion(items, word);
      expect(answer.items).toHaveLength(200);
      expect(answer.raw).toHaveLength(200);
      expect(answer.items[0]?.label).toBe("item249");
      expect(answer.items[199]?.label).toBe("item50");
      expect(answer.isIncomplete).toBe(true);
    });

    it("passes the server's own isIncomplete through, and is complete otherwise", () => {
      expect(toCompletion({ isIncomplete: true, items: [{ label: "a" }] }, word).isIncomplete).toBe(
        true,
      );
      expect(
        toCompletion({ isIncomplete: false, items: [{ label: "a" }] }, word).isIncomplete,
      ).toBe(false);
      expect(toCompletion(null, word)).toEqual({ items: [], raw: [], isIncomplete: false });
    });
  });

  describe("toCompletionDetails", () => {
    it("reads a resolved item's detail, documentation and additional edits", () => {
      expect(
        toCompletionDetails({
          detail: "def greet()",
          documentation: { kind: "markdown", value: "Greets." },
          additionalTextEdits: [{ range: range(0, 0, 0), newText: "import greet\n" }],
        }),
      ).toEqual({
        detail: "def greet()",
        documentation: "Greets.",
        additionalEdits: [{ range: range(0, 0, 0), text: "import greet\n" }],
      });
      expect(toCompletionDetails({ documentation: "plain" }).documentation).toBe("plain");
      const seventeen = Array.from({ length: 17 }, () => ({
        range: range(0, 0, 0),
        newText: "x",
      }));
      expect(toCompletionDetails({ additionalTextEdits: seventeen }).additionalEdits).toEqual([]);
      expect(toCompletionDetails({})).toEqual({
        detail: undefined,
        documentation: null,
        additionalEdits: [],
      });
    });
  });

  describe("toSignatureHelp", () => {
    it("maps string parameter labels to offsets, left to right", () => {
      const help = toSignatureHelp({
        signatures: [
          { label: "f(a, b)", parameters: [{ label: "a" }, { label: "b" }] },
          { label: "g(x, x)", parameters: [{ label: "x" }, { label: "x" }] },
        ],
      });
      expect(help.signatures.map((signature) => signature.parameters)).toEqual([
        [
          { start: 2, end: 3 },
          { start: 5, end: 6 },
        ],
        // The second `x` is the second occurrence, not the first again.
        [
          { start: 2, end: 3 },
          { start: 5, end: 6 },
        ],
      ]);
    });

    it("passes [start, end] labels through and drops the ones out of range", () => {
      const help = toSignatureHelp({
        signatures: [
          {
            label: "f(a, b)",
            parameters: [
              { label: [2, 3] },
              { label: [5, 40] },
              { label: [4, 2] },
              { label: [-1, 2] },
              { label: "missing" },
              { label: "" },
              {},
            ],
          },
        ],
      });
      expect(help.signatures[0]?.parameters).toEqual([{ start: 2, end: 3 }]);
    });

    it("keeps the active signature and parameters, and resets an active signature past the end", () => {
      const signatures = [{ label: "f(a)", parameters: [{ label: "a" }], activeParameter: 1 }];
      expect(toSignatureHelp({ signatures, activeSignature: 0, activeParameter: 2 })).toMatchObject(
        {
          activeSignature: 0,
          activeParameter: 2,
          signatures: [{ activeParameter: 1 }],
        },
      );
      expect(toSignatureHelp({ signatures, activeSignature: 1 }).activeSignature).toBe(0);
      expect(toSignatureHelp({ signatures }).activeParameter).toBeUndefined();
    });

    it("reads documentation as markdown, and nothing as no signatures", () => {
      const help = toSignatureHelp({
        signatures: [{ label: "f()", documentation: { kind: "markdown", value: "**Does it.**" } }],
      });
      expect(help.signatures[0]?.documentation).toBe("**Does it.**");
      expect(toSignatureHelp(null)).toEqual({
        signatures: [],
        activeSignature: 0,
        activeParameter: undefined,
      });
    });

    it("keeps 10 signatures and cuts a label to 1000", () => {
      const help = toSignatureHelp({
        signatures: Array.from({ length: 12 }, () => ({ label: "s".repeat(1500) })),
      });
      expect(help.signatures).toHaveLength(10);
      expect(help.signatures[0]?.label).toHaveLength(1000);
    });
  });

  describe("toDiagnostics", () => {
    it("maps severity, code and source, and an absent severity is an error", () => {
      expect(
        toDiagnostics([
          { range: range(0, 0, 1), message: "a", severity: 2, code: 7, source: "tsp" },
          { range: range(1, 0, 1), message: "b", code: "E1" },
          { range: range(2, 0, 1), message: "c", severity: 3 },
          { range: range(3, 0, 1), message: "d", severity: 4 },
          { range: range(4, 0, 1), message: "e", severity: 1 },
        ]),
      ).toEqual({
        diagnostics: [
          { range: range(0, 0, 1), message: "a", severity: "warning", code: "7", source: "tsp" },
          { range: range(1, 0, 1), message: "b", severity: "error", code: "E1" },
          { range: range(2, 0, 1), message: "c", severity: "info" },
          { range: range(3, 0, 1), message: "d", severity: "hint" },
          { range: range(4, 0, 1), message: "e", severity: "error" },
        ],
        truncated: false,
      });
    });

    it("drops entries with no message or range, and nothing is no diagnostics", () => {
      expect(
        toDiagnostics([{ range: range(0, 0, 1) }, { message: "x" }, { message: "y", range: 1 }])
          .diagnostics,
      ).toEqual([]);
      expect(toDiagnostics(undefined)).toEqual({ diagnostics: [], truncated: false });
    });

    it("keeps 500 and says it left some out", () => {
      const reported = Array.from({ length: 501 }, (_, index) => ({
        range: range(index, 0, 1),
        message: `m${index}`,
      }));
      const result = toDiagnostics(reported);
      expect(result.diagnostics).toHaveLength(500);
      expect(result.truncated).toBe(true);
      expect(toDiagnostics(reported.slice(0, 500)).truncated).toBe(false);
    });

    it("cuts a message to 2000", () => {
      expect(
        toDiagnostics([{ range: range(0, 0, 1), message: "m".repeat(2500) }]).diagnostics[0]
          ?.message,
      ).toHaveLength(2000);
    });
  });
});
