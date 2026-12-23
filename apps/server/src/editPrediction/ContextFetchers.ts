import type {
  CodeDocument,
  CodePosition,
  CodeSymbol,
  EditPredictionHistoryEntry,
  EditPredictionPrepareInput,
  EditPredictionResolveScopeInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { CodeIntel, CodeIntelClient } from "../codeIntel/CodeIntel.ts";
import type { CodeIntelError } from "@t3tools/contracts";
import type { RecentChat } from "./RecentChat.ts";

/** What makes a cached block stale. Rows name these; the service checks them. */
export type Change =
  | "never"
  | "firstLine"
  | "scopeFile"
  | "folderFile"
  | "fileSwitch"
  | "threadMessage"
  | "always";

export interface FetchEnv {
  readonly codeIntel: CodeIntel["Service"];
  readonly client: CodeIntelClient;
  readonly chat: RecentChat["Service"];
  readonly document: CodeDocument;
  readonly languageId: string;
  readonly opened: EditPredictionPrepareInput | undefined;
  readonly caret: CodePosition | undefined;
  readonly history: ReadonlyArray<EditPredictionHistoryEntry>;
  readonly scope?: Pick<EditPredictionResolveScopeInput, "comment" | "candidates">;
  /** One `tsp/fileContext` answer for every row that reads it. */
  readonly fileContext: Effect.Effect<TspFileContext | undefined>;
}

/** One kind of context a prompt carries. A new kind is a row. */
export interface ContextFetcher {
  readonly id: string;
  /** The block's heading in the prompt. */
  readonly title: string;
  readonly when: "onOpen" | "perRequest" | "perScope";
  readonly staleOn: ReadonlyArray<Change>;
  readonly maxTokens: number;
  /** Prompt order: what changes least comes first, so the cached prefix is as long as it can be. */
  readonly slot: number;
  /** Languages it serves; absent, every language. */
  readonly languages?: ReadonlyArray<string>;
  readonly documents?: "file" | "scratch";
  /** Reads the real buffer at the caret, so it cannot describe an assumed edit. */
  readonly atCaret?: true;
  readonly deadline: Duration.Duration;
  /** The block's text; empty leaves it out. A failure counts as empty. */
  readonly fetch: (env: FetchEnv) => Effect.Effect<string, CodeIntelError>;
}

const ON_OPEN_DEADLINE = Duration.seconds(2);
// tsp/cursorContext answers in 10 to 28 ms warm; one that misses this is left out, never waited for.
const CURSOR_DEADLINE = Duration.millis(40);
const SECTION_DEADLINE = Duration.millis(50);
const SCOPE_DEADLINE = Duration.millis(300);

/** A rough count: four characters a token, which is what a cap needs. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export const capToTokens = (text: string, maxTokens: number) => {
  const limit = maxTokens * 4;
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf("\n", limit);
  return text.slice(0, cut > limit / 2 ? cut : limit);
};

/** Paths whose text never goes to a model, whatever asks for it. */
const SECRET_SHAPED = [
  /(^|[\\/])\.env/i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /(^|[\\/])secrets?([\\/]|$)/i,
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])id_(rsa|ed25519|ecdsa)/i,
];
export const isSecretShaped = (path: string) => SECRET_SHAPED.some((pattern) => pattern.test(path));

/** `?`, `*` within a folder, and `**` across folders: the forms `tabCompletion.include` takes. */
export function globMatches(pattern: string, path: string): boolean {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    if (char === "*" && pattern[index + 1] === "*") {
      const slash = pattern[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`).test(path);
}

export interface TspFileContext {
  readonly namespace?: string;
  readonly placement?: TspSection["placement"];
  readonly scopeFiles?: ReadonlyArray<{
    readonly uri?: string;
    readonly aliases?: ReadonlyArray<string> | null;
    readonly imports?: ReadonlyArray<string> | null;
    readonly settings?: Readonly<Record<string, string>> | null;
  }> | null;
  readonly settingsInForce?: Readonly<Record<string, string>> | null;
  readonly siblings?: ReadonlyArray<{
    readonly name?: string;
    readonly kind?: string;
    readonly signature?: string;
  }> | null;
  /** TSP's L12: each placement comment governs the lines below it until the next one. */
  readonly sections?: ReadonlyArray<TspSection> | null;
}

interface TspSection {
  readonly range?: {
    readonly start?: Partial<CodePosition>;
    readonly end?: Partial<CodePosition>;
  };
  readonly placement?: {
    readonly source?: string;
    readonly path?: string;
    readonly namespace?: string;
  };
}

const placementText = (placement: TspSection["placement"]) =>
  placement === undefined
    ? ""
    : [placement.source, placement.path, placement.namespace]
        .filter((part) => part !== undefined && part !== "")
        .join(" ");

export interface TspCursorContext {
  readonly namespace?: string;
  readonly enclosing?: ReadonlyArray<{
    readonly kind?: string;
    readonly name?: string;
    readonly signature?: string;
  }> | null;
  readonly inScope?: ReadonlyArray<{
    readonly name?: string;
    readonly kind?: string;
    readonly type?: string;
  }> | null;
  readonly expected?: {
    readonly type?: string;
    readonly enumMembers?: ReadonlyArray<string>;
  } | null;
  readonly position?: string;
  /** TSP's L12: the section the caret is in, which outranks every other guess at its placement. */
  readonly section?: TspSection | null;
}

const asObject = <T>(value: unknown): T | undefined =>
  typeof value === "object" && value !== null ? (value as T) : undefined;

const shortPath = (uri: string | undefined) =>
  (uri ?? "")
    .replace(/^file:\/\//, "")
    .split("/")
    .slice(-3)
    .join("/");

const settingsLine = (settings: Readonly<Record<string, string>> | null | undefined) =>
  Object.entries(settings ?? {})
    .map(([key, value]) => `${key} = ${value}`)
    .join("; ");

/** Until TSP's `tsp/digest` lands (TSP PR #45), the rules a model most often gets wrong. */
export const TSP_RULES_PLACEHOLDER = `TSP (Type-Safe Prototyping) is not TypeScript and not TypeSpec:
- comments are /* */ only; /** */ is a doc comment. // is floor division
- a statement ends with ;. A block's last line without one is its value: a function ends \`total + fee\`, not \`return total + fee;\`
- let can change, const can't. if and switch are expressions; there is no ternary
- loops: for x in xs { } and while (c) { }
- record R(a: T, b: U); or record R { a: T; } is an immutable value; \`r with { a = 1 }\` copies it
- enum members are values (Card(last4: str)); where an enum is expected, .Member is enough
- errors: a function returning E!T fails with \`return error.Name\` or Err("…"); \`try f()\` passes a failure up; \`x orelse y\` unwraps an optional ?T; \`catch |e| switch e { … }\`
- switch arms are \`Pattern => value,\`; \`Method.Card(let last4, let token) =>\` binds fields
- pipes: xs |> map(x => x.price) |> sum
- flow name(x: T): R { a = x |> step; … } wires steps; ??? is a typed hole; \`??? "what it does"\` leaves the body for later
- @user and @agent tag who decided a line; keep them as they are
- indent with four spaces`;

const outline = (symbols: ReadonlyArray<CodeSymbol>, depth = 0): Array<string> =>
  symbols.flatMap((symbol) => [
    `${"  ".repeat(depth)}${symbol.kind} ${symbol.name}${symbol.detail ? ` ${symbol.detail}` : ""}`,
    ...(depth < 1 ? outline(symbol.children, depth + 1) : []),
  ]);

const rules: ContextFetcher = {
  id: "rules",
  title: "Language rules",
  when: "onOpen",
  staleOn: ["never"],
  maxTokens: 1_500,
  slot: 0,
  languages: ["tsp"],
  deadline: ON_OPEN_DEADLINE,
  fetch: (env) =>
    env.codeIntel
      .languageRequest(
        {
          document: env.document,
          languageId: "tsp",
          method: "tsp/digest",
          params: {},
          deadline: ON_OPEN_DEADLINE,
        },
        env.client,
      )
      .pipe(
        Effect.map((answer) => {
          const text = asObject<{ readonly text?: string }>(answer)?.text;
          return text && text.trim() !== "" ? text : TSP_RULES_PLACEHOLDER;
        }),
        Effect.orElseSucceed(() => TSP_RULES_PLACEHOLDER),
      ),
};

function formatScopeChain(context: TspFileContext | undefined) {
  if (context === undefined) return "";
  const files = (context.scopeFiles ?? []).map((file) =>
    [
      `${shortPath(file.uri)}:`,
      file.aliases?.length ? ` aliases ${file.aliases.join(", ")};` : "",
      file.imports?.length ? ` imports ${file.imports.join(", ")};` : "",
      Object.keys(file.settings ?? {}).length ? ` settings ${settingsLine(file.settings)}` : "",
    ].join(""),
  );
  const inForce = settingsLine(context.settingsInForce);
  return [...files, ...(inForce ? [`settings in force: ${inForce}`] : [])].join("\n");
}

function formatNamespace(context: TspFileContext | undefined) {
  if (context === undefined) return "";
  const siblings = (context.siblings ?? []).map((sibling) =>
    `${sibling.kind ?? ""} ${sibling.signature || sibling.name || ""}`.trim(),
  );
  return [`namespace ${context.namespace || "(none)"}`, ...siblings].join("\n");
}

const scopeChain: ContextFetcher = {
  id: "scopeChain",
  title: "Scope files in force",
  when: "onOpen",
  staleOn: ["scopeFile"],
  maxTokens: 1_500,
  slot: 1,
  languages: ["tsp"],
  documents: "file",
  deadline: ON_OPEN_DEADLINE,
  fetch: (env) => Effect.map(env.fileContext, formatScopeChain),
};

const namespace: ContextFetcher = {
  id: "namespace",
  title: "This namespace",
  when: "onOpen",
  staleOn: ["folderFile"],
  maxTokens: 1_000,
  slot: 2,
  languages: ["tsp"],
  documents: "file",
  deadline: ON_OPEN_DEADLINE,
  fetch: (env) => Effect.map(env.fileContext, formatNamespace),
};

function sectionLine(section: TspSection, lastSection: boolean) {
  const start = (section.range?.start?.line ?? 0) + 1;
  const end = section.range?.end;
  const exclusive = !lastSection && end?.character === 0;
  const last =
    end?.line === undefined ? undefined : Math.max(start, end.line + (exclusive ? 0 : 1));
  return `lines ${start}${last === undefined ? "+" : `-${last}`}: ${placementText(section.placement)}`;
}

const placement: ContextFetcher = {
  id: "placement",
  title: "Where this file sits",
  when: "onOpen",
  // A section marker can sit on any top-level line: refetched by age, and on a new line 1.
  staleOn: ["firstLine", "folderFile"],
  maxTokens: 150,
  slot: 3,
  deadline: ON_OPEN_DEADLINE,
  fetch: (env) =>
    Effect.map(env.fileContext, (context) => {
      const sections = (context?.sections ?? []).map((entry, index, all) =>
        sectionLine(entry, index === all.length - 1),
      );
      // Until TSP returns sections (its L12), line 1's comment stands for the whole file.
      const firstLine = env.opened?.firstLine.trim() ?? "";
      const fallback =
        sections.length === 0 && firstLine.startsWith("/*") ? [`line 1: ${firstLine}`] : [];
      const placed = placementText(context?.placement);
      return [
        `file: ${env.document.path}`,
        ...fallback,
        ...(placed === "" ? [] : [`placed by ${placed}`]),
        ...sections,
      ].join("\n");
    }),
};

function fileOutlines(env: FetchEnv, paths: ReadonlyArray<string>, tokens: number) {
  return Effect.forEach(
    paths.filter((path) => !isSecretShaped(path)),
    (path) =>
      env.codeIntel.documentSymbols({ document: { cwd: env.document.cwd, path } }, env.client).pipe(
        Effect.map(({ symbols }) =>
          capToTokens(`${env.scope ? "### " : ""}${path}\n${outline(symbols).join("\n")}`, tokens),
        ),
        Effect.orElseSucceed(() => ""),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((outlines) => outlines.filter((text) => text !== "").join("\n\n")));
}

const recentFiles: ContextFetcher = {
  id: "recentFiles",
  title: "Files open lately (outlines)",
  when: "onOpen",
  staleOn: ["fileSwitch"],
  maxTokens: 3 * 400,
  slot: 4,
  deadline: ON_OPEN_DEADLINE,
  fetch: (env) =>
    fileOutlines(
      env,
      (env.opened?.recentFiles ?? []).filter((path) => path !== env.document.path),
      400,
    ),
};

const candidateOutlines: ContextFetcher = {
  id: "candidateOutlines",
  title: "Candidate outlines",
  when: "perScope",
  staleOn: ["always"],
  languages: ["tsp"],
  maxTokens: 1_600,
  slot: 1,
  deadline: SCOPE_DEADLINE,
  fetch: (env) =>
    fileOutlines(env, [...new Set(env.scope?.candidates.map(({ path }) => path))], 200),
};

const CHAT_MESSAGES = 4;

function chatMessages(env: FetchEnv) {
  const threadId = env.opened?.threadId;
  if (threadId === undefined) return Effect.succeed("");
  return Effect.map(env.chat.recent(threadId, CHAT_MESSAGES), (messages) =>
    messages
      .map(({ role, text }) => `${role}: ${capToTokens(text.trim(), 600 / CHAT_MESSAGES)}`)
      .join("\n"),
  );
}

const recentChat: ContextFetcher = {
  id: "recentChat",
  title: "The conversation beside this file (latest last)",
  when: "onOpen",
  staleOn: ["threadMessage"],
  maxTokens: 600,
  slot: 5,
  deadline: ON_OPEN_DEADLINE,
  fetch: chatMessages,
};

const scopeChat: ContextFetcher = {
  ...recentChat,
  id: "scopeChat",
  title: "Recent messages (latest last)",
  when: "perScope",
  staleOn: ["always"],
  slot: 0,
  deadline: SCOPE_DEADLINE,
};

export function formatSection(context: TspFileContext | undefined, caret: CodePosition): string {
  if (context === undefined) return "";
  // Sections share a boundary. Its exact position belongs to the later one, including at EOF.
  const current = context.sections?.findLast(({ range }) => {
    const line = range?.start?.line ?? 0;
    return (
      line < caret.line ||
      (line === caret.line && (range?.start?.character ?? 0) <= caret.character)
    );
  });
  const place =
    current === undefined
      ? placementText(context.placement)
      : sectionLine(current, current === context.sections?.at(-1));
  return [place, formatNamespace(context), formatScopeChain(context)].filter(Boolean).join("\n");
}

const section: ContextFetcher = {
  id: "section",
  title: "The section at the caret",
  when: "perRequest",
  staleOn: ["always"],
  maxTokens: 1_200,
  slot: 6,
  languages: ["tsp"],
  documents: "scratch",
  atCaret: true,
  deadline: SECTION_DEADLINE,
  fetch: (env) => {
    const caret = env.caret;
    if (caret === undefined) return Effect.succeed("");
    return env.codeIntel
      .languageRequest(
        {
          document: env.document,
          languageId: "tsp",
          method: "tsp/fileContext",
          params: { position: caret },
          deadline: SECTION_DEADLINE,
        },
        env.client,
      )
      .pipe(Effect.map((answer) => formatSection(asObject<TspFileContext>(answer), caret)));
  },
};

const history: ContextFetcher = {
  id: "history",
  title: "Recent edits (oldest first)",
  when: "perRequest",
  staleOn: ["always"],
  maxTokens: 1_200,
  slot: 7,
  deadline: CURSOR_DEADLINE,
  fetch: (env) => {
    // The newest edits matter most: keep them, dropping the oldest past the cap.
    const kept: Array<string> = [];
    let tokens = 0;
    for (const entry of [...env.history].reverse()) {
      const text = `${entry.source === "prediction" ? "(accepted suggestion)\n" : ""}${entry.diff}`;
      tokens += estimateTokens(text);
      if (tokens > 1_200) break;
      kept.unshift(text);
    }
    return Effect.succeed(kept.join("\n"));
  },
};

const cursor: ContextFetcher = {
  id: "cursor",
  title: "At the caret",
  when: "perRequest",
  staleOn: ["always"],
  maxTokens: 400,
  slot: 8,
  languages: ["tsp"],
  atCaret: true,
  deadline: CURSOR_DEADLINE,
  fetch: (env) => {
    const caret = env.caret;
    if (caret === undefined) return Effect.succeed("");
    return env.codeIntel
      .languageRequest(
        {
          document: env.document,
          languageId: "tsp",
          method: "tsp/cursorContext",
          params: { position: caret, maxNames: 40 },
          deadline: CURSOR_DEADLINE,
        },
        env.client,
      )
      .pipe(Effect.map((answer) => formatCursor(asObject<TspCursorContext>(answer))));
  },
};

export function formatCursor(context: TspCursorContext | undefined): string {
  if (context === undefined) return "";
  const lines: Array<string> = [];
  if (context.position) lines.push(`the caret is in: ${context.position}`);
  const section = placementText(context.section?.placement);
  if (section !== "") lines.push(`this section is placed by ${section}`);
  for (const scope of context.enclosing ?? []) {
    lines.push(`inside ${scope.kind ?? ""} ${scope.signature || scope.name || ""}`.trim());
  }
  if (context.expected?.type) {
    const members = context.expected.enumMembers?.length
      ? ` (one of ${context.expected.enumMembers.join(", ")})`
      : "";
    lines.push(`expected here: ${context.expected.type}${members}`);
  }
  const names = (context.inScope ?? [])
    .map((name) => `${name.name ?? ""}${name.type ? `: ${name.type}` : ""}`)
    .filter((name) => name !== "");
  if (names.length > 0) lines.push(`in scope: ${names.join(", ")}`);
  return lines.join("\n");
}

/** Every kind of context, in prompt order. */
export const CONTEXT_FETCHERS: ReadonlyArray<ContextFetcher> = [
  rules,
  scopeChain,
  namespace,
  placement,
  recentFiles,
  recentChat,
  section,
  history,
  cursor,
  scopeChat,
  candidateOutlines,
];

export const fetchersFor = (when: ContextFetcher["when"], languageId: string, scratch: boolean) =>
  CONTEXT_FETCHERS.filter(
    (row) =>
      row.when === when &&
      (row.documents === undefined || row.documents === (scratch ? "scratch" : "file")) &&
      (row.languages === undefined || row.languages.includes(languageId)),
  );

/** `tsp/fileContext`, asked once for every row that reads it. */
export const askFileContext = (
  codeIntel: CodeIntel["Service"],
  client: CodeIntelClient,
  document: CodeDocument,
  languageId: string,
) =>
  languageId !== "tsp"
    ? Effect.undefined
    : codeIntel
        .languageRequest(
          {
            document,
            languageId: "tsp",
            method: "tsp/fileContext",
            params: {},
            deadline: ON_OPEN_DEADLINE,
          },
          client,
        )
        .pipe(
          Effect.map((answer) => asObject<TspFileContext>(answer)),
          Effect.orElseSucceed(() => undefined),
        );
