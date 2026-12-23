import { getFiletypeFromFileName, resolveLanguage, withEmbeddedLanguages } from "@pierre/diffs";
import { MATERIAL_OCEAN_THEME } from "@t3tools/shared/themePalettes";
import { describe, expect, it } from "vite-plus/test";

import { getSyntaxHighlighterPromise } from "./syntaxHighlighting";
import { ALL_DIFF_THEME_NAMES, DIFF_THEME_NAMES } from "./diffRendering";
import { grammarToken, grammarTokens } from "../../test/grammarTokens";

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

describe("theme syntax tables", () => {
  const syntax = MATERIAL_OCEAN_THEME.editor!.dark!.syntax.style.syntax;
  const theme = "material-deep-ocean";

  async function lineTokens(language: string, code: string, lineMarker: string) {
    const highlighter = await getSyntaxHighlighterPromise(language);
    const { tokens } = highlighter.codeToTokens(code, { lang: language, theme });
    const line = tokens.find((candidate) =>
      candidate
        .map((token) => token.content)
        .join("")
        .includes(lineMarker),
    );
    if (!line) throw new Error(`no line with ${lineMarker}`);
    return (content: string) => {
      const token = line.find((candidate) => candidate.content.trim() === content);
      if (!token) throw new Error(`no token ${content} on the line with ${lineMarker}`);
      return token;
    };
  }

  // The expected colour and italic flag come from the table, so a retuned theme keeps passing.
  function expectScope(token: { color?: string; fontStyle?: number }, key: string) {
    const setting = syntax[key]!;
    expect(token.color?.toLowerCase(), key).toBe(setting.color.toLowerCase());
    expect(((token.fontStyle ?? 0) & 1) === 1, `${key} italic`).toBe(
      setting.font_style === "italic",
    );
  }

  it("resolves every theme name synchronously on a highlighter", async () => {
    const highlighter = await getSyntaxHighlighterPromise("typescript");
    for (const name of ALL_DIFF_THEME_NAMES) {
      const { tokens } = highlighter.codeToTokens("const a = 'b'; // c", {
        lang: "typescript",
        theme: name,
      });
      expect(new Set(tokens.flat().map((token) => token.color)).size, name).toBeGreaterThan(1);
    }
  });

  it("colours Python from the theme's syntax table", async () => {
    const code = [
      "import os",
      "class Foo(Base):",
      "    def run(self, count: int = 3):",
      "        # note",
      "        if count:",
      '            return "hi"',
    ].join("\n");
    expectScope((await lineTokens("python", code, "class Foo"))("class"), "keyword.declaration");
    expectScope((await lineTokens("python", code, "class Foo"))("Foo"), "type.class");
    expectScope((await lineTokens("python", code, "def run"))("count"), "variable.parameter");
    expectScope((await lineTokens("python", code, "# note"))("# note"), "comment");
    expectScope((await lineTokens("python", code, "if count"))("if"), "keyword.control");
    expectScope((await lineTokens("python", code, "return"))('"hi"'), "string");
  });

  it("colours TypeScript from the theme's syntax table", async () => {
    const code = [
      "export class Foo extends Bar {",
      "  // note",
      "  run(count: number): string {",
      '    const x = "hi";',
      "    if (count) { return x; }",
      "  }",
      "}",
    ].join("\n");
    expectScope(
      (await lineTokens("typescript", code, "export class"))("class"),
      "keyword.declaration",
    );
    expectScope((await lineTokens("typescript", code, "export class"))("Foo"), "type.class");
    expectScope((await lineTokens("typescript", code, "run("))("count"), "variable.parameter");
    expectScope((await lineTokens("typescript", code, "// note"))("// note"), "comment");
    expectScope((await lineTokens("typescript", code, "const x"))("const"), "keyword.declaration");
    expectScope((await lineTokens("typescript", code, "const x"))('"hi"'), "string");
    expectScope((await lineTokens("typescript", code, "if ("))("if"), "keyword.control");
  });

  it("colours a JSON key apart from its string value", async () => {
    const line = await lineTokens("json", '{"key": "v"}', '"key"');
    expectScope(line('"key"'), "property.json_key");
    expectScope(line('"v"'), "string");
  });

  it("paints the same source differently under the stock dark theme", async () => {
    const highlighter = await getSyntaxHighlighterPromise("python");
    const colours = (name: string) =>
      highlighter
        .codeToTokens("class Foo:\n    pass", { lang: "python", theme: name })
        .tokens.flat()
        .map((token) => token.color);
    expect(colours(theme)).not.toEqual(colours(DIFF_THEME_NAMES.dark));
  });
});

describe("TSP", () => {
  const tokensOf = (path: string, code: string) =>
    grammarTokens(getFiletypeFromFileName(path), code);

  it("highlights a .tsp file, with its Python block in Python", async () => {
    const code =
      "record Decision(side: Side);\nfunction similar(c: Credit): float <?python\n    return 0.0\n?>";
    const tokens = await tokensOf("credits/label.tsp", code);
    expect(tokens.map((token) => token.content).join("")).toBe(code.replaceAll("\n", ""));
    expect(grammarToken(tokens, "record").scopes).toContain("storage.type.record.tsp");
    expect(grammarToken(tokens, "Decision").scopes).toContain("entity.name.type.record.tsp");
    expect(grammarToken(tokens, "similar").scopes).toContain("entity.name.function.tsp");
    expect(grammarToken(tokens, "return").scopes).toContain("keyword.control.flow.python");
    expect(new Set(tokens.map((token) => token.colors[0])).size).toBeGreaterThan(3);
  });

  it("highlights a .md.tspx template as Markdown with TSP in its tags", async () => {
    const tokens = await tokensOf(
      "billing/invoice-email.md.tspx",
      "# Invoice\n<? params loan: Loan ?>\nDear ${loan.borrower}, **thanks**",
    );
    expect(grammarToken(tokens, "#").scopes).toContain("punctuation.definition.heading.markdown");
    expect(grammarToken(tokens, "params").scopes).toContain("storage.type.params.tspx");
    expect(grammarToken(tokens, "Loan").scopes).toContain("entity.name.type.tsp");
    expect(grammarToken(tokens, "borrower").scopes).toContain("variable.other.property.tsp");
    expect(grammarToken(tokens, "thanks").scopes).toContain("markup.bold.markdown");
  });

  it("highlights a .html.tspx template as HTML with TSP in its tags", async () => {
    const tokens = await tokensOf(
      "web/board.html.tspx",
      '<? params top: list[Player] ?>\n<ol class="board">${top.length}</ol>',
    );
    expect(grammarToken(tokens, "ol").scopes).toContain("entity.name.tag.html");
    expect(grammarToken(tokens, "Player").scopes).toContain("entity.name.type.tsp");
    expect(grammarToken(tokens, "length").scopes).toContain("variable.other.property.tsp");
  });

  it.each([
    ["label.tsp", "tsp"],
    ["src/specs/label.tsp", "tsp"],
    ["page.html.tspx", "tspx-html"],
    ["page.htm.tspx", "tspx-html"],
    ["reminder.md.tspx", "tspx-markdown"],
    ["icon.svg.tspx", "tspx-xml"],
    ["notes.tspx", "tspx"],
    ["notes.txt.tspx", "tspx"],
    ["card.email.html.tspx", "tspx-html"],
    [".card.html.tspx", "tspx-html"],
    ["mail/v1.2/card.email.md.tspx", "tspx-markdown"],
  ])("%s highlights as %s", (path, language) => {
    expect(getFiletypeFromFileName(path)).toBe(language);
  });

  it("is what .tsp means, never TypeSpec", async () => {
    expect(getFiletypeFromFileName("main.tsp")).not.toBe("typespec");
    // TypeSpec syntax under TSP's grammar gets TSP scopes, and no TypeSpec ones.
    const tokens = await tokensOf("main.tsp", "model Pet { name: string; }");
    const scopes = tokens.flatMap((token) => token.scopes);
    expect(scopes).toContain("source.tsp");
    expect(scopes.filter((scope) => scope.endsWith(".typespec"))).toEqual([]);
  });

  it("highlights tsp and tspx fences, as a chat code block names them", async () => {
    const tsp = await grammarTokens("tsp", "record Decision(side: Side);");
    expect(grammarToken(tsp, "record").scopes).toContain("storage.type.record.tsp");
    const tspx = await grammarTokens("tspx", "Dear ${loan.borrower}");
    expect(grammarToken(tspx, "borrower").scopes).toContain("variable.other.property.tsp");
  });

  it("loads only the grammars a file's blocks use", async () => {
    const { data } = await resolveLanguage("tsp");
    expect(data.map((grammar) => grammar.scopeName)).toEqual(["source.tsp"]);
    expect(data[0]?.embeddedLangsLazy).toContain("python");
    expect(withEmbeddedLanguages(["tsp"], "record Decision(side: Side);")).toEqual(["tsp"]);
    expect(
      withEmbeddedLanguages(["tsp"], "let a = <?py 1 ?>;\nlet q = sql`select 1`;\n<??c++ x ??>"),
    ).toEqual(["tsp", "python", "sql", "cpp"]);
    expect(withEmbeddedLanguages(["tsp"], "let r = <?cobol x ?>; go`x`")).toEqual(["tsp"]);
  });

  it("gives a template's ${} to JavaScript inside a <?javascript block, and to TSP around it", async () => {
    const tokens = await tokensOf(
      "web/greeting.html.tspx",
      "<p>${person}</p>\n<?javascript\nconst s = `hello ${person}`;\n?>",
    );
    const [inHtml, inJavaScript] = tokens.filter((token) => token.content === "person");
    expect(inHtml?.scopes).toContain("meta.template.expression.tspx");
    expect(inJavaScript?.scopes).toContain("meta.template.expression.js");
    expect(inJavaScript?.scopes).not.toContain("meta.template.expression.tspx");
  });

  it("keeps a template's ${} inside the output language's own blocks", async () => {
    // A Markdown fence is a meta.embedded.block too, but the template still fills it in.
    const tokens = await tokensOf("notes/report.md.tspx", "```python\nx = ${count}\n```");
    expect(grammarToken(tokens, "count").scopes).toContain("meta.template.expression.tspx");
  });

  it("keeps an unknown <?lang block as one plain run inside the TSP", async () => {
    const tokens = await tokensOf("x.tsp", 'let a = <?cobol\nDISPLAY "hi".\n?>;');
    expect(grammarToken(tokens, "cobol").scopes).toContain("entity.name.tag.language.tsp");
    expect(grammarToken(tokens, 'DISPLAY "hi".').scopes).toContain("source.tsp");
    expect(grammarToken(tokens, ";").scopes).toContain("punctuation.terminator.statement.tsp");
  });
});
