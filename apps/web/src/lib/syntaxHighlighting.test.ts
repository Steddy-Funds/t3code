import { getFiletypeFromFileName, type ThemedToken } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { getSyntaxHighlighterPromise } from "./syntaxHighlighting";
import { DIFF_THEME_NAMES } from "./diffRendering";

describe("dialect file types", () => {
  it.each([
    ["src/init.luau", "lua"],
    ["styles/page.xsl", "xml"],
    ["styles/page.xslt", "xml"],
  ])("%s highlights as %s", (path, language) => {
    expect(getFiletypeFromFileName(path)).toBe(language);
  });
});

const SAMPLES = [
  {
    name: "assembly",
    code: "mov eax, 42 ; answer\nret",
    hints: [
      "asm",
      "assembly",
      "s",
      ...["asm", "ASM", "s", "S", "nasm", "NASM"].map((ext) => `src/start.${ext}`),
    ],
  },
  {
    name: "verilog",
    code: "module top(input wire clk);\n  reg [7:0] q; // count\nendmodule",
    hints: ["verilog", "src/top.v", "src/defs.vh"],
  },
  {
    name: "systemverilog",
    code: "module top(input logic clk);\n  always_ff @(posedge clk) q <= 8'd1; // count\nendmodule",
    hints: ["systemverilog", "system-verilog", "src/top.sv", "src/defs.svh"],
  },
  {
    name: "vhdl",
    code: "entity top is\n  port (clk : in std_logic); -- clock\nend entity;",
    hints: ["vhdl", "src/top.vhd", "src/top.vhdl"],
  },
].flatMap(({ name, code, hints }) => hints.map((hint) => ({ name, code, hint })));

it.each(SAMPLES)("highlights $name in $hint", async ({ code, hint }) => {
  const language = hint.includes("/") ? getFiletypeFromFileName(hint) : hint;
  const highlighter = await getSyntaxHighlighterPromise(language);
  for (const theme of Object.values(DIFF_THEME_NAMES)) {
    const { tokens } = highlighter.codeToTokens(code, { lang: language, theme });
    expect(tokens.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(code);
    expect(new Set(tokens.flat().map((token) => token.color)).size).toBeGreaterThan(1);
  }
});

type ExplainedToken = ThemedToken & {
  explanation?: ReadonlyArray<{ scopes: ReadonlyArray<{ scopeName: string }> }>;
};

describe("TSP", () => {
  const scopesOf = async (path: string, code: string) => {
    const language = getFiletypeFromFileName(path);
    const highlighter = await getSyntaxHighlighterPromise(language);
    // Shiki-backed languages also report the TextMate scopes behind each token.
    const options = { lang: language, theme: DIFF_THEME_NAMES.dark, includeExplanation: true };
    const tokens: ReadonlyArray<ReadonlyArray<ExplainedToken>> = highlighter.codeToTokens(
      code,
      options,
    ).tokens;
    expect(tokens.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(code);
    return tokens.flat().map((token) => ({
      content: token.content,
      color: token.color,
      scopes:
        token.explanation?.flatMap((part) => part.scopes.map((scope) => scope.scopeName)) ?? [],
    }));
  };
  const scopesAt = (tokens: Awaited<ReturnType<typeof scopesOf>>, content: string) =>
    tokens.find((token) => token.content === content)?.scopes ?? [];

  it("highlights a .tsp file, with its Python block in Python", async () => {
    const tokens = await scopesOf(
      "credits/label.tsp",
      "record Decision(side: Side);\nfunction similar(c: Credit): float <?python\n    return 0.0\n?>",
    );
    expect(scopesAt(tokens, "record")).toContain("storage.type.record.tsp");
    expect(scopesAt(tokens, "Decision")).toContain("entity.name.type.record.tsp");
    expect(scopesAt(tokens, "similar")).toContain("entity.name.function.tsp");
    expect(scopesAt(tokens, "return")).toContain("keyword.control.flow.python");
    expect(new Set(tokens.map((token) => token.color)).size).toBeGreaterThan(3);
  });

  it("highlights a .md.tspx template as Markdown with TSP in its tags", async () => {
    const tokens = await scopesOf(
      "billing/invoice-email.md.tspx",
      "# Invoice\n<? params loan: Loan ?>\nDear ${loan.borrower}, **thanks**",
    );
    expect(scopesAt(tokens, "#")).toContain("punctuation.definition.heading.markdown");
    expect(scopesAt(tokens, "params")).toContain("storage.type.params.tspx");
    expect(scopesAt(tokens, "Loan")).toContain("entity.name.type.tsp");
    expect(scopesAt(tokens, "borrower")).toContain("variable.other.property.tsp");
    expect(scopesAt(tokens, "thanks")).toContain("markup.bold.markdown");
  });

  it.each([
    ["page.html.tspx", "tspx-html"],
    ["notes.tspx", "tspx"],
    ["notes.txt.tspx", "tspx"],
  ])("%s highlights as %s", (path, language) => {
    expect(getFiletypeFromFileName(path)).toBe(language);
  });

  it("keeps an unknown <?lang block as one plain run inside the TSP", async () => {
    const tokens = await scopesOf("x.tsp", 'let a = <?cobol\nDISPLAY "hi".\n?>;');
    expect(scopesAt(tokens, "cobol")).toContain("entity.name.tag.language.tsp");
    expect(scopesAt(tokens, 'DISPLAY "hi".')).toContain("source.tsp");
    expect(scopesAt(tokens, ";")).toContain("punctuation.terminator.statement.tsp");
  });
});
