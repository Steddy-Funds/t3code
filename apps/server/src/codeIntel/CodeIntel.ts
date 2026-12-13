import {
  CODE_INTEL_LINE_TEXT_MAX_LENGTH,
  CodeIntelError,
  type CodeDocument,
  type CodeIntelDefinitionInput,
  type CodeIntelDefinitionResult,
  type CodeIntelDocumentHighlightsResult,
  type CodeIntelDocumentInput,
  type CodeIntelDocumentSymbolsResult,
  type CodeIntelHoverResult,
  type CodeIntelInstallServerInput,
  type CodeIntelInstallServerResult,
  type CodeIntelPositionInput,
  type CodeIntelReferencesInput,
  type CodeIntelReferencesResult,
  type CodeIntelRestartInput,
  type CodeIntelSemanticTokensInput,
  type CodeIntelSemanticTokensResult,
  type CodeIntelStatusInput,
  type CodeIntelStatusResult,
  type CodeIntelWorkspaceSymbolsInput,
  type CodeIntelWorkspaceSymbolsResult,
  type CodeIntelSyncBufferInput,
  type CodeIntelSyncBufferResult,
  type CodeIntelCompletionInput,
  type CodeIntelCompletionResult,
  type CodeIntelCompletionItemInput,
  type CodeIntelCompletionItemResult,
  type CodeIntelSignatureHelpInput,
  type CodeIntelSignatureHelpResult,
  type CodeIntelDiagnosticsResult,
  type CodeIntelOnTypeFormattingInput,
  type CodeIntelFormatInput,
  type CodeIntelTextEditsResult,
  type CodeIntelScopesInput,
  type CodeIntelScopesResult,
  type CodeIntelScopePeekInput,
  type CodeIntelScopePeekResult,
  type CodeScopeAnchor,
  type CodeScopeName,
  type CodeScopePlacement,
  type CodeScopeSection,
  type CodeScopeSource,
  type CodeSymbolKind,
  CODE_INTEL_SCOPE_NAMES_MAX,
  CODE_INTEL_SCOPE_PEEK_LINES,
  type CodeServerFeatures,
  type CodeLibraryRoot,
  type CodeLocation,
  type CodeServerStatus,
  type CodeWorkspaceSymbol,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import {
  LANGUAGE_ROWS,
  languageForPath,
  languageRow,
  type LanguageRow,
} from "./LanguageRegistry.ts";
import * as BufferStore from "./BufferStore.ts";
import * as LanguageServerBinaries from "./LanguageServerBinaries.ts";
import * as LanguageServerPool from "./LanguageServerPool.ts";
import { pathToUri, uriToPath } from "./LanguageServerProcess.ts";
import type { LspError } from "./LspConnection.ts";
import * as LspResults from "./lspResults.ts";
import * as PythonEnvironment from "./PythonEnvironment.ts";
import * as TypeScriptProject from "./TypeScriptProject.ts";
import { IGNORED_DIRECTORIES } from "./WorkspaceWatcher.ts";

/** A hung child cannot hold a request: definition, hover and highlights get this long. */
const POSITION_DEADLINE = Duration.seconds(10);
/** References, symbols and semantic tokens walk more of the project. */
const SEARCH_DEADLINE = Duration.seconds(30);
// The known-workspace check reads the database; a hover every few hundred ms need not.
const KNOWN_ROOT_TTL_MS = 30_000;
const KNOWN_ROOT_CAP = 64;
const LOADING_RETRY_INTERVAL = Duration.millis(250);
/** A request may arrive before the sync of the text it names: it waits this long for it. */
const BUFFER_WAIT = Duration.millis(250);
/** How long pushed diagnostics for the synced text are waited for. */
const PUSHED_DIAGNOSTICS_WAIT = Duration.seconds(5);
/** A server that pushes without a version is taken at its last push once it is quiet this long. */
const UNVERSIONED_PUSH_QUIET = Duration.millis(100);
// Never asked of a server: these keys belong to the editor's own typing rules.
const LOCAL_TYPING_CHARACTERS: ReadonlySet<string> = new Set([">", "\n", "\r", "\r\n"]);
const LOCATION_CONCURRENCY = 8;
const MAX_PROBED_SUBDIRECTORIES = 64;
// The document changed under the request, or the server gave up on it: asking again is right.
const RETRYABLE_LSP_CODES: ReadonlySet<number> = new Set([-32801, -32802]);
const PLANNED_STOPS: ReadonlySet<LanguageServerPool.StopReason> = new Set([
  "idle",
  "evicted",
  "restart",
  "dependencies",
]);

/**
 * One RPC connection's view: its unsaved buffers and completion lists. A request naming a
 * `buffer` revision is answered from this client's buffer alone; without a client it gets
 * `stale_document`, as from a client that never synced one.
 */
export type CodeIntelClient = BufferStore.CodeIntelClient;

export class CodeIntel extends Context.Service<
  CodeIntel,
  {
    /** A connection's buffers, held as long as the connection holds the client. */
    readonly connect: Effect.Effect<CodeIntelClient>;
    /** Never starts a language server. */
    readonly status: (
      input: CodeIntelStatusInput,
    ) => Effect.Effect<CodeIntelStatusResult, CodeIntelError>;
    readonly definition: (
      input: CodeIntelDefinitionInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelDefinitionResult, CodeIntelError>;
    readonly references: (
      input: CodeIntelReferencesInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelReferencesResult, CodeIntelError>;
    readonly documentHighlights: (
      input: CodeIntelPositionInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelDocumentHighlightsResult, CodeIntelError>;
    readonly hover: (
      input: CodeIntelPositionInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelHoverResult, CodeIntelError>;
    readonly documentSymbols: (
      input: CodeIntelDocumentInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelDocumentSymbolsResult, CodeIntelError>;
    readonly workspaceSymbols: (
      input: CodeIntelWorkspaceSymbolsInput,
    ) => Effect.Effect<CodeIntelWorkspaceSymbolsResult, CodeIntelError>;
    readonly semanticTokens: (
      input: CodeIntelSemanticTokensInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelSemanticTokensResult, CodeIntelError>;
    /**
     * Keeps the client's unsaved text of a file it may read. Answers `stale_buffer` when the
     * change's base or the result's revision is not the server's: the client resends it whole.
     */
    readonly syncBuffer: (
      input: CodeIntelSyncBufferInput,
      client: CodeIntelClient,
    ) => Effect.Effect<CodeIntelSyncBufferResult, CodeIntelError>;
    /** At most `CODE_INTEL_COMPLETION_MAX_ITEMS`, without documentation. */
    readonly completion: (
      input: CodeIntelCompletionInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelCompletionResult, CodeIntelError>;
    /** One item's documentation, from a list this client was given. */
    readonly completionItem: (
      input: CodeIntelCompletionItemInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelCompletionItemResult, CodeIntelError>;
    readonly signatureHelp: (
      input: CodeIntelSignatureHelpInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelSignatureHelpResult, CodeIntelError>;
    /** Asked for, or awaited from what the server pushes for that exact text. */
    readonly diagnostics: (
      input: CodeIntelDocumentInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelDiagnosticsResult, CodeIntelError>;
    readonly onTypeFormatting: (
      input: CodeIntelOnTypeFormattingInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelTextEditsResult, CodeIntelError>;
    /** The server's edits that format the whole document. */
    readonly format: (
      input: CodeIntelFormatInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelTextEditsResult, CodeIntelError>;
    /** The only path that downloads anything. */
    readonly installServer: (
      input: CodeIntelInstallServerInput,
    ) => Effect.Effect<CodeIntelInstallServerResult, CodeIntelError>;
    /** Stops this root's language servers and clears a `failed` state; the next request starts one. */
    readonly restart: (
      input: CodeIntelRestartInput,
    ) => Effect.Effect<CodeIntelStatusResult, CodeIntelError>;
    /** The text a request about `document` would see: the client's buffer, else the file on disk. */
    readonly documentText: (
      document: CodeDocument,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeDocumentText, CodeIntelError>;
    /**
     * A language server's own request (`tsp/cursorContext`) about `document`, under `deadline`.
     * `undefined` when the file is another language's or its server does not know the method.
     */
    readonly languageRequest: (
      input: CodeLanguageRequest,
      client?: CodeIntelClient,
    ) => Effect.Effect<unknown, CodeIntelError>;
    /**
     * Where each path a TSP document's comments name would place code, and how the language
     * server sectioned the document itself (`tsp/fileContext`).
     */
    readonly scopes: (
      input: CodeIntelScopesInput,
      client?: CodeIntelClient,
    ) => Effect.Effect<CodeIntelScopesResult, CodeIntelError>;
    /** A place's last lines and the names it sees; for a new file, the files beside it. */
    readonly scopePeek: (
      input: CodeIntelScopePeekInput,
    ) => Effect.Effect<CodeIntelScopePeekResult, CodeIntelError>;
  }
>()("t3/codeIntel/CodeIntel") {}

export interface CodeDocumentText {
  readonly languageId: string;
  readonly text: string;
  readonly revision: string;
}

export interface CodeLanguageRequest {
  readonly document: CodeDocument;
  readonly languageId: string;
  readonly method: string;
  /** Sent with `textDocument` added. */
  readonly params: Readonly<Record<string, unknown>>;
  readonly deadline: Duration.Duration;
}

const LSP_METHOD_NOT_FOUND = -32601;

const DEFINITION_METHODS = {
  definition: { method: "textDocument/definition", capability: "definitionProvider" },
  typeDefinition: { method: "textDocument/typeDefinition", capability: "typeDefinitionProvider" },
  implementation: { method: "textDocument/implementation", capability: "implementationProvider" },
} as const;

const fail = (reason: CodeIntelError["reason"], message: string) =>
  new CodeIntelError({ reason, message });

const timedOut = () => fail("timeout", "The language server did not answer in time.");

/** One deadline a request, from its start: finding the file counts toward it. */
interface Deadline {
  readonly at: number;
}

const startDeadline = (duration: Duration.Duration) =>
  Effect.map(Clock.currentTimeMillis, (now): Deadline => ({
    at: now + Duration.toMillis(duration),
  }));

const remaining = (deadline: Deadline) =>
  Effect.map(Clock.currentTimeMillis, (now) => Duration.millis(Math.max(0, deadline.at - now)));

const within =
  (deadline: Deadline) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(remaining(deadline), (duration) =>
      Effect.timeoutOrElse(effect, { duration, orElse: () => Effect.fail(timedOut()) }),
    );

const boundedBy =
  (duration: Duration.Duration) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, { duration, orElse: () => Effect.fail(timedOut()) });

interface ResolvedDocument {
  readonly root: string;
  readonly row: LanguageRow;
  readonly documentLanguageId: string;
  /** The real path's URI, or the connection's scratch URI. */
  readonly uri: string;
  readonly text: string;
  readonly revision: string;
}

const SCRATCH_NAME = /^[\w.-]{1,64}$/;

/** A scratch document's buffer key: never a client's file path. */
const bufferKeyOf = (
  root: string,
  document: { readonly path: string; readonly scratch?: boolean | undefined },
): BufferStore.BufferKey => ({
  root,
  path: document.scratch === true ? BufferStore.scratchKeyPath(document.path) : document.path,
});

/** TSP's own rule for a placement path: workspace-relative, plain segments, a TSP file. */
const isScopePath = (relative: string) =>
  relative.length > 0 &&
  !relative.startsWith("~") &&
  !/[\\:]/.test(relative) &&
  relative.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
  /\.tspx?$/.test(relative);

/** The namespace TSP gives a file from its folder: `src/` and the root give none. */
const folderNamespace = (relative: string) => {
  const folder = relative.split("/").slice(0, -1).join("/");
  if (folder === "" || folder === "src") return "";
  return folder
    .replace(/^src\//, "")
    .split("/")
    .join(".");
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (record: Readonly<Record<string, unknown>>, key: string) =>
  typeof record[key] === "string" ? record[key] : undefined;

const toScopePlacement = (value: unknown): CodeScopePlacement | undefined => {
  if (!isRecord(value)) return undefined;
  const path = stringField(value, "path");
  return {
    namespace: stringField(value, "namespace") ?? "",
    ...(path === undefined || path === "" ? {} : { path }),
  };
};

/** TSP's placement sources, as the chip tells them. */
const SCOPE_SOURCES: Readonly<Record<string, CodeScopeSource>> = {
  marker: "marker",
  namespaceLine: "marker",
  hint: "marker",
  index: "evidence",
  model: "model",
};

/** `tsp/fileContext`'s sections; a server without them answers one section, or none. */
export const toScopeSections = (context: unknown): Array<CodeScopeSection> => {
  const sections = isRecord(context) && Array.isArray(context.sections) ? context.sections : [];
  return sections.flatMap((section: unknown) => {
    if (!isRecord(section)) return [];
    const range = LspResults.toRange(section.range);
    const placement = toScopePlacement(section.placement);
    if (range === undefined || placement === undefined) return [];
    const source = isRecord(section.placement)
      ? SCOPE_SOURCES[stringField(section.placement, "source") ?? ""]
      : undefined;
    const candidates = Array.isArray(section.candidates)
      ? section.candidates.map(toScopePlacement).filter((value) => value !== undefined)
      : [];
    return [{ range, source: source ?? "none", placement, candidates }];
  });
};

const SIBLING_KINDS: Readonly<Record<string, CodeSymbolKind>> = {
  function: "function",
  flow: "function",
  record: "struct",
  struct: "struct",
  class: "class",
  enum: "enum",
  interface: "interface",
  trait: "interface",
  alias: "typeParameter",
  type: "typeParameter",
  newtype: "typeParameter",
  let: "variable",
  const: "constant",
  store: "variable",
  module: "module",
  namespace: "namespace",
};

/** The names a namespace gives from its other files: `tsp/fileContext`'s siblings. */
const toSiblingNames = (context: unknown): Array<CodeScopeName> => {
  const siblings = isRecord(context) && Array.isArray(context.siblings) ? context.siblings : [];
  return siblings.flatMap((sibling: unknown) => {
    if (!isRecord(sibling)) return [];
    const name = stringField(sibling, "name");
    if (name === undefined) return [];
    const signature = stringField(sibling, "signature");
    return [
      {
        name,
        kind: SIBLING_KINDS[stringField(sibling, "kind") ?? ""] ?? "other",
        ...(signature === undefined || signature === "" ? {} : { type: signature }),
      },
    ];
  });
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const pool = yield* LanguageServerPool.LanguageServerPool;
  const binaries = yield* LanguageServerBinaries.LanguageServerBinaries;
  const pythonEnvironment = yield* PythonEnvironment.PythonEnvironment;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const typeScriptProjects = yield* TypeScriptProject.make;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const knownRoots = new Map<string, { readonly root: string; readonly expiresAt: number }>();

  /** No server starts for an arbitrary directory: the root must be a known workspace. */
  const resolveRoot = Effect.fnUntraced(function* (cwd: string) {
    const now = yield* Clock.currentTimeMillis;
    const known = knownRoots.get(cwd);
    if (known !== undefined && known.expiresAt > now) return known.root;
    const refuse = () =>
      fail("path_not_allowed", "This folder is not a project or a thread's worktree.");
    yield* knownWorkspaces.assertContains(cwd).pipe(Effect.mapError(refuse));
    const root = yield* fileSystem.realPath(path.resolve(cwd)).pipe(Effect.mapError(refuse));
    if (knownRoots.size >= KNOWN_ROOT_CAP) knownRoots.clear();
    knownRoots.set(cwd, { root, expiresAt: now + KNOWN_ROOT_TTL_MS });
    return root;
  });

  /**
   * The document as it is on disk, through the rule `projects.readFile` applies. No client text
   * is ever read here, so two clients cannot give a server different contents for one file.
   */
  const readDocument = Effect.fnUntraced(function* (root: string, relativePath: string) {
    const language = languageForPath(relativePath);
    if (language === undefined) {
      return yield* fail("unsupported_language", "No language server handles this kind of file.");
    }
    const { file, realPath } = yield* workspaceFileSystem
      .readFileWithRealPath({
        cwd: root,
        relativePath,
        ...(path.isAbsolute(relativePath) ? {} : { workspaceOnly: true }),
      })
      .pipe(
        Effect.catchTags({
          WorkspacePathOutsideRootError: () =>
            fail("path_not_allowed", "This path is outside what the server may read."),
          WorkspaceFilePathEscapeError: () =>
            fail("path_not_allowed", "This path resolves outside the project."),
          WorkspaceBinaryFileError: () => fail("unsupported_language", "This file is not text."),
          WorkspacePathNotFileError: () => fail("not_found", "This path is not a file."),
          WorkspaceFileSystemOperationError: () =>
            fail("not_found", "This file could not be read."),
        }),
      );
    if (realPath === null || file.exists === false) {
      return yield* fail("not_found", "This file does not exist.");
    }
    if (file.truncated) {
      return yield* fail("file_too_large", "This file is too large to analyse.");
    }
    return {
      root,
      row: language.row,
      documentLanguageId: language.documentLanguageId,
      uri: pathToUri(realPath),
      text: file.contents,
      revision: fileContentRevision(file.contents),
    } satisfies ResolvedDocument;
  });

  /** A scratch document's language: one plain name, of a language that checks text with no file. */
  const scratchLanguage = Effect.fnUntraced(function* (name: string) {
    const language = SCRATCH_NAME.test(name) ? languageForPath(name) : undefined;
    if (language === undefined || !language.row.scratch) {
      return yield* fail("unsupported_language", "No language server checks text with no file.");
    }
    return language;
  });

  /**
   * The text a request is about: the client's own buffer when it names one, else the file on
   * disk. Everything after this step is the same for both.
   */
  const resolveDocument = Effect.fnUntraced(function* (
    document: CodeDocument,
    client: CodeIntelClient | undefined,
  ) {
    const root = yield* resolveRoot(document.cwd);
    if (document.scratch === true) {
      yield* scratchLanguage(document.path);
      const buffer =
        client === undefined || document.buffer === undefined
          ? undefined
          : yield* client.awaitRevision(bufferKeyOf(root, document), document.buffer, BUFFER_WAIT);
      // Text with no file has no disk to fall back on.
      if (buffer === undefined) {
        return yield* fail("stale_document", "The server does not hold the text shown.");
      }
      return { root, ...buffer } satisfies ResolvedDocument;
    }
    if (document.buffer !== undefined) {
      const buffer =
        client === undefined
          ? undefined
          : yield* client.awaitRevision(
              { root, path: document.path },
              document.buffer,
              BUFFER_WAIT,
            );
      if (buffer === undefined) {
        // A buffer dropped while idle, for text that is saved: the disk is the same text.
        const disk = yield* readDocument(root, document.path).pipe(Effect.option);
        if (Option.isSome(disk) && disk.value.revision === document.buffer) return disk.value;
        return yield* fail("stale_document", "The server does not hold the text shown.");
      }
      return { root, ...buffer } satisfies ResolvedDocument;
    }
    const resolved = yield* readDocument(root, document.path);
    if (document.ifRevision !== undefined && document.ifRevision !== resolved.revision) {
      return yield* fail("stale_document", "The file on disk differs from the text shown.");
    }
    return resolved;
  });

  type Send = (method: string, params: unknown) => Effect.Effect<unknown, LspError>;

  /**
   * Starts the server when needed and runs `use` under the request's deadline. A server the
   * pool stopped on purpose mid-request is started again once; a crash is `server_failed`.
   */
  const withServer = <A>(
    row: LanguageRow,
    root: string,
    deadline: Deadline,
    use: (
      live: LanguageServerPool.LiveServer,
      send: Send,
    ) => Effect.Effect<A, CodeIntelError | LspError>,
  ): Effect.Effect<A, CodeIntelError> => {
    let waitingOn: LanguageServerPool.LiveServer | undefined;
    const expire = Effect.fnUntraced(function* () {
      const hung = waitingOn;
      // A server still loading is slow, not hung: only a settled one counts toward a restart.
      if (hung !== undefined && !(yield* hung.server.isLoading)) {
        yield* pool.reportOutcome(hung, "timeout");
      }
      return yield* timedOut();
    });
    const attempt = Effect.fn("CodeIntel.attempt")(function* (
      retried: boolean,
    ): Effect.fn.Return<A, CodeIntelError> {
      const live = yield* pool.acquire(row, root);
      const send: Send = (method, params) =>
        Effect.suspend(() => {
          waitingOn = live;
          return live.server.request(method, params);
        }).pipe(
          // The deadline interrupts the request: `expire` still needs to see who never answered.
          Effect.onExit((exit) =>
            Exit.hasInterrupts(exit)
              ? Effect.void
              : Effect.sync(() => {
                  waitingOn = undefined;
                }),
          ),
          Effect.tap(() => pool.reportOutcome(live, "answered")),
        );
      return yield* live.gate
        .withPermits(1)(use(live, send))
        .pipe(
          Effect.catchTags({
            LspResponseError: (error) => Effect.fail(fail("server_failed", error.message)),
            LspConnectionClosedError: () => {
              const reason = live.stopReason;
              if (reason !== undefined && PLANNED_STOPS.has(reason) && !retried) {
                return attempt(true);
              }
              return Effect.fail(
                reason === "off" || reason === "shutdown"
                  ? fail("server_unavailable", "The language server was stopped.")
                  : fail("server_failed", "The language server stopped while answering."),
              );
            },
          }),
        );
    });
    return Effect.flatMap(remaining(deadline), (duration) =>
      attempt(false).pipe(Effect.timeoutOrElse({ duration, orElse: expire })),
    );
  };

  /**
   * A server answers empty while it loads a project. An empty answer given while it reported
   * loading is asked again, until it has something or was settled when asked.
   */
  const askUntilLoaded = Effect.fnUntraced(function* <R>(
    live: LanguageServerPool.LiveServer,
    ask: Effect.Effect<R, LspError>,
    isEmpty: (answer: R) => boolean,
  ) {
    for (;;) {
      const loading = yield* live.server.isLoading;
      const answer = yield* ask.pipe(
        Effect.map((value) => ({ retry: false as const, value })),
        Effect.catchTags({
          LspResponseError: (error) =>
            RETRYABLE_LSP_CODES.has(error.code)
              ? Effect.succeed({ retry: true as const })
              : Effect.fail(error),
        }),
      );
      if (!answer.retry && (!loading || !isEmpty(answer.value))) return answer.value;
      yield* Effect.sleep(LOADING_RETRY_INTERVAL);
    }
  });

  const isEmptyAnswer = (answer: unknown) =>
    answer === null || answer === undefined || (Array.isArray(answer) && answer.length === 0);

  /** Opens the document with its text from disk and asks about it under one lock. */
  const askDocument = <A>(
    document: ResolvedDocument,
    deadline: Deadline,
    ask: (
      live: LanguageServerPool.LiveServer,
      send: Send,
      uri: string,
    ) => Effect.Effect<A, CodeIntelError | LspError>,
  ) =>
    withServer(document.row, document.root, deadline, (live, send) =>
      live.session.withDocument(document, ask(live, send, document.uri)),
    );

  const supports = (live: LanguageServerPool.LiveServer, capability: string) => {
    const value = (live.server.capabilities as Record<string, unknown>)[capability];
    return value !== undefined && value !== null && value !== false;
  };

  const libraryRootPaths = (live: LanguageServerPool.LiveServer) =>
    (live.context.python?.libraryRoots ?? []).map((root) => root.path);

  /**
   * Maps server locations to what a client may open, one result an input (`undefined` for a
   * dropped one). A location in a server-internal path is dropped, and a preview line is read
   * through the same rule as any file read. Each file is read once and only its asked-for lines
   * are kept, so a wide answer never holds hundreds of files at a time. `names` narrows ranges.
   */
  const locateEach = Effect.fnUntraced(function* (
    live: LanguageServerPool.LiveServer,
    locations: ReadonlyArray<LspResults.LspLocation>,
    options: { readonly lineText: boolean; readonly names?: ReadonlyArray<string> },
  ) {
    const rangeOf = (index: number) => (locations[index] as LspResults.LspLocation).range;
    const needsName = (index: number) => {
      const name = options.names?.[index];
      return name !== undefined && !LspResults.isNameRange(rangeOf(index), name);
    };
    const libraryRoots = libraryRootPaths(live);
    const byFile = new Map<string, Array<number>>();
    locations.forEach((location, index) => {
      const lexical = uriToPath(location.uri);
      if (lexical === undefined) return;
      const indexes = byFile.get(lexical);
      if (indexes === undefined) byFile.set(lexical, [index]);
      else indexes.push(index);
    });
    const located: Array<CodeLocation | undefined> = locations.map(() => undefined);
    yield* Effect.forEach(
      byFile,
      Effect.fnUntraced(function* ([lexical, indexes]) {
        const real = yield* fileSystem
          .realPath(lexical)
          .pipe(Effect.orElseSucceed(() => path.resolve(lexical)));
        if (yield* isServerInternalPath(real)) return;
        const lines =
          options.lineText || indexes.some(needsName)
            ? yield* workspaceFileSystem.readFile({ cwd: live.root, relativePath: real }).pipe(
                Effect.map((file) => file.contents.split(/\r?\n/)),
                Effect.orElseSucceed((): Array<string> => []),
              )
            : [];
        // A symlink inside the root that leaves it is shown by its real path, which a read allows.
        const inside =
          KnownWorkspaces.isWithinRoot(path, lexical, live.root) &&
          KnownWorkspaces.isWithinRoot(path, real, live.root);
        const external =
          !inside ||
          libraryRoots.some((root) => KnownWorkspaces.isWithinRoot(path, real, root)) ||
          real
            .split(path.sep)
            .some((segment) => segment === "node_modules" || segment === "site-packages");
        const shownPath = inside
          ? path.relative(live.root, lexical).split(path.sep).join("/")
          : real;
        for (const index of indexes) {
          const name = options.names?.[index];
          const range =
            name === undefined ? rangeOf(index) : LspResults.nameRange(lines, rangeOf(index), name);
          const lineText = options.lineText ? lines[range.start.line] : undefined;
          located[index] = {
            path: shownPath,
            external,
            range,
            ...(lineText === undefined || lineText.length === 0
              ? {}
              : { lineText: lineText.slice(0, CODE_INTEL_LINE_TEXT_MAX_LENGTH) }),
          };
        }
      }),
      { concurrency: LOCATION_CONCURRENCY, discard: true },
    );
    return located;
  });

  const locateAll = (
    live: LanguageServerPool.LiveServer,
    locations: ReadonlyArray<LspResults.LspLocation>,
  ) =>
    locateEach(live, locations, { lineText: true }).pipe(
      Effect.map((located) => located.filter((location) => location !== undefined)),
    );

  /**
   * Without a watcher the server may have answered from a stale file. The files the answer
   * points at are checked once and the question asked again when one changed.
   */
  const askLocations = Effect.fnUntraced(function* (
    live: LanguageServerPool.LiveServer,
    ask: Effect.Effect<unknown, LspError>,
  ) {
    const first = LspResults.toLocations(yield* askUntilLoaded(live, ask, isEmptyAnswer));
    const paths = first.map((location) => uriToPath(location.uri)).filter((p) => p !== undefined);
    if (!(yield* live.session.refreshChangedFiles(paths))) return first;
    return LspResults.toLocations(yield* ask);
  });

  const definition: CodeIntel["Service"]["definition"] = Effect.fn("CodeIntel.definition")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      const { method, capability } = DEFINITION_METHODS[input.kind];
      const locations = yield* askDocument(document, deadline, (live, send, uri) =>
        supports(live, capability)
          ? askLocations(
              live,
              send(method, { textDocument: { uri }, position: input.position }),
            ).pipe(Effect.flatMap((found) => locateAll(live, found)))
          : Effect.succeed([]),
      );
      return { locations, revision: document.revision };
    },
  );

  const references: CodeIntel["Service"]["references"] = Effect.fn("CodeIntel.references")(
    function* (input, client) {
      const deadline = yield* startDeadline(SEARCH_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      const found = yield* askDocument(document, deadline, (live, send, uri) =>
        supports(live, "referencesProvider")
          ? askLocations(
              live,
              send("textDocument/references", {
                textDocument: { uri },
                position: input.position,
                context: { includeDeclaration: input.includeDeclaration },
              }),
            ).pipe(
              Effect.flatMap((all) =>
                locateAll(live, all.slice(0, input.limit)).pipe(
                  Effect.map((locations) => ({ locations, truncated: all.length > input.limit })),
                ),
              ),
            )
          : Effect.succeed({ locations: [], truncated: false }),
      );
      return { ...found, revision: document.revision };
    },
  );

  const documentHighlights: CodeIntel["Service"]["documentHighlights"] = Effect.fn(
    "CodeIntel.documentHighlights",
  )(function* (input, client) {
    const deadline = yield* startDeadline(POSITION_DEADLINE);
    const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
    const ranges = yield* askDocument(document, deadline, (live, send, uri) =>
      supports(live, "documentHighlightProvider")
        ? askUntilLoaded(
            live,
            send("textDocument/documentHighlight", {
              textDocument: { uri },
              position: input.position,
            }),
            isEmptyAnswer,
          ).pipe(Effect.map(LspResults.toHighlights))
        : Effect.succeed([]),
    );
    return { ranges, revision: document.revision };
  });

  // A hover carries text only from files a server loads as modules. The server's own files
  // (`secrets/*.bin`, `*.sqlite`) never are; a secret with a module extension would need a filter here.
  const hover: CodeIntel["Service"]["hover"] = Effect.fn("CodeIntel.hover")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      const answer = yield* askDocument(document, deadline, (live, send, uri) =>
        supports(live, "hoverProvider")
          ? askUntilLoaded(
              live,
              send("textDocument/hover", { textDocument: { uri }, position: input.position }),
              isEmptyAnswer,
            )
          : Effect.succeed(null),
      );
      const contents =
        typeof answer === "object" && answer !== null
          ? (answer as { readonly contents?: unknown; readonly range?: unknown })
          : {};
      const range = LspResults.toRange(contents.range);
      return {
        markdown: LspResults.toHoverMarkdown(contents.contents),
        ...(range === undefined ? {} : { range }),
        revision: document.revision,
      };
    },
  );

  const documentSymbols: CodeIntel["Service"]["documentSymbols"] = Effect.fn(
    "CodeIntel.documentSymbols",
  )(function* (input, client) {
    const deadline = yield* startDeadline(SEARCH_DEADLINE);
    const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
    const symbols = yield* askDocument(document, deadline, (live, send, uri) =>
      supports(live, "documentSymbolProvider")
        ? askUntilLoaded(
            live,
            send("textDocument/documentSymbol", { textDocument: { uri } }),
            isEmptyAnswer,
          ).pipe(Effect.map((result) => LspResults.toDocumentSymbols(result, uri)))
        : Effect.succeed([]),
    );
    return { symbols, revision: document.revision };
  });

  const semanticTokens: CodeIntel["Service"]["semanticTokens"] = Effect.fn(
    "CodeIntel.semanticTokens",
  )(function* (input, client) {
    const deadline = yield* startDeadline(SEARCH_DEADLINE);
    const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
    const tokens = yield* askDocument(document, deadline, (live, send, uri) => {
      const provider = live.server.capabilities.semanticTokensProvider;
      const legend = LspResults.toSemanticTokensLegend(provider);
      if (legend === undefined) return Effect.undefined;
      const ranged = input.range !== undefined && LspResults.supportsRange(provider);
      return askUntilLoaded(
        live,
        send(ranged ? "textDocument/semanticTokens/range" : "textDocument/semanticTokens/full", {
          textDocument: { uri },
          ...(ranged ? { range: input.range } : {}),
        }),
        (answer) => LspResults.toSemanticTokenData(answer).length === 0,
      ).pipe(Effect.map((answer) => ({ legend, data: LspResults.toSemanticTokenData(answer) })));
    });
    return tokens === undefined
      ? { legend: null, revision: document.revision }
      : { ...tokens, revision: document.revision };
  });

  const syncBuffer: CodeIntel["Service"]["syncBuffer"] = Effect.fn("CodeIntel.syncBuffer")(
    function* (input, client) {
      yield* pool.assertEnabled;
      const root = yield* resolveRoot(input.cwd);
      const language =
        input.scratch === true ? yield* scratchLanguage(input.path) : languageForPath(input.path);
      if (language === undefined) {
        return yield* fail("unsupported_language", "No language server handles this kind of file.");
      }
      const key = bufferKeyOf(root, input);
      // The read rule is checked once, when the buffer is first held; later changes reuse it.
      // A scratch document reads nothing: it goes to the server under this connection's URI.
      const target =
        (yield* client.buffer(key)) ??
        (input.scratch === true
          ? {
              row: language.row,
              documentLanguageId: language.documentLanguageId,
              uri: client.scratchUri(input.path),
            }
          : yield* readDocument(root, input.path));
      const outcome = yield* client.sync(key, target, input.sync, input.revision);
      switch (outcome._tag) {
        case "synced":
          return { revision: outcome.revision };
        case "stale":
          return yield* fail("stale_buffer", "The server holds another text: send it whole.");
        case "too_large":
          return yield* fail("file_too_large", "This file is too large to analyse unsaved.");
      }
    },
  );

  const askRetrying = (
    live: LanguageServerPool.LiveServer,
    ask: Effect.Effect<unknown, LspError>,
  ) => askUntilLoaded(live, ask, () => false);

  const lineOf = (text: string, line: number) => {
    let start = 0;
    for (let index = 0; index < line; index += 1) {
      const newline = text.indexOf("\n", start);
      if (newline === -1) return "";
      start = newline + 1;
    }
    const end = text.indexOf("\n", start);
    return text.slice(start, end === -1 ? text.length : end).replace(/\r$/, "");
  };

  const completion: CodeIntel["Service"]["completion"] = Effect.fn("CodeIntel.completion")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      const wordRange = LspResults.wordRangeBefore(
        lineOf(document.text, input.position.line),
        input.position,
      );
      const answer = yield* askDocument(document, deadline, (live, send, uri) =>
        supports(live, "completionProvider")
          ? askRetrying(
              live,
              send("textDocument/completion", {
                textDocument: { uri },
                position: input.position,
                context:
                  input.triggerCharacter === undefined
                    ? { triggerKind: 1 }
                    : { triggerKind: 2, triggerCharacter: input.triggerCharacter },
              }),
            ).pipe(Effect.map((result) => LspResults.toCompletion(result, wordRange)))
          : Effect.succeed({ items: [], raw: [], isIncomplete: false }),
      );
      const listId =
        client === undefined
          ? ""
          : client.keepList({
              key: bufferKeyOf(document.root, input.document),
              revision: document.revision,
              items: answer.raw,
            });
      return {
        listId,
        items: answer.items,
        isIncomplete: answer.isIncomplete,
        revision: document.revision,
      };
    },
  );

  const completionItem: CodeIntel["Service"]["completionItem"] = Effect.fn(
    "CodeIntel.completionItem",
  )(function* (input, client) {
    const deadline = yield* startDeadline(POSITION_DEADLINE);
    const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
    const kept = client?.list(input.listId);
    const key = bufferKeyOf(document.root, input.document);
    // A list is resolved only against the file it was asked about.
    const raw =
      kept !== undefined && kept.key.root === key.root && kept.key.path === key.path
        ? kept.items[input.index]
        : undefined;
    if (raw === undefined) {
      return yield* fail("not_found", "That completion list is no longer kept.");
    }
    const resolved = yield* askDocument(document, deadline, (live, send) => {
      const provider = live.server.capabilities.completionProvider;
      return provider?.resolveProvider === true
        ? askRetrying(live, send("completionItem/resolve", raw))
        : Effect.succeed(raw);
    });
    const details = LspResults.toCompletionDetails(resolved);
    return {
      ...(details.detail === undefined ? {} : { detail: details.detail }),
      documentation: details.documentation,
      ...(details.additionalEdits.length === 0 ? {} : { additionalEdits: details.additionalEdits }),
    };
  });

  const signatureHelp: CodeIntel["Service"]["signatureHelp"] = Effect.fn("CodeIntel.signatureHelp")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      const help = yield* askDocument(document, deadline, (live, send, uri) =>
        supports(live, "signatureHelpProvider")
          ? askRetrying(
              live,
              send("textDocument/signatureHelp", {
                textDocument: { uri },
                position: input.position,
                context: {
                  triggerKind: input.triggerCharacter === undefined ? 1 : 2,
                  ...(input.triggerCharacter === undefined
                    ? {}
                    : { triggerCharacter: input.triggerCharacter }),
                  isRetrigger: input.isRetrigger,
                },
              }),
            ).pipe(
              Effect.map(LspResults.toSignatureHelp),
              // A TSP server before scratch signature help answers "expected file URI".
              Effect.catchTags({
                LspResponseError: (error) =>
                  input.document.scratch === true
                    ? Effect.succeed(LspResults.toSignatureHelp(null))
                    : Effect.fail(error),
              }),
            )
          : Effect.succeed(LspResults.toSignatureHelp(null)),
      );
      return {
        signatures: help.signatures,
        activeSignature: help.activeSignature,
        ...(help.activeParameter === undefined ? {} : { activeParameter: help.activeParameter }),
        revision: document.revision,
      };
    },
  );

  const diagnostics: CodeIntel["Service"]["diagnostics"] = Effect.fn("CodeIntel.diagnostics")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      type Step =
        | ReturnType<typeof LspResults.toDiagnostics>
        | {
            readonly push: LanguageServerPool.LiveServer;
            readonly uri: string;
            readonly synced: ReturnType<LanguageServerPool.LiveServer["session"]["synced"]>;
          };
      const found = yield* askDocument<Step>(document, deadline, (live, send, uri) => {
        switch (live.row.diagnostics) {
          case "off":
            return Effect.succeed(LspResults.toDiagnostics([]));
          case "pull":
            return supports(live, "diagnosticProvider")
              ? askRetrying(live, send("textDocument/diagnostic", { textDocument: { uri } })).pipe(
                  Effect.map((report) =>
                    LspResults.toDiagnostics(
                      typeof report === "object" && report !== null
                        ? (report as { readonly items?: unknown }).items
                        : [],
                    ),
                  ),
                )
              : Effect.succeed(LspResults.toDiagnostics([]));
          case "push":
            // Only the version the text went to the server under is read here; the wait for its
            // push runs after, outside the document's lock.
            // Read when the request runs: `withDocument` syncs the text before it, not before this.
            return Effect.sync(() => ({ push: live, uri, synced: live.session.synced(uri) }));
        }
      });
      if (!("push" in found)) return { ...found, revision: document.revision };
      if (found.synced === undefined) {
        return { ...LspResults.toDiagnostics([]), revision: document.revision };
      }
      const synced = found.synced;
      // A versioned push names the text it describes; an unversioned one is taken when it came
      // after the sync of this text.
      const published = yield* found.push.server
        .awaitPublished(
          found.uri,
          (candidate) =>
            candidate.version === undefined
              ? candidate.sequence >= synced.publishedFrom
              : candidate.version === synced.version,
          PUSHED_DIAGNOSTICS_WAIT,
        )
        .pipe(within(deadline));
      if (published === undefined) return yield* timedOut();
      // An unversioned server may push for older text first (TSP rebuilds the whole workspace
      // on a change): its last push once it goes quiet is the one for this text.
      // Only while the server still holds this text: another request's sync ends the settling.
      const stillSynced = () => found.push.session.synced(found.uri)?.version === synced.version;
      let settled = published;
      while (settled.version === undefined && stillSynced()) {
        const previous = settled;
        const later = yield* found.push.server
          .awaitPublished(
            found.uri,
            (candidate) => candidate.sequence > previous.sequence,
            UNVERSIONED_PUSH_QUIET,
          )
          .pipe(within(deadline));
        if (later === undefined || !stillSynced()) break;
        if (later.version !== undefined && later.version !== synced.version) break;
        settled = later;
      }
      return { ...LspResults.toDiagnostics(settled.diagnostics), revision: document.revision };
    },
  );

  const onTypeFormatting: CodeIntel["Service"]["onTypeFormatting"] = Effect.fn(
    "CodeIntel.onTypeFormatting",
  )(function* (input, client) {
    const deadline = yield* startDeadline(POSITION_DEADLINE);
    const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
    const edits = yield* askDocument(document, deadline, (live, send, uri) =>
      onTypeFormattingTriggers(live).includes(input.character)
        ? askRetrying(
            live,
            send("textDocument/onTypeFormatting", {
              textDocument: { uri },
              position: input.position,
              ch: input.character,
              options: { tabSize: input.tabSize, insertSpaces: input.insertSpaces },
            }),
          ).pipe(Effect.map(LspResults.toTextEdits))
        : Effect.succeed([]),
    );
    return { edits, revision: document.revision };
  });

  const format: CodeIntel["Service"]["format"] = Effect.fn("CodeIntel.format")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      const edits = yield* askDocument(document, deadline, (live, send, uri) =>
        supports(live, "documentFormattingProvider")
          ? askRetrying(
              live,
              send("textDocument/formatting", {
                textDocument: { uri },
                options: { tabSize: input.tabSize, insertSpaces: input.insertSpaces },
              }),
            ).pipe(Effect.map(LspResults.toTextEdits))
          : Effect.succeed([]),
      );
      return { edits, revision: document.revision };
    },
  );

  const triggerCharacters = (value: unknown) =>
    (Array.isArray(value) ? value : [])
      .filter((character): character is string => typeof character === "string")
      .filter((character) => character.length > 0 && character.length <= 4)
      .slice(0, 32);

  const onTypeFormattingTriggers = (live: LanguageServerPool.LiveServer) => {
    const provider = live.server.capabilities.documentOnTypeFormattingProvider;
    if (provider === undefined) return [];
    return triggerCharacters([
      provider.firstTriggerCharacter,
      ...(provider.moreTriggerCharacter ?? []),
    ]).filter((character) => !LOCAL_TYPING_CHARACTERS.has(character));
  };

  /** What a started server answers, so a client asks for nothing it lacks. */
  const featuresOf = (live: LanguageServerPool.LiveServer): CodeServerFeatures => {
    const { capabilities } = live.server;
    const signature = capabilities.signatureHelpProvider;
    const formatting = onTypeFormattingTriggers(live);
    return {
      completion:
        capabilities.completionProvider === undefined
          ? null
          : {
              triggerCharacters: triggerCharacters(
                capabilities.completionProvider.triggerCharacters,
              ),
            },
      signatureHelp:
        signature === undefined
          ? null
          : {
              triggerCharacters: triggerCharacters(signature.triggerCharacters),
              retriggerCharacters: triggerCharacters(signature.retriggerCharacters),
            },
      diagnostics:
        live.row.diagnostics === "push" ||
        (live.row.diagnostics === "pull" && supports(live, "diagnosticProvider")),
      semanticTokens:
        LspResults.toSemanticTokensLegend(capabilities.semanticTokensProvider) !== undefined,
      onTypeFormatting: formatting.length === 0 ? null : { triggerCharacters: formatting },
      formatting: supports(live, "documentFormattingProvider"),
    };
  };

  // Once a server, not on every keystroke of a picker.
  const seeded = new WeakSet<LanguageServerPool.LiveServer["session"]>();

  /**
   * tsc answers a workspace question about loaded projects alone, and loads one only when a file
   * of it opens. Before a server's first question a file of each chosen project is: a file already
   * open may be in no project, or in one of many.
   */
  const loadProjects = Effect.fnUntraced(function* (live: LanguageServerPool.LiveServer) {
    if (live.row.id !== "typescript" || seeded.has(live.session)) return;
    const files = yield* typeScriptProjects.seedFiles(live.root);
    yield* Effect.forEach(
      files,
      (file) =>
        // Relative, so the read rule refuses a file outside the root, through a link too.
        readDocument(live.root, path.relative(live.root, file)).pipe(
          Effect.flatMap((document) => live.session.withDocument(document, Effect.void)),
          Effect.ignore,
        ),
      { discard: true },
    );
    seeded.add(live.session);
  });

  // A row whose files or manifests sit in the root or one folder down.
  const detectRows = Effect.fnUntraced(function* (root: string) {
    const names = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    const nested = yield* Effect.forEach(
      names
        .filter((name) => !name.startsWith(".") && !IGNORED_DIRECTORIES.has(name))
        .slice(0, MAX_PROBED_SUBDIRECTORIES),
      (name) =>
        fileSystem.readDirectory(path.join(root, name)).pipe(Effect.orElseSucceed(() => [])),
      { concurrency: LOCATION_CONCURRENCY },
    );
    const all = [...names, ...nested.flat()];
    return LANGUAGE_ROWS.filter((row) =>
      all.some((name) => row.restartsOn(name) || languageForPath(name)?.row === row),
    );
  });

  /** The languages a workspace-wide question goes to: the running ones and the ones the root shows. */
  const workspaceRows = Effect.fnUntraced(function* (root: string, languageId: string | undefined) {
    if (languageId !== undefined) {
      const row = languageRow(languageId);
      return row === undefined
        ? yield* fail("unsupported_language", "No language server handles this language.")
        : [row];
    }
    const snapshots = yield* Effect.forEach(LANGUAGE_ROWS, (row) => pool.snapshot(row, root));
    const running = snapshots
      .filter(({ state }) => state === "starting" || state === "indexing" || state === "ready")
      .map(({ row }) => row);
    if (running.length === LANGUAGE_ROWS.length) return running;
    const detected = yield* detectRows(root);
    return LANGUAGE_ROWS.filter((row) => running.includes(row) || detected.includes(row));
  });

  const workspaceSymbols: CodeIntel["Service"]["workspaceSymbols"] = Effect.fn(
    "CodeIntel.workspaceSymbols",
  )(function* (input) {
    const deadline = yield* startDeadline(SEARCH_DEADLINE);
    const { root, rows } = yield* Effect.gen(function* () {
      const root = yield* resolveRoot(input.cwd);
      return { root, rows: yield* workspaceRows(root, input.languageId) };
    }).pipe(within(deadline));
    const kinds = input.kinds === undefined ? undefined : new Set(input.kinds);
    const perRow = yield* Effect.forEach(
      rows,
      (row) =>
        withServer(row, root, deadline, (live, send) =>
          Effect.gen(function* () {
            if (!supports(live, "workspaceSymbolProvider")) return [];
            yield* loadProjects(live);
            const answer = yield* askUntilLoaded(
              live,
              send("workspace/symbol", { query: input.query }),
              isEmptyAnswer,
            );
            const matching = LspResults.toWorkspaceSymbols(answer).filter(
              (symbol) => kinds === undefined || kinds.has(symbol.kind),
            );
            // One more than the limit, so truncation shows without locating every hit.
            const ranked = LspResults.rankWorkspaceSymbols(matching, input.query).slice(
              0,
              input.limit + 1,
            );
            const locations = yield* locateEach(
              live,
              ranked.map((symbol) => symbol.location),
              { lineText: false, names: ranked.map((symbol) => symbol.name) },
            );
            const located = ranked.map((symbol, index) => {
              const location = locations[index];
              return location === undefined
                ? undefined
                : ({
                    name: symbol.name,
                    kind: symbol.kind,
                    ...(symbol.containerName === undefined
                      ? {}
                      : { containerName: symbol.containerName }),
                    location,
                  } satisfies CodeWorkspaceSymbol);
            });
            return located.filter((symbol) => symbol !== undefined);
          }),
        ).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const answered = perRow.flatMap((result) =>
      result._tag === "Success" ? [result.success] : [],
    );
    // A language that cannot answer leaves the others' answers; the status chip says why.
    const failure = perRow.find((result) => result._tag === "Failure");
    if (answered.length === 0 && failure !== undefined) return yield* failure.failure;
    const merged = LspResults.rankWorkspaceSymbols(answered.flat(), input.query);
    return { symbols: merged.slice(0, input.limit), truncated: merged.length > input.limit };
  });

  const existingDirectory = (directory: string) =>
    fileSystem.stat(directory).pipe(
      Effect.map((stat) => stat.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const serverStatus = Effect.fnUntraced(function* (row: LanguageRow, root: string) {
    const snapshot = yield* pool.snapshot(row, root);
    const messages = snapshot.message === undefined ? [] : [snapshot.message];
    const libraryRoots: Array<CodeLibraryRoot> = [];
    let interpreter: CodeServerStatus["interpreter"];
    if (row.id === "python") {
      const python = snapshot.live?.context.python ?? (yield* pythonEnvironment.locate(root));
      interpreter = python.interpreter;
      libraryRoots.push(...python.libraryRoots);
      // ty unpacks its bundled stubs here; `declaration`-style answers point into it.
      const stubs = path.join(
        hostEnvironment.XDG_CACHE_HOME ?? path.join(home, ".cache"),
        "ty",
        "vendored",
        "typeshed",
      );
      if (yield* existingDirectory(stubs)) {
        libraryRoots.push({ path: stubs, label: "typeshed stubs", kind: "stubs" });
      }
      if (snapshot.state !== "unavailable" && snapshot.state !== "failed") {
        if (python.problem === "setting_path_missing") {
          messages.push("The Python environment set for this project does not exist.");
        } else if (python.source === "none") {
          messages.push(
            "No Python environment was found: only the standard library and stubs resolve.",
          );
        }
      }
    } else if (row.id === "typescript") {
      // A package's own `node_modules` resolves before the root's, so each is a library root.
      for (const nodeModules of yield* typeScriptProjects.nodeModulesRoots(root)) {
        const label = path.relative(root, nodeModules).split(path.sep).join("/");
        libraryRoots.push({ path: nodeModules, label, kind: "node_modules" });
      }
    }
    if (
      snapshot.live !== undefined &&
      (yield* snapshot.live.session.watchState).mode === "fallback"
    ) {
      messages.push(
        "This project has too many folders to watch: changes on disk are picked up when an answer points at them.",
      );
    }
    // A virtualenv's files name these roots, so a workspace could point one at the server's own state.
    const readableRoots: Array<CodeLibraryRoot> = [];
    for (const libraryRoot of libraryRoots) {
      if (!(yield* isServerInternalPath(libraryRoot.path))) readableRoots.push(libraryRoot);
    }
    return {
      languageId: row.id,
      name: snapshot.name,
      ...(snapshot.version === undefined ? {} : { version: snapshot.version }),
      state: snapshot.state,
      ...(messages.length === 0 ? {} : { message: messages.join(" ") }),
      ...(interpreter === undefined ? {} : { interpreter }),
      libraryRoots: readableRoots,
      ...(snapshot.live === undefined ? {} : { features: featuresOf(snapshot.live) }),
    } satisfies CodeServerStatus;
  });

  const statusOf = Effect.fnUntraced(function* (root: string) {
    return {
      enabled: yield* pool.isEnabled,
      servers: yield* Effect.forEach(LANGUAGE_ROWS, (row) => serverStatus(row, root)),
    };
  });

  const status: CodeIntel["Service"]["status"] = Effect.fn("CodeIntel.status")(function* (input) {
    const root = yield* resolveRoot(input.cwd);
    return yield* statusOf(root);
  }, boundedBy(POSITION_DEADLINE));

  const installServer: CodeIntel["Service"]["installServer"] = Effect.fn("CodeIntel.installServer")(
    function* (input) {
      if (languageRow(input.languageId) === undefined) {
        return yield* fail("unsupported_language", "No language server handles this language.");
      }
      yield* pool.assertEnabled;
      return yield* binaries.install(input.languageId).pipe(
        Effect.match({
          onSuccess: (): CodeIntelInstallServerResult => ({ state: "stopped" }),
          // An install that fails leaves nothing behind; the message says which step failed.
          onFailure: (error): CodeIntelInstallServerResult => ({
            state: "unavailable",
            message: error.message,
          }),
        }),
      );
    },
  );

  const restart: CodeIntel["Service"]["restart"] = Effect.fn("CodeIntel.restart")(function* (
    input,
  ) {
    const root = yield* resolveRoot(input.cwd);
    if (input.languageId !== undefined && languageRow(input.languageId) === undefined) {
      return yield* fail("unsupported_language", "No language server handles this language.");
    }
    yield* pool.restart(root, input.languageId);
    return yield* statusOf(root);
  }, boundedBy(POSITION_DEADLINE));

  const documentText: CodeIntel["Service"]["documentText"] = Effect.fn("CodeIntel.documentText")(
    function* (document, client) {
      const resolved = yield* resolveDocument(document, client);
      return { languageId: resolved.row.id, text: resolved.text, revision: resolved.revision };
    },
    boundedBy(POSITION_DEADLINE),
  );

  const languageRequest: CodeIntel["Service"]["languageRequest"] = Effect.fn(
    "CodeIntel.languageRequest",
  )(function* (input, client) {
    // The server is judged by the usual deadline; the caller's shorter one only interrupts, so a
    // late answer (TSP rebuilds on every change) never counts toward restarting it.
    const deadline = yield* startDeadline(POSITION_DEADLINE);
    return yield* Effect.gen(function* () {
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      if (document.row.id !== input.languageId) return undefined;
      return yield* askDocument(document, deadline, (_live, send, uri) =>
        send(input.method, { ...input.params, textDocument: { uri } }).pipe(
          Effect.catchTags({
            LspResponseError: (error) =>
              error.code === LSP_METHOD_NOT_FOUND ? Effect.undefined : Effect.fail(error),
          }),
        ),
      );
    }).pipe(boundedBy(input.deadline));
  });

  /** `tsp/fileContext` of a document; `undefined` from a server that does not know it. */
  const askFileContext = (document: ResolvedDocument, deadline: Deadline) =>
    askDocument(document, deadline, (_live, send, uri) =>
      send("tsp/fileContext", { textDocument: { uri } }).pipe(
        Effect.catchTags({
          LspResponseError: (error) =>
            error.code === LSP_METHOD_NOT_FOUND ? Effect.undefined : Effect.fail(error),
        }),
      ),
    );

  /**
   * The real path of the nearest folder of `relative` that exists, when it stays inside the root
   * and outside the server's own state: a link there could name a folder anywhere.
   */
  const realFolderInside = Effect.fnUntraced(function* (root: string, relative: string) {
    const segments = relative.split("/").slice(0, -1);
    for (let depth = segments.length; depth >= 0; depth -= 1) {
      const real = yield* fileSystem
        .realPath(path.join(root, ...segments.slice(0, depth)))
        .pipe(Effect.option);
      if (Option.isNone(real)) continue;
      if (!KnownWorkspaces.isWithinRoot(path, real.value, root)) return undefined;
      if (yield* isServerInternalPath(real.value)) return undefined;
      return depth === segments.length ? real.value : null;
    }
    return undefined;
  });

  /**
   * Where code placed at `relative` is checked: the file, read through the read rule, with the
   * namespace its server gives it; or a new file and its folder's namespace. `undefined` for a
   * path that is not a TSP file the client may read, or one inside the server's own state.
   */
  const placeOf = Effect.fnUntraced(function* (
    root: string,
    relative: string,
    deadline: Deadline,
  ): Effect.fn.Return<
    { readonly anchor: CodeScopeAnchor; readonly document?: ResolvedDocument } | undefined,
    CodeIntelError
  > {
    if (!isScopePath(relative)) return undefined;
    if (yield* isServerInternalPath(path.join(root, ...relative.split("/")))) return undefined;
    const read = yield* readDocument(root, relative).pipe(Effect.result);
    if (read._tag === "Failure") {
      if (read.failure.reason !== "not_found") return undefined;
      if ((yield* realFolderInside(root, relative)) === undefined) return undefined;
      return {
        anchor: { path: relative, exists: false, namespace: folderNamespace(relative) },
      };
    }
    const document = read.success;
    if (document.row.id !== "tsp") return undefined;
    const context = yield* askFileContext(document, deadline);
    const namespace =
      isRecord(context) && typeof context.namespace === "string"
        ? context.namespace
        : folderNamespace(relative);
    const lines = document.text.replace(/\r?\n$/, "").split(/\r?\n/);
    return {
      anchor: { path: relative, exists: true, namespace, line: Math.max(1, lines.length) },
      document,
    };
  });

  const scopes: CodeIntel["Service"]["scopes"] = Effect.fn("CodeIntel.scopes")(
    function* (input, client) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const document = yield* resolveDocument(input.document, client).pipe(within(deadline));
      if (document.row.id !== "tsp") {
        return yield* fail("unsupported_language", "Only TSP documents have scopes.");
      }
      const anchors = yield* Effect.forEach(
        input.paths,
        (relative) =>
          placeOf(document.root, relative, deadline).pipe(
            Effect.map((place) => place?.anchor ?? null),
          ),
        { concurrency: LOCATION_CONCURRENCY },
      );
      const context = yield* askFileContext(document, deadline);
      return { anchors, sections: toScopeSections(context), revision: document.revision };
    },
  );

  /** The file's own top-level declarations, then what its namespace gives from other files. */
  const namesAt = Effect.fnUntraced(function* (document: ResolvedDocument, deadline: Deadline) {
    const own = yield* askDocument(document, deadline, (live, send, uri) =>
      supports(live, "documentSymbolProvider")
        ? send("textDocument/documentSymbol", { textDocument: { uri } }).pipe(
            Effect.map((result) => LspResults.toDocumentSymbols(result, uri)),
          )
        : Effect.succeed([]),
    );
    const siblings = toSiblingNames(yield* askFileContext(document, deadline));
    const names: Array<CodeScopeName> = own.map((symbol) => ({
      name: symbol.name,
      kind: symbol.kind,
      ...(symbol.detail === undefined ? {} : { type: symbol.detail }),
    }));
    const seen = new Set(names.map((name) => name.name));
    for (const sibling of siblings) {
      if (!seen.has(sibling.name)) names.push(sibling);
      seen.add(sibling.name);
    }
    return names.slice(0, CODE_INTEL_SCOPE_NAMES_MAX);
  });

  const scopePeek: CodeIntel["Service"]["scopePeek"] = Effect.fn("CodeIntel.scopePeek")(
    function* (input) {
      const deadline = yield* startDeadline(POSITION_DEADLINE);
      const root = yield* resolveRoot(input.cwd).pipe(within(deadline));
      const place = yield* placeOf(root, input.path, deadline);
      if (place === undefined) {
        return yield* fail("path_not_allowed", "This is not a TSP file the server may read.");
      }
      if (place.document !== undefined) {
        const lines = place.document.text.replace(/\r?\n$/, "").split(/\r?\n/);
        const startLine = Math.max(0, lines.length - CODE_INTEL_SCOPE_PEEK_LINES);
        return {
          anchor: place.anchor,
          startLine,
          text: lines
            .slice(startLine)
            .map((line) => line.slice(0, CODE_INTEL_LINE_TEXT_MAX_LENGTH)),
          beside: [],
          names: yield* namesAt(place.document, deadline),
        };
      }
      const folder = input.path.split("/").slice(0, -1);
      // Listed only by its checked real path; a folder not made yet has nothing beside.
      const realFolder = yield* realFolderInside(root, input.path);
      const entries =
        realFolder === undefined || realFolder === null
          ? []
          : yield* fileSystem
              .readDirectory(realFolder)
              .pipe(Effect.orElseSucceed((): Array<string> => []));
      const beside = entries
        .filter((name) => /\.tspx?$/.test(name))
        .toSorted()
        .slice(0, 12);
      const neighbour =
        beside[0] === undefined
          ? undefined
          : yield* readDocument(root, [...folder, beside[0]].join("/")).pipe(Effect.option);
      return {
        anchor: place.anchor,
        startLine: 0,
        text: [],
        beside,
        names:
          neighbour === undefined || Option.isNone(neighbour)
            ? []
            : yield* namesAt(neighbour.value, deadline),
      };
    },
  );

  return CodeIntel.of({
    documentText,
    languageRequest,
    scopes,
    scopePeek,
    connect: BufferStore.connect,
    status,
    definition,
    references,
    documentHighlights,
    hover,
    documentSymbols,
    workspaceSymbols,
    semanticTokens,
    installServer,
    restart,
    syncBuffer,
    completion,
    completionItem,
    signatureHelp,
    diagnostics,
    onTypeFormatting,
    format,
  });
});

export const layer = Layer.effect(CodeIntel, make);
