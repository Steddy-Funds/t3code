import {
  registerCustomLanguage,
  registerEmbeddedLanguageDetector,
  resolveLanguage,
  type SupportedLanguages,
} from "@pierre/diffs";

// The grammars are vendored from TSP's own repository: tspGrammars/README.md names the commit.
// Registering `tsp` claims the `.tsp` extension, which @pierre/diffs otherwise maps to TypeSpec.

type BundledLanguage = Exclude<SupportedLanguages, "text" | "ansi">;
type LanguageLoader = Parameters<typeof registerCustomLanguage>[1];
type LanguageRegistration = Awaited<ReturnType<LanguageLoader>>["default"][number];

/**
 * The languages a `<?tag ?>` block, or a `tag\`…\`` template, can embed, with the tags that name
 * each, as the TSP grammar matches them. They load only when a file or code block uses them.
 */
const TSP_EMBEDDED_LANGUAGES: ReadonlyArray<readonly [BundledLanguage, ReadonlyArray<string>]> = [
  ["c", ["c"]],
  ["cpp", ["cpp", "c++"]],
  ["csharp", ["csharp", "cs"]],
  ["css", ["css"]],
  ["glsl", ["glsl"]],
  ["go", ["go"]],
  ["graphql", ["graphql", "gql"]],
  ["haskell", ["haskell", "hs"]],
  ["hlsl", ["hlsl"]],
  ["html", ["html"]],
  ["java", ["java"]],
  ["javascript", ["javascript", "js"]],
  ["json", ["json"]],
  ["kotlin", ["kotlin", "kt"]],
  ["markdown", ["markdown", "md"]],
  ["php", ["php"]],
  ["python", ["python", "py"]],
  ["ruby", ["ruby", "rb"]],
  ["rust", ["rust", "rs"]],
  ["shellscript", ["bash", "sh", "shell"]],
  ["sql", ["sql"]],
  ["swift", ["swift"]],
  ["tsx", ["tsx"]],
  ["typescript", ["typescript", "ts"]],
  ["wgsl", ["wgsl"]],
  ["yaml", ["yaml", "yml"]],
  ["zig", ["zig"]],
];

const LANGUAGE_BY_TAG = new Map(
  TSP_EMBEDDED_LANGUAGES.flatMap(([language, tags]) => tags.map((tag) => [tag, language] as const)),
);
const EMBEDDED_LANGUAGE_NAMES = TSP_EMBEDDED_LANGUAGES.map(([language]) => language);
/** The tagged templates the grammar highlights: `sql\`…\``, `css\`…\``, `html\`…\``, `graphql\`…\``, `md\`…\``. */
const TEMPLATE_TAGS = new Set(["sql", "css", "html", "graphql", "gql", "md"]);
const EMBED_MARKER = /<\?+([a-z][\w+-]*)|(?<![\w$.])([a-z]+)\s*`/g;

function tspEmbeddedLanguages(text: string): string[] {
  const found = new Set<string>();
  for (const [, blockTag, templateTag] of text.matchAll(EMBED_MARKER)) {
    const tag = blockTag ?? (templateTag && TEMPLATE_TAGS.has(templateTag) ? templateTag : "");
    const language = LANGUAGE_BY_TAG.get(tag);
    if (language) found.add(language);
  }
  return [...found];
}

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

/** Every TSP-family grammar lists the embeds, so each re-resolves when one of them loads. */
function withLazyEmbeds(grammar: LanguageRegistration): LanguageRegistration {
  return { ...grammar, embeddedLangsLazy: EMBEDDED_LANGUAGE_NAMES };
}

interface TspGrammars {
  readonly tsp: LanguageRegistration;
  readonly tspx: LanguageRegistration;
  /** The scopes of TSP's own embedded blocks: inside them, the block's language owns `${}` and `<? ?>`. */
  readonly blockScopes: ReadonlyArray<string>;
}

let tspGrammarsPromise: Promise<TspGrammars> | undefined;

/** The grammars load with the first TSP file or block, never at startup. */
function tspGrammars(): Promise<TspGrammars> {
  tspGrammarsPromise ??= Promise.all([
    import("./tspGrammars/tsp.tmLanguage.json"),
    import("./tspGrammars/tsp-template.tmLanguage.json"),
  ]).then(([{ default: tsp }, { default: tspx }]) => ({
    tsp: withLazyEmbeds({ ...tsp, name: "tsp" } as LanguageRegistration),
    tspx: withLazyEmbeds({ ...tspx, name: "tspx" } as LanguageRegistration),
    blockScopes: [
      ...new Set(
        JSON.stringify([tsp, tspx])
          .match(/"meta\.embedded\.block\.[\w.-]+"/g)
          ?.map((scope) => scope.slice(1, -1)),
      ),
    ],
  }));
  return tspGrammarsPromise;
}

async function bundledGrammars(language: BundledLanguage): Promise<LanguageRegistration[]> {
  return resolveLanguage(language).then(
    (resolved) => resolved.data,
    () => [],
  );
}

/**
 * Includes the output language and injects the template tags into it, as ERB and Blade do.
 * The tags stay out of TSP's own blocks, which hand `${}` to their language; the output
 * language's blocks (an HTML `<script>`) still take them. An output grammar that fails to load
 * leaves the plain template grammar.
 */
async function layeredTemplateGrammars(
  name: string,
  output: BundledLanguage,
): Promise<LanguageRegistration[]> {
  const [outer, { tsp, tspx, blockScopes }] = await Promise.all([
    bundledGrammars(output),
    tspGrammars(),
  ]);
  const outerScope = outer.find((grammar) => grammar.name === output)?.scopeName;
  const scopeName = outerScope ? `${outerScope}.tspx` : `text.tspx.${output}`;
  const excluded = [...blockScopes, "meta.template.expression.tspx"].join(" | ");
  return [
    ...outer,
    tsp,
    tspx,
    withLazyEmbeds({
      name,
      scopeName,
      patterns: [{ include: outerScope ?? "text.tspx" }],
      repository: {},
      ...(outerScope && {
        injections: {
          [`L:${scopeName} - (${excluded})`]: { patterns: [{ include: "text.tspx#tags" }] },
        },
      }),
    }),
  ];
}

function templateLanguageId(output: BundledLanguage): string {
  return `tspx-${output}`;
}

function registerTspLanguage(
  name: string,
  loader: () => Promise<LanguageRegistration[]>,
  extensions: ReadonlyArray<string>,
) {
  registerCustomLanguage(name, async () => ({ default: await loader() }), [...extensions]);
  registerEmbeddedLanguageDetector(name, tspEmbeddedLanguages);
}

registerTspLanguage("tsp", async () => [(await tspGrammars()).tsp], ["tsp"]);
registerTspLanguage(
  "tspx",
  async () => {
    const { tsp, tspx } = await tspGrammars();
    return [tsp, tspx];
  },
  ["tspx"],
);
for (const [output, extensions] of TEMPLATE_OUTPUT_EXTENSIONS) {
  const name = templateLanguageId(output);
  registerTspLanguage(
    name,
    () => layeredTemplateGrammars(name, output),
    extensions.map((extension) => `${extension}.tspx`),
  );
}
