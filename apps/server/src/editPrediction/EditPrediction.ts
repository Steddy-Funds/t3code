import {
  type CodeDocument,
  EditPredictionError,
  type EditPredictionErrorReason,
  type EditPredictionModelLatency,
  type EditPredictionPredictInput,
  type EditPredictionPredictResult,
  type EditPredictionPrepareInput,
  type EditPredictionPrepareResult,
  type EditPredictionResolveScopeInput,
  type EditPredictionResolveScopeResult,
  type EditPredictionStatusInput,
  type EditPredictionStatusResult,
  type TabCompletionSettings,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { scratchKeyPath } from "../codeIntel/BufferStore.ts";
import * as CodeIntel from "../codeIntel/CodeIntel.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { TextGeneratorRequestError } from "../textGeneration/textGeneratorDrivers.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import {
  askFileContext,
  capToTokens,
  type Change,
  type ContextFetcher,
  estimateTokens,
  type FetchEnv,
  fetchersFor,
  globMatches,
  isSecretShaped,
} from "./ContextFetchers.ts";
import { cutWindow, EDIT_FORMATS, type ParsedReply } from "./EditFormats.ts";
import { DEFAULT_TAB_COMPLETION_MODEL, profileFor, SCOPE_RESOLVER_MODEL } from "./ModelProfiles.ts";
import { assemblePrompt, type ContextBlock } from "./Prompt.ts";
import * as RecentChat from "./RecentChat.ts";
import {
  checkedCandidates,
  parseScopeReply,
  ScopeCache,
  scopeCacheKey,
  scopePrompt,
} from "./ScopeResolver.ts";

/** One RPC connection's cached context and recent predictions, dropped when it closes. */
export interface EditPredictionClient {
  readonly codeIntel: CodeIntel.CodeIntelClient;
  /** @internal */
  readonly state: ClientState;
}

export class EditPrediction extends Context.Service<
  EditPrediction,
  {
    readonly connect: (
      codeIntel: CodeIntel.CodeIntelClient,
    ) => Effect.Effect<EditPredictionClient, never, Scope.Scope>;
    /** Fetches every on-open block at once, each under its own deadline. Never fails on one. */
    readonly prepare: (
      input: EditPredictionPrepareInput,
      client: EditPredictionClient,
    ) => Effect.Effect<EditPredictionPrepareResult, EditPredictionError>;
    /** Uses whatever context is ready and never waits for more. */
    readonly predict: (
      input: EditPredictionPredictInput,
      client: EditPredictionClient,
    ) => Effect.Effect<EditPredictionPredictResult, EditPredictionError>;
    readonly resolveScope: (
      input: EditPredictionResolveScopeInput,
      client: EditPredictionClient,
    ) => Effect.Effect<EditPredictionResolveScopeResult, EditPredictionError>;
    readonly status: (
      input: EditPredictionStatusInput,
    ) => Effect.Effect<EditPredictionStatusResult, EditPredictionError>;
  }
>()("t3/editPrediction/EditPrediction") {}

interface CachedBlock {
  readonly block: ContextBlock;
  readonly at: number;
  readonly ms: number;
  readonly ok: boolean;
}

interface DocumentState {
  opened: EditPredictionPrepareInput | undefined;
  readonly blocks: Map<string, CachedBlock>;
  readonly refreshing: Set<string>;
  inFlight: number;
  lastUsedAt: number;
}

interface KeptPrediction {
  readonly key: string;
  readonly languageId: string;
  readonly textAfter: string;
  readonly revision: string;
}

interface ClientState {
  readonly scope: Scope.Scope;
  readonly scopeLookups: Semaphore.Semaphore;
  /** Ids are this connection's own: a chained request may only name one it was given. */
  nextId: number;
  readonly documents: Map<string, DocumentState>;
  readonly predictions: Map<string, KeptPrediction>;
}

interface Failure {
  readonly reason: EditPredictionErrorReason;
  readonly message: string;
  readonly retryAt: number;
  readonly streak: number;
}

const MAX_DOCUMENTS_PER_CLIENT = 8;
const MAX_KEPT_PREDICTIONS = 8;
/** The user's guard against flooding the proxy's pool: a typed-through and a chained call. */
const MAX_UPSTREAM_PER_DOCUMENT = 2;
const PREDICT_TIMEOUT = Duration.seconds(8);
/** Astra at no reasoning answers a place lookup in about 1.9 s at p50, 3.5 s at p95 (2026-12-13). */
const SCOPE_TIMEOUT = Duration.seconds(4);
const MAX_SCOPE_LOOKUPS = 4;
const BACKOFF_FIRST_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const LATENCY_SAMPLES = 50;
const INPUT_CHANGES: ReadonlySet<Change> = new Set(["firstLine", "fileSwitch", "threadMessage"]);

/** What the shared status says for each failure: never the provider's own words. */
const FAILURE_TEXT: Partial<Record<EditPredictionErrorReason, string>> = {
  unreachable: "This server can't reach the model API.",
  key_refused: "The model API refused this server's key.",
  rate_limited: "The model API is rate limiting this server.",
  model_gone: "The model API no longer serves the chosen model.",
  no_model_api: "This server has no model API to ask.",
};

/** A failure is the generator's and model's: picking another model asks again at once. */
const failureKey = (generatorId: string, model: string) => `${generatorId}\u0000${model}`;

/** No watcher reaches this service: blocks fed by scope and sibling files are refetched by age. */
const FOLDER_BLOCK_MAX_AGE_MS = 10_000;

const fail = (reason: EditPredictionErrorReason, message: string, retryAt?: number) =>
  new EditPredictionError({ reason, message, ...(retryAt === undefined ? {} : { retryAt }) });

const documentKey = (document: CodeDocument) =>
  `${document.cwd}\u0000${document.scratch === true ? scratchKeyPath(document.path) : document.path}`;

const sameList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** Whether `change` happened between the block's fetch and this request. */
function changed(
  change: Change,
  before: EditPredictionPrepareInput | undefined,
  now: EditPredictionPrepareInput | undefined,
  ageMs: number,
): boolean {
  switch (change) {
    case "never":
      return false;
    case "always":
      return true;
    case "firstLine":
      return before?.firstLine !== now?.firstLine;
    case "fileSwitch":
      return !sameList(before?.recentFiles ?? [], now?.recentFiles ?? []);
    case "threadMessage":
      return before?.threadId !== now?.threadId || before?.chatRevision !== now?.chatRevision;
    case "scopeFile":
    case "folderFile":
      return ageMs > FOLDER_BLOCK_MAX_AGE_MS;
  }
}

const reasonFor = (error: TextGeneratorRequestError): EditPredictionErrorReason => {
  switch (error.failure) {
    case "unreachable":
    case "timeout":
      return "unreachable";
    case "key_refused":
      return "key_refused";
    case "rate_limited":
      return "rate_limited";
    case "not_found":
      return "model_gone";
    default:
      return "failed";
  }
};

const percentile = (sorted: ReadonlyArray<number>, fraction: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;

/** @public */
export const connect: EditPrediction["Service"]["connect"] = (codeIntelClient) =>
  Effect.map(Effect.scope, (scope): EditPredictionClient => ({
    codeIntel: codeIntelClient,
    state: {
      scope,
      scopeLookups: Semaphore.makeUnsafe(MAX_SCOPE_LOOKUPS),
      nextId: 0,
      documents: new Map(),
      predictions: new Map(),
    },
  }));

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const codeIntel = yield* CodeIntel.CodeIntel;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const chat = yield* RecentChat.RecentChat;
  const failures = new Map<string, Failure>();
  const scopeCache = new ScopeCache();
  const latencies = new Map<string, Array<number>>();

  const readSettings = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.tabCompletion),
    Effect.mapError(() => fail("failed", "Couldn't read this environment's settings.")),
  );

  /** Scope lookups have no file to match against the inclusion globs. */
  const activeFor = Effect.fnUntraced(function* (document?: CodeDocument) {
    const settings = yield* readSettings;
    if (!settings.enabled) return yield* fail("off", "Tab completion is off on this server.");
    if (document === undefined) return settings;
    const relative = document.path.replaceAll("\\", "/");
    const included =
      document.scratch === true ||
      settings.include.some((pattern) => globMatches(pattern, relative));
    if (!included || isSecretShaped(relative)) {
      return yield* fail("off", "Tab completion does not cover this file.");
    }
    return settings;
  });

  const resolveText = (document: CodeDocument, client: EditPredictionClient) =>
    codeIntel
      .documentText(document, client.codeIntel)
      .pipe(
        Effect.mapError((error) =>
          error.reason === "stale_document"
            ? fail("stale_document", error.message)
            : fail("failed", error.message),
        ),
      );

  const documentOf = (client: EditPredictionClient, key: string, now: number) => {
    const { documents } = client.state;
    let state = documents.get(key);
    if (state === undefined) {
      if (documents.size >= MAX_DOCUMENTS_PER_CLIENT) {
        const oldest = [...documents.entries()]
          .filter(([, candidate]) => candidate.inFlight === 0)
          .toSorted(([, left], [, right]) => left.lastUsedAt - right.lastUsedAt)[0];
        if (oldest !== undefined) documents.delete(oldest[0]);
      }
      state = {
        opened: undefined,
        blocks: new Map(),
        refreshing: new Set(),
        inFlight: 0,
        lastUsedAt: now,
      };
      documents.set(key, state);
    }
    state.lastUsedAt = now;
    return state;
  };

  /** Runs one row under its deadline; a failure or a late answer is an empty block. */
  const runRow = Effect.fnUntraced(function* (row: ContextFetcher, env: FetchEnv) {
    const startedAt = yield* Clock.currentTimeMillis;
    const exit = yield* row.fetch(env).pipe(
      Effect.timeoutOrElse({
        duration: row.deadline,
        orElse: () => Effect.fail("late" as const),
      }),
      Effect.exit,
    );
    const ms = (yield* Clock.currentTimeMillis) - startedAt;
    const text = Exit.isSuccess(exit) ? capToTokens(exit.value, row.maxTokens) : "";
    const block: ContextBlock = {
      fetcher: row.id,
      title: row.title,
      slot: row.slot,
      text,
      tokens: estimateTokens(text),
    };
    return { block, ms, ok: Exit.isSuccess(exit), at: startedAt } satisfies CachedBlock;
  });

  const envFor = (
    client: EditPredictionClient,
    document: CodeDocument,
    languageId: string,
    opened: EditPredictionPrepareInput | undefined,
  ) =>
    Effect.map(
      Effect.cached(askFileContext(codeIntel, client.codeIntel, document, languageId)),
      (fileContext): FetchEnv => ({
        codeIntel,
        client: client.codeIntel,
        chat,
        document,
        languageId,
        opened,
        caret: undefined,
        history: [],
        fileContext,
      }),
    );

  const refreshRows = Effect.fnUntraced(function* (
    state: DocumentState,
    rows: ReadonlyArray<ContextFetcher>,
    env: FetchEnv,
  ) {
    for (const row of rows) state.refreshing.add(row.id);
    return yield* Effect.forEach(
      rows,
      (row) =>
        runRow(row, env).pipe(
          Effect.tap((cached) =>
            Effect.sync(() => {
              // A newer prepare for another first line or thread may have replaced this one.
              if (state.opened === env.opened) state.blocks.set(row.id, cached);
            }),
          ),
          Effect.ensuring(Effect.sync(() => state.refreshing.delete(row.id))),
        ),
      { concurrency: "unbounded" },
    );
  });

  const prepare: EditPrediction["Service"]["prepare"] = Effect.fn("EditPrediction.prepare")(
    function* (input, client) {
      yield* activeFor(input.document);
      const { languageId } = yield* resolveText(input.document, client);
      const now = yield* Clock.currentTimeMillis;
      const state = documentOf(client, documentKey(input.document), now);
      const before = state.opened;
      state.opened = input;
      const rows = fetchersFor("onOpen", languageId, input.document.scratch === true);
      const due = rows.filter((row) => {
        const cached = state.blocks.get(row.id);
        return (
          cached === undefined ||
          !cached.ok ||
          row.staleOn.some((change) => changed(change, before, input, now - cached.at))
        );
      });
      // A block made for another first line, file list or thread is wrong, not just old: it goes
      // now, so a request never sends it while its replacement is on its way.
      for (const row of due) {
        if (
          row.staleOn.some(
            (change) => INPUT_CHANGES.has(change) && changed(change, before, input, 0),
          )
        ) {
          state.blocks.delete(row.id);
        }
      }
      const env = yield* envFor(client, input.document, languageId, input);
      yield* refreshRows(state, due, env);
      return {
        blocks: rows.flatMap((row) => {
          const cached = state.blocks.get(row.id);
          return cached === undefined
            ? []
            : [{ fetcher: row.id, tokens: cached.block.tokens, ms: cached.ms, ok: cached.ok }];
        }),
      };
    },
  );

  const generatorFor = Effect.fnUntraced(function* (settings: TabCompletionSettings) {
    const generator = yield* textGenerators.pick(settings.generatorId);
    if (generator === undefined) {
      return yield* fail("no_model_api", "This server has no model API to ask.");
    }
    return { generator, model: settings.model || DEFAULT_TAB_COMPLETION_MODEL };
  });

  const checkBackoff = (key: string, now: number) => {
    const failure = failures.get(key);
    return failure !== undefined && failure.retryAt > now
      ? Effect.fail(fail(failure.reason, failure.message, failure.retryAt))
      : Effect.void;
  };

  const failUpstream = Effect.fnUntraced(function* (
    key: string,
    reason: EditPredictionErrorReason,
    message: string,
  ) {
    if (reason === "failed") return yield* fail(reason, message);
    const now = yield* Clock.currentTimeMillis;
    const streak = (failures.get(key)?.streak ?? 0) + 1;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (streak - 1));
    const failure = { reason, message, retryAt: now + delay, streak };
    failures.set(key, failure);
    return yield* fail(reason, message, failure.retryAt);
  });

  const recordLatency = (model: string, totalMs: number) => {
    const samples = latencies.get(model) ?? [];
    samples.push(totalMs);
    if (samples.length > LATENCY_SAMPLES) samples.shift();
    latencies.set(model, samples);
  };

  const keep = (client: EditPredictionClient, id: string, prediction: KeptPrediction) => {
    const { predictions } = client.state;
    predictions.set(id, prediction);
    while (predictions.size > MAX_KEPT_PREDICTIONS) {
      const oldest = predictions.keys().next().value;
      if (oldest === undefined) break;
      predictions.delete(oldest);
    }
  };

  const contextFor = Effect.fnUntraced(function* (
    input: EditPredictionPredictInput,
    client: EditPredictionClient,
    state: DocumentState,
    assumed: KeptPrediction | undefined,
    startedAt: number,
  ) {
    const base =
      assumed === undefined
        ? yield* resolveText(input.document, client)
        : { languageId: assumed.languageId, text: assumed.textAfter, revision: assumed.revision };
    const { languageId } = base;

    const env = {
      ...(yield* envFor(client, input.document, languageId, state.opened)),
      caret: input.caret,
      history: input.history,
    };
    // Scope and sibling blocks age out with no watcher: refreshed beside this request, never awaited.
    const stale = fetchersFor("onOpen", languageId, input.document.scratch === true).filter(
      (row) => {
        const cached = state.blocks.get(row.id);
        return (
          cached !== undefined &&
          !state.refreshing.has(row.id) &&
          row.staleOn.some(
            (change) =>
              (change === "scopeFile" || change === "folderFile") &&
              changed(change, state.opened, state.opened, startedAt - cached.at),
          )
        );
      },
    );
    if (stale.length > 0) {
      yield* refreshRows(state, stale, env).pipe(Effect.forkIn(client.state.scope));
    }
    const cached = [...state.blocks.values()].map((entry) => entry.block);
    // The caret's context describes the buffer, not the text a chained prediction assumes.
    const perRequest = fetchersFor(
      "perRequest",
      languageId,
      input.document.scratch === true,
    ).filter((row) => assumed === undefined || !row.atCaret);
    const fresh = yield* Effect.forEach(perRequest, (row) => runRow(row, env), {
      concurrency: "unbounded",
    });
    return { base, cached, fresh };
  });

  const predict: EditPrediction["Service"]["predict"] = Effect.fn("EditPrediction.predict")(
    function* (input, client) {
      const startedAt = yield* Clock.currentTimeMillis;
      const settings = yield* activeFor(input.document);
      const key = documentKey(input.document);
      const state = documentOf(client, key, startedAt);
      if (state.inFlight >= MAX_UPSTREAM_PER_DOCUMENT) {
        return yield* fail("busy", "Two predictions for this file are already running.");
      }
      const assumed =
        input.assume === undefined ? undefined : client.state.predictions.get(input.assume);
      if (input.assume !== undefined && (assumed === undefined || assumed.key !== key)) {
        return yield* fail("stale_document", "That prediction is no longer kept.");
      }

      const [{ generator, model }, { base, cached, fresh }] = yield* Effect.all(
        [generatorFor(settings), contextFor(input, client, state, assumed, startedAt)],
        { concurrency: "unbounded" },
      );
      yield* checkBackoff(failureKey(generator.id, model), startedAt);
      const { languageId } = base;
      const window = cutWindow(base.text, input.caret);
      const contextMs = (yield* Clock.currentTimeMillis) - startedAt;
      yield* Effect.annotateCurrentSpan({
        "editPrediction.model": model,
        "editPrediction.contextMs": contextMs,
        "editPrediction.cursorInTime": fresh.some(
          (entry) => entry.block.fetcher === "cursor" && entry.ok,
        ),
      });

      const freshBlocks = fresh.map((entry) => entry.block);
      // A race asks a second model at once and takes the first clean answer; the loser is aborted.
      const models =
        settings.raceWith !== "" && settings.raceWith !== model
          ? [model, settings.raceWith]
          : [model];
      const askModel = Effect.fn("EditPrediction.askModel")(function* (asked: string) {
        const profile = profileFor(asked);
        const format = EDIT_FORMATS[profile.format] ?? EDIT_FORMATS.taggedLines;
        if (format === undefined) return yield* Effect.fail("unformatted" as const);
        const prompt = assemblePrompt(format, cached, freshBlocks, window);
        const parser = format.parser(window);
        let reply: ParsedReply = { changes: [], done: false };
        let firstTokenAt: number | undefined;
        let firstEditAt: number | undefined;
        yield* textGenerators
          .stream(generator.id, {
            model: asked,
            system: prompt.system,
            user: prompt.user,
            maxOutputTokens: profile.maxOutputTokens,
            params: profile.params,
          })
          .pipe(
            Stream.tap((chunk) =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                if (chunk._tag !== "text") return;
                firstTokenAt ??= now;
                reply = parser.feed(chunk.text);
                if (reply.changes.length > 0) firstEditAt ??= now;
              }),
            ),
            // The third changed line ends the call: the rest of the reply is never paid for.
            Stream.takeUntil(() => reply.done),
            Stream.runDrain,
          );
        if (!reply.done) reply = parser.end();
        // In a race a broken reply loses; alone, what parsed before the break still stands.
        if (reply.malformed === true && models.length > 1) {
          return yield* Effect.fail("malformed" as const);
        }
        return { model: asked, format, reply, firstTokenAt, firstEditAt };
      });

      // Other predictions can claim slots during context lookup. A race uses both streams.
      const current = documentOf(client, key, yield* Clock.currentTimeMillis);
      if (current.inFlight + models.length > MAX_UPSTREAM_PER_DOCUMENT) {
        return yield* fail("busy", "Two predictions for this file are already running.");
      }
      current.inFlight += models.length;
      const streamed = yield* (
        models.length === 1 ? askModel(model) : Effect.raceAll(models.map(askModel))
      ).pipe(
        Effect.timeoutOrElse({
          duration: PREDICT_TIMEOUT,
          orElse: () => Effect.fail("timeout" as const),
        }),
        Effect.exit,
        Effect.ensuring(
          Effect.sync(() => {
            current.inFlight -= models.length;
          }),
        ),
      );
      if (Exit.isFailure(streamed)) {
        const error = streamed.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
        if (error === "unformatted" || error === "malformed") {
          return yield* fail("failed", "The model's reply could not be read.");
        }
        const reason =
          error === undefined || error === "timeout" ? "unreachable" : reasonFor(error);
        const message =
          error === undefined || error === "timeout"
            ? `${generator.label} took too long to answer.`
            : error.detail;
        return yield* failUpstream(failureKey(generator.id, model), reason, message);
      }
      failures.delete(failureKey(generator.id, model));
      const { format, reply, firstTokenAt, firstEditAt } = streamed.value;
      yield* Effect.annotateCurrentSpan({ "editPrediction.answeredBy": streamed.value.model });

      const prediction = format.toPrediction(base.text, window, reply);
      const finishedAt = yield* Clock.currentTimeMillis;
      const totalMs = finishedAt - startedAt;
      recordLatency(streamed.value.model, totalMs);
      client.state.nextId += 1;
      const id = String(client.state.nextId);
      if (prediction.edits.length > 0) {
        keep(client, id, {
          key,
          languageId,
          textAfter: prediction.textAfter,
          revision: fileContentRevision(prediction.textAfter),
        });
      }
      return {
        id,
        edits: prediction.edits,
        newCursor: prediction.newCursor,
        revision: base.revision,
        timing: {
          contextMs,
          ...(firstTokenAt === undefined ? {} : { firstTokenMs: firstTokenAt - startedAt }),
          ...(firstEditAt === undefined ? {} : { firstEditMs: firstEditAt - startedAt }),
          totalMs,
        },
      };
    },
  );

  const askScope = Effect.fnUntraced(function* (
    input: EditPredictionResolveScopeInput,
    client: EditPredictionClient,
    settings: TabCompletionSettings,
  ) {
    const { generator } = yield* generatorFor(settings);
    const model = SCOPE_RESOLVER_MODEL;
    const key = failureKey(generator.id, model);
    yield* checkBackoff(key, yield* Clock.currentTimeMillis);
    return yield* client.state.scopeLookups.withPermit(
      Effect.gen(function* () {
        // An earlier lookup may have put the API into backoff while this one queued.
        yield* checkBackoff(key, yield* Clock.currentTimeMillis);
        const { cwd, comment, candidates, threadId } = input;
        const document = { cwd, path: candidates[0]!.path };
        const env = yield* envFor(client, document, "tsp", {
          document,
          firstLine: "",
          recentFiles: [],
          threadId,
        });
        const rows = yield* Effect.forEach(
          fetchersFor("perScope", "tsp", true),
          (row) => runRow(row, { ...env, scope: input }),
          { concurrency: "unbounded" },
        );
        const prompt = scopePrompt({ comment, candidates, blocks: rows.map(({ block }) => block) });
        const reply = yield* textGenerators
          .stream(generator.id, {
            ...prompt,
            model,
            maxOutputTokens: 16,
            params: profileFor(model).params,
          })
          .pipe(
            Stream.map((chunk) => (chunk._tag === "text" ? chunk.text : "")),
            Stream.mkString,
            Effect.catch((error) => failUpstream(key, reasonFor(error), error.detail)),
          );
        const result = parseScopeReply(reply, candidates);
        if (result === "malformed")
          return yield* fail("failed", "The model's reply named no listed place.");
        failures.delete(key);
        return result;
      }).pipe(
        // The cap is the model's, not the queue's: a block's fifth comment waits for a permit.
        Effect.timeoutOrElse({
          duration: SCOPE_TIMEOUT,
          orElse: () => Effect.fail(fail("failed", "The place lookup took too long.")),
        }),
      ),
    );
  });

  const resolveScope: EditPrediction["Service"]["resolveScope"] = Effect.fn(
    "EditPrediction.resolveScope",
  )(function* (input, client) {
    const startedAt = yield* Clock.currentTimeMillis;
    const candidates = checkedCandidates(input.candidates);
    const key = scopeCacheKey(input.cwd, input.comment, candidates);
    yield* Effect.annotateCurrentSpan({
      "editPrediction.model": SCOPE_RESOLVER_MODEL,
      "editPrediction.candidates": candidates.length,
      "editPrediction.cacheHit": scopeCache.has(key),
    });
    return yield* Effect.gen(function* () {
      const settings = yield* activeFor();
      if (candidates.length < 2) return { chosen: candidates[0] ?? null };
      return yield* scopeCache.resolve(key, askScope({ ...input, candidates }, client, settings));
    }).pipe(
      Effect.ensuring(
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.annotateCurrentSpan("editPrediction.ms", now - startedAt),
        ),
      ),
    );
  });

  const status: EditPrediction["Service"]["status"] = Effect.fn("EditPrediction.status")(
    function* (input) {
      const settings = yield* readSettings;
      const generator = yield* textGenerators.pick(settings.generatorId);
      const model = settings.model || DEFAULT_TAB_COMPLETION_MODEL;
      const key = generator === undefined ? undefined : failureKey(generator.id, model);
      if (input.retryNow === true && key !== undefined) failures.delete(key);
      const latency: Array<EditPredictionModelLatency> = [...latencies.entries()].map(
        ([model, samples]) => {
          const sorted = samples.toSorted((left, right) => left - right);
          return {
            model,
            p50Ms: percentile(sorted, 0.5),
            p95Ms: percentile(sorted, 0.95),
            count: sorted.length,
          };
        },
      );
      const recorded = key === undefined ? undefined : failures.get(key);
      const failure =
        generator === undefined && settings.enabled
          ? {
              reason: "no_model_api" as const,
              message: "This server has no model API to ask.",
              retryAt: 0,
            }
          : recorded === undefined
            ? null
            : {
                reason: recorded.reason,
                // Shared with every reader of this server: a fixed text, never the provider's words.
                message: FAILURE_TEXT[recorded.reason] ?? "Tab completion stopped working.",
                retryAt: recorded.retryAt,
              };
      return {
        enabled: settings.enabled,
        include: settings.include,
        generator: generator ?? null,
        model: settings.model === "" ? null : settings.model,
        defaultModel: DEFAULT_TAB_COMPLETION_MODEL,
        latency,
        failure,
      };
    },
  );

  return EditPrediction.of({ connect, prepare, predict, resolveScope, status });
});

export const layer = Layer.effect(EditPrediction, make).pipe(Layer.provide(RecentChat.layer));
