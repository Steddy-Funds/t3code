import { registerCustomLanguage, resolveLanguage, type SupportedLanguages } from "@pierre/diffs";

// The grammars are vendored from TSP's own repository: tspGrammars/README.md names the commit.
// Registering `tsp` claims the `.tsp` extension, which @pierre/diffs otherwise maps to TypeSpec.

type BundledLanguage = Exclude<SupportedLanguages, "text" | "ansi">;
type LanguageLoader = Parameters<typeof registerCustomLanguage>[1];
type LanguageRegistration = Awaited<ReturnType<LanguageLoader>>["default"][number];

// The languages a `<?lang ?>` block can embed. One that fails to load stays plain text in its block.
const TSP_EMBEDDED_LANGUAGES: ReadonlyArray<BundledLanguage> = [
  "c",
  "cpp",
  "csharp",
  "css",
  "glsl",
  "go",
  "graphql",
  "haskell",
  "hlsl",
  "html",
  "java",
  "javascript",
  "json",
  "kotlin",
  "markdown",
  "php",
  "python",
  "ruby",
  "rust",
  "shellscript",
  "sql",
  "swift",
  "tsx",
  "typescript",
  "wgsl",
  "yaml",
  "zig",
];

/** A template's inner extension names its output's language: `page.html.tspx` is HTML. */
const TEMPLATE_OUTPUT_EXTENSIONS: ReadonlyArray<readonly [BundledLanguage, ReadonlyArray<string>]> =
  [
    ["html", ["html", "htm"]],
    ["markdown", ["md", "markdown"]],
    ["xml", ["xml", "svg"]],
    ["json", ["json"]],
    ["yaml", ["yaml", "yml"]],
    ["css", ["css"]],
    ["sql", ["sql"]],
    ["python", ["py"]],
    ["typescript", ["ts"]],
    ["javascript", ["js"]],
    ["shellscript", ["sh"]],
  ];

async function bundledGrammars(
  languages: ReadonlyArray<BundledLanguage>,
): Promise<LanguageRegistration[]> {
  const results = await Promise.allSettled(languages.map((language) => resolveLanguage(language)));
  return results.flatMap((result) => (result.status === "fulfilled" ? result.value.data : []));
}

async function tspGrammars(): Promise<LanguageRegistration[]> {
  const [embedded, { default: tsp }] = await Promise.all([
    bundledGrammars(TSP_EMBEDDED_LANGUAGES),
    import("./tspGrammars/tsp.tmLanguage.json"),
  ]);
  return [...embedded, { ...tsp, name: "tsp" }];
}

async function tspxGrammars(): Promise<LanguageRegistration[]> {
  const [tsp, { default: tspx }] = await Promise.all([
    tspGrammars(),
    import("./tspGrammars/tsp-template.tmLanguage.json"),
  ]);
  return [...tsp, { ...tspx, name: "tspx" }];
}

/**
 * Includes the output language and injects the template tags into it, as ERB and Blade do.
 * An output grammar that fails to load leaves the plain template grammar.
 */
async function layeredTemplateGrammars(
  name: string,
  output: BundledLanguage,
): Promise<LanguageRegistration[]> {
  const [outer, tspx] = await Promise.all([bundledGrammars([output]), tspxGrammars()]);
  const outerScope = outer.find((grammar) => grammar.name === output)?.scopeName;
  if (!outerScope) {
    return [
      ...tspx,
      {
        name,
        scopeName: `text.tspx.${output}`,
        patterns: [{ include: "text.tspx" }],
        repository: {},
      },
    ];
  }
  const scopeName = `${outerScope}.tspx`;
  return [
    ...outer,
    ...tspx,
    {
      name,
      scopeName,
      patterns: [{ include: outerScope }],
      repository: {},
      injections: {
        [`L:${scopeName} - (meta.embedded.block.tsp | meta.template.expression.tspx)`]: {
          patterns: [{ include: "text.tspx#tags" }],
        },
      },
    },
  ];
}

function templateLanguageId(output: BundledLanguage): string {
  return `tspx-${output}`;
}

registerCustomLanguage("tsp", async () => ({ default: await tspGrammars() }), ["tsp"]);
registerCustomLanguage("tspx", async () => ({ default: await tspxGrammars() }), ["tspx"]);
for (const [output, extensions] of TEMPLATE_OUTPUT_EXTENSIONS) {
  const name = templateLanguageId(output);
  registerCustomLanguage(
    name,
    async () => ({ default: await layeredTemplateGrammars(name, output) }),
    extensions.map((extension) => `${extension}.tspx`),
  );
}
