import { describe, expect, it } from "@effect/vitest";
import {
  type CodeDocument,
  type CodePosition,
  CodeIntelError,
  type CodeIntelDocumentSymbolsResult,
  type EditPredictionPredictInput,
  type EditPredictionPrepareInput,
  ProviderInstanceId,
  ThreadId,
  type TabCompletionSettings,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CodeIntel from "../codeIntel/CodeIntel.ts";
import type { CodeLanguageRequest } from "../codeIntel/CodeIntel.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type TextGeneratorChunk,
  TextGeneratorRequestError,
  type TextGeneratorStreamRequest,
} from "../textGeneration/textGeneratorDrivers.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { TSP_RULES_PLACEHOLDER } from "./ContextFetchers.ts";
import * as EditPrediction from "./EditPrediction.ts";
import * as RecentChat from "./RecentChat.ts";

type Step =
  | string
  | { readonly sleep: Duration.Input }
  | { readonly hang: true }
  | { readonly fail: TextGeneratorRequestError };

type Answer = (input: CodeLanguageRequest) => Effect.Effect<unknown, CodeIntelError>;

interface Fixture {
  readonly text: string;
  readonly revision: string;
  generator: TextGenerators.TextGeneratorChoice | undefined;
  models: Array<string>;
  /** One script per upstream call, in order; `fallback` once they run out. */
  scripts: Array<ReadonlyArray<Step>>;
  /** A model's own script, for a race where the order of the two calls is not the test's to fix. */
  byModel: Record<string, ReadonlyArray<Step>>;
  fallback: ReadonlyArray<Step>;
  readonly streamCalls: Array<TextGeneratorStreamRequest>;
  /** Text chunks the stream handed on, so a stopped stream shows as chunks never pulled. */
  readonly pulls: Array<string>;
  finalized: number;
  /** A request that waits says so here first, so a test advances the clock only once it is waiting. */
  readonly started: Queue.Queue<string>;
  readonly requests: Array<string>;
  readonly symbolRequests: Array<string>;
  /** The params of each `tsp/fileContext` a test records. */
  readonly sectionAsks: Array<Record<string, unknown>>;
  documentTextCalls: number;
  answers: Record<string, Answer | undefined>;
  symbols: (path: string) => Effect.Effect<CodeIntelDocumentSymbolsResult, CodeIntelError>;
  chat: Array<RecentChat.ChatMessage>;
  readonly chatCalls: Array<{ readonly threadId: string; readonly count: number }>;
}

const ROUTER = ProviderInstanceId.make("router");
const DOC: CodeDocument = { cwd: "/repo", path: "a.tsp" };
const OTHER: CodeDocument = { cwd: "/repo", path: "b.tsp" };
const TEXT = ["/* orders */", "let total = 0;", "let fee = 1;", "let sum = total + fee;", ""].join(
  "\n",
);
const CARET: CodePosition = { line: 1, character: "let total = 0;".length };
const EDIT_TOTAL = "=2│let total = 10;\n";
const THREAD = ThreadId.make("thread-1");

const refused = (failure: TextGeneratorRequestError["failure"] = "key_refused") =>
  new TextGeneratorRequestError({ detail: `upstream said ${failure}`, failure });

const makeFixture = Effect.gen(function* () {
  const started = yield* Queue.unbounded<string>();
  const fx: Fixture = {
    text: TEXT,
    revision: "rev-1",
    generator: { id: ROUTER, label: "Router" },
    models: ["gpt-6-luna", "gpt-5-luna", "gpt-6-mini"],
    scripts: [],
    byModel: {},
    fallback: [],
    streamCalls: [],
    pulls: [],
    finalized: 0,
    started,
    requests: [],
    symbolRequests: [],
    sectionAsks: [],
    documentTextCalls: 0,
    answers: {
      "tsp/digest": () => Effect.succeed({ text: "DIGEST RULES" }),
      "tsp/fileContext": () =>
        Effect.succeed({
          namespace: "orders",
          placement: { source: "folder.tspx" },
          scopeFiles: [],
          siblings: [],
        }),
      "tsp/cursorContext": () => Effect.succeed({ position: "a statement" }),
    },
    symbols: () => Effect.succeed({ symbols: [], revision: "sym" }),
    chat: [],
    chatCalls: [],
  };
  return fx;
});

/** Says it is waiting, then never answers. */
const hang = (fx: Fixture, label: string) =>
  Effect.andThen(Queue.offer(fx.started, label), Effect.never);

/** Says it is waiting, then answers after `duration`. */
const slowly = <A>(fx: Fixture, label: string, duration: Duration.Input, value: A) =>
  Queue.offer(fx.started, label).pipe(Effect.andThen(Effect.sleep(duration)), Effect.as(value));

const scripted = (fx: Fixture, steps: ReadonlyArray<Step>) =>
  Stream.fromIterable(steps).pipe(
    Stream.rechunk(1),
    Stream.mapEffect(
      (step): Effect.Effect<TextGeneratorChunk | undefined, TextGeneratorRequestError> => {
        if (typeof step === "string") {
          return Effect.sync(() => {
            fx.pulls.push(step);
            return { _tag: "text" as const, text: step };
          });
        }
        if ("fail" in step) return Effect.fail(step.fail);
        if ("sleep" in step) {
          return Queue.offer(fx.started, "stream").pipe(
            Effect.andThen(Effect.sleep(step.sleep)),
            Effect.as(undefined),
          );
        }
        return hang(fx, "stream");
      },
    ),
    Stream.filter((chunk): chunk is TextGeneratorChunk => chunk !== undefined),
    Stream.ensuring(
      Effect.sync(() => {
        fx.finalized += 1;
      }),
    ),
  );

const fakes = (fx: Fixture) =>
  Layer.mergeAll(
    Layer.mock(CodeIntel.CodeIntel)({
      documentText: () =>
        Effect.sync(() => {
          fx.documentTextCalls += 1;
          return { languageId: "tsp", text: fx.text, revision: fx.revision };
        }),
      // Suspended: building the request is not asking, and the service builds some it never runs.
      languageRequest: (input) =>
        Effect.suspend(() => {
          fx.requests.push(input.method);
          const answer = fx.answers[input.method];
          return answer === undefined ? Effect.undefined : answer(input);
        }),
      documentSymbols: (input) =>
        Effect.suspend(() => {
          fx.symbolRequests.push(input.document.path);
          return fx.symbols(input.document.path);
        }),
    }),
    Layer.mock(TextGenerators.TextGenerators)({
      pick: () => Effect.sync(() => fx.generator),
      listModels: () => Effect.sync(() => ({ models: fx.models.map((id) => ({ id, name: id })) })),
      stream: (_id, request) =>
        Stream.unwrap(
          Effect.sync(() => {
            fx.streamCalls.push(request);
            return scripted(fx, fx.byModel[request.model] ?? fx.scripts.shift() ?? fx.fallback);
          }),
        ),
    }),
    Layer.mock(RecentChat.RecentChat)({
      recent: (threadId, count) =>
        Effect.sync(() => {
          fx.chatCalls.push({ threadId, count });
          return fx.chat;
        }),
    }),
  );

interface Session {
  readonly fx: Fixture;
  readonly service: EditPrediction.EditPrediction["Service"];
  readonly client: EditPrediction.EditPredictionClient;
}

/** The service on fake layers, one connection open. `setup` shapes the fixture before it starts. */
const session = <A, E>(
  body: (session: Session) => Effect.Effect<A, E>,
  options: {
    readonly tabCompletion?: Partial<TabCompletionSettings>;
    readonly setup?: (fx: Fixture) => void;
  } = {},
) =>
  Effect.gen(function* () {
    const fx = yield* makeFixture;
    options.setup?.(fx);
    const settings = ServerSettings.layerTest({
      tabCompletion: {
        enabled: true,
        include: ["**/*.tsp"],
        generatorId: "",
        model: "gpt-6-luna",
        ...options.tabCompletion,
        ...(options.tabCompletion?.include === undefined
          ? {}
          : { include: [...options.tabCompletion.include] }),
      },
    });
    const layer = Layer.effect(EditPrediction.EditPrediction, EditPrediction.make).pipe(
      Layer.provide(Layer.mergeAll(settings, fakes(fx))),
    );
    return yield* Effect.gen(function* () {
      const service = yield* EditPrediction.EditPrediction;
      const client = yield* service.connect({} as CodeIntel.CodeIntelClient);
      return yield* body({ fx, service, client });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

const predictInput = (overrides: Partial<EditPredictionPredictInput> = {}) =>
  ({ document: DOC, caret: CARET, history: [], ...overrides }) satisfies EditPredictionPredictInput;

const prepareInput = (overrides: Partial<EditPredictionPrepareInput> = {}) =>
  ({
    document: DOC,
    firstLine: "/* orders */",
    recentFiles: ["b.tsp"],
    ...overrides,
  }) satisfies EditPredictionPrepareInput;

const promptOf = (request: TextGeneratorStreamRequest | undefined) =>
  `${request?.system ?? ""}\n${request?.user ?? ""}`;

const requestsFor = (fx: Fixture, method: string) =>
  fx.requests.filter((entry) => entry === method).length;

describe("EditPrediction: when it answers at all", () => {
  it.effect("is off for a path outside include, a secret-shaped path, and nothing is asked", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        for (const path of ["a.ts", ".env.tsp", "config/secrets/a.tsp", "keys/server.key"]) {
          const error = yield* service
            .predict(predictInput({ document: { cwd: "/repo", path } }), client)
            .pipe(Effect.flip);
          expect({ path, reason: error.reason }).toEqual({ path, reason: "off" });
        }
        const prepared = yield* service
          .prepare(prepareInput({ document: { cwd: "/repo", path: ".env.tsp" } }), client)
          .pipe(Effect.flip);
        expect(prepared.reason).toBe("off");
        expect(fx.documentTextCalls).toBe(0);
        expect(fx.streamCalls).toEqual([]);
        expect(fx.requests).toEqual([]);
      }),
    ),
  );

  it.effect("is off while tab completion is turned off, for predict, prepare and status", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          expect((yield* service.predict(predictInput(), client).pipe(Effect.flip)).reason).toBe(
            "off",
          );
          expect((yield* service.prepare(prepareInput(), client).pipe(Effect.flip)).reason).toBe(
            "off",
          );
          expect((yield* service.status({})).enabled).toBe(false);
          expect(fx.streamCalls).toEqual([]);
        }),
      { tabCompletion: { enabled: false } },
    ),
  );

  it.effect("fails no_model_api when the server has no text generator", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const error = yield* service.predict(predictInput(), client).pipe(Effect.flip);
          expect(error.reason).toBe("no_model_api");
          expect(fx.streamCalls).toEqual([]);

          const status = yield* service.status({});
          expect(status.generator).toBeNull();
          expect(status.failure).toMatchObject({ reason: "no_model_api", retryAt: 0 });
        }),
      {
        setup: (fx) => {
          fx.generator = undefined;
        },
      },
    ),
  );

  it.effect("with no model chosen asks the fixed default, whatever the generator lists", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          yield* service.predict(predictInput(), client);
          expect(fx.streamCalls[0]).toMatchObject({
            model: "gpt-6.3-astra",
            params: { reasoning_effort: "none" },
          });
        }),
      {
        tabCompletion: { model: "" },
        setup: (fx) => {
          fx.models = ["gpt-6-luna", "gpt-10-luna", "gpt-12-mini"];
        },
      },
    ),
  );
});

describe("EditPrediction: a prediction", () => {
  it.effect(
    "returns the model's edits against the buffer's revision and stops after the third changed line",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            const result = yield* service.predict(predictInput(), client);

            expect(result.revision).toBe(fx.revision);
            expect(result.timing.totalMs).toBeGreaterThanOrEqual(0);
            expect(result.timing.firstTokenMs).toBeDefined();
            expect(result.edits.length).toBeGreaterThan(0);
            expect(result.edits.length).toBeLessThanOrEqual(3);
            // The fourth and fifth lines were never pulled: the call ended at the third.
            expect(fx.pulls).toEqual([
              "=2│let total = 1;\n",
              "=3│let fee = 2;\n",
              "=4│let sum = total + fee + 1;\n",
            ]);
            expect(fx.finalized).toBe(1);
            expect(fx.streamCalls).toHaveLength(1);
            expect(fx.streamCalls[0]).toMatchObject({
              model: "gpt-6-luna",
              params: { reasoning_effort: "none" },
            });
            expect(promptOf(fx.streamCalls[0])).toContain("let total = 0;");
          }),
        {
          setup: (fx) => {
            fx.scripts.push([
              "=2│let total = 1;\n",
              "=3│let fee = 2;\n",
              "=4│let sum = total + fee + 1;\n",
              "=5│let extra = 3;\n",
              "=1│/* later */\n",
            ]);
          },
        },
      ),
  );

  it.effect("gives an empty prediction when the model answers NONE", () =>
    session(
      ({ service, client }) =>
        Effect.gen(function* () {
          const result = yield* service.predict(predictInput(), client);
          expect(result.edits).toEqual([]);
        }),
      {
        setup: (fx) => {
          fx.scripts.push(["NONE\n"]);
        },
      },
    ),
  );

  it.effect("puts the recent edits in the prompt, and marks the accepted suggestions", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        yield* service.predict(
          predictInput({
            history: [
              { diff: "-let a;\n+let b;", source: "user" },
              { diff: "-let c;\n+let d;", source: "prediction" },
            ],
          }),
          client,
        );
        const prompt = promptOf(fx.streamCalls[0]);
        expect(prompt).toContain("+let b;");
        expect(prompt).toContain("(accepted suggestion)\n-let c;");
        expect(prompt.indexOf("+let b;")).toBeLessThan(prompt.indexOf("+let d;"));
      }),
    ),
  );
});

describe("EditPrediction: a failing model API", () => {
  it.effect("backs off 5 s, 10 s, 20 s, 40 s then 60 s, and sends nothing upstream meanwhile", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          // Failure at t: retry at t + 5, 10, 20, 40, then the 60 s cap (80 s would exceed it).
          const failedAt = [0, 5_000, 15_000, 35_000, 75_000];
          const retryAts = [5_000, 15_000, 35_000, 75_000, 135_000];
          for (const [index, retryAt] of retryAts.entries()) {
            expect(yield* Clock.currentTimeMillis).toBe(failedAt[index]);
            const error = yield* service.predict(predictInput(), client).pipe(Effect.flip);
            expect(error).toMatchObject({ reason: "key_refused", retryAt });
            expect(fx.streamCalls).toHaveLength(index + 1);

            const early = yield* service.predict(predictInput(), client).pipe(Effect.flip);
            expect(early).toMatchObject({ reason: "key_refused", retryAt, message: error.message });
            expect(fx.streamCalls).toHaveLength(index + 1);

            yield* TestClock.adjust(Duration.millis(retryAt - failedAt[index]! - 1));
            const justBefore = yield* service.predict(predictInput(), client).pipe(Effect.flip);
            expect(justBefore).toMatchObject({ reason: "key_refused", retryAt });
            expect(fx.streamCalls).toHaveLength(index + 1);

            yield* TestClock.adjust(1);
          }
        }),
      {
        setup: (fx) => {
          fx.fallback = [{ fail: refused() }];
        },
      },
    ),
  );

  it.effect(
    "status shows the failure, and retryNow ends the backoff so the next call asks upstream",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            yield* service.predict(predictInput(), client).pipe(Effect.flip);
            expect((yield* service.status({})).failure).toMatchObject({
              reason: "key_refused",
              retryAt: 5_000,
            });
            expect(fx.streamCalls).toHaveLength(1);

            const cleared = yield* service.status({ retryNow: true });
            expect(cleared.failure).toBeNull();

            const again = yield* service.predict(predictInput(), client).pipe(Effect.flip);
            expect(fx.streamCalls).toHaveLength(2);
            // The streak restarted: a first failure again, so 5 s and not 10 s.
            expect(again.retryAt).toBe(5_000);
          }),
        {
          setup: (fx) => {
            fx.fallback = [{ fail: refused() }];
          },
        },
      ),
  );

  it.effect(
    "status, shared with every reader of the server, never repeats the provider's words",
    () =>
      session(
        ({ service, client }) =>
          Effect.gen(function* () {
            const error = yield* service.predict(predictInput(), client).pipe(Effect.flip);
            expect(error.message).toBe("upstream said key_refused");
            const failure = (yield* service.status({})).failure;
            expect(failure?.reason).toBe("key_refused");
            expect(failure?.message).not.toContain("upstream said");
          }),
        {
          setup: (fx) => {
            fx.fallback = [{ fail: refused() }];
          },
        },
      ),
  );

  it.effect("a success clears the failure and the next failure starts over at 5 s", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          yield* service.predict(predictInput(), client).pipe(Effect.flip);
          yield* TestClock.adjust(5_000);

          const ok = yield* service.predict(predictInput(), client);
          expect(ok.edits.length).toBeGreaterThan(0);
          expect((yield* service.status({})).failure).toBeNull();

          fx.scripts.push([{ fail: refused() }]);
          const next = yield* service.predict(predictInput(), client).pipe(Effect.flip);
          // 5 s after now (5 000), not 10 s: the earlier streak ended.
          expect(next.retryAt).toBe(10_000);
        }),
      {
        setup: (fx) => {
          fx.scripts.push([{ fail: refused() }], [EDIT_TOTAL]);
        },
      },
    ),
  );

  it.effect.each([
    { failure: "key_refused", reason: "key_refused", retryAt: 5_000 },
    { failure: "rate_limited", reason: "rate_limited", retryAt: 5_000 },
    { failure: "not_found", reason: "model_gone", retryAt: 5_000 },
    { failure: "unreachable", reason: "unreachable", retryAt: 5_000 },
    { failure: "timeout", reason: "unreachable", retryAt: 5_000 },
    { failure: "http", reason: "failed", retryAt: undefined },
    { failure: "bad_reply", reason: "failed", retryAt: undefined },
  ] as const)("maps a $failure upstream failure to $reason", ({ failure, reason, retryAt }) =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const error = yield* service.predict(predictInput(), client).pipe(Effect.flip);
          expect(error.reason).toBe(reason);
          expect(error.retryAt).toBe(retryAt);

          yield* service.predict(predictInput(), client).pipe(Effect.flip);
          // A backed-off reason asks nothing more; a plain failure is not a backoff.
          expect(fx.streamCalls).toHaveLength(retryAt === undefined ? 2 : 1);
        }),
      {
        setup: (fx) => {
          fx.fallback = [{ fail: refused(failure) }];
        },
      },
    ),
  );

  it.effect("gives up on an upstream that never answers after 8 s, as unreachable", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          yield* TestClock.adjust("8 seconds");
          const error = yield* Fiber.join(fiber).pipe(Effect.flip);

          expect(error.reason).toBe("unreachable");
          expect(error.message).toContain("Router");
          expect(error.retryAt).toBe(13_000);
          expect(fx.finalized).toBe(1);
        }),
      {
        setup: (fx) => {
          fx.fallback = [{ hang: true }];
        },
      },
    ),
  );
});

describe("EditPrediction: concurrent and interrupted predictions", () => {
  it.effect("interrupting a prediction interrupts its stream and frees its slot", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          const second = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          expect(fx.finalized).toBe(0);

          yield* Fiber.interrupt(first);
          expect(fx.finalized).toBe(1);

          // The slot came back: with it still held, this third call would be "busy".
          const third = yield* service.predict(predictInput(), client);
          expect(third.edits.length).toBeGreaterThan(0);
          expect(fx.streamCalls).toHaveLength(3);

          yield* Fiber.interrupt(second);
          expect(fx.finalized).toBe(3);
        }),
      {
        setup: (fx) => {
          fx.scripts.push([{ hang: true }], [{ hang: true }], [EDIT_TOTAL]);
        },
      },
    ),
  );

  it.effect("a third prediction for one document is busy, another document is not", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          const second = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);

          const busy = yield* service.predict(predictInput(), client).pipe(Effect.flip);
          expect(busy.reason).toBe("busy");
          expect(busy.retryAt).toBeUndefined();
          expect(fx.streamCalls).toHaveLength(2);

          const elsewhere = yield* service.predict(predictInput({ document: OTHER }), client);
          expect(elsewhere.edits.length).toBeGreaterThan(0);

          yield* Fiber.interrupt(first);
          yield* Fiber.interrupt(second);
        }),
      {
        setup: (fx) => {
          fx.scripts.push([{ hang: true }], [{ hang: true }], [EDIT_TOTAL]);
        },
      },
    ),
  );
});

describe("EditPrediction: chained predictions", () => {
  it.effect(
    "predicts from the text after an earlier prediction, with no new document read or caret request",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            const first = yield* service.predict(predictInput(), client);
            expect(first.edits.length).toBeGreaterThan(0);
            expect(fx.documentTextCalls).toBe(1);
            expect(requestsFor(fx, "tsp/cursorContext")).toBe(1);

            const second = yield* service.predict(predictInput({ assume: first.id }), client);
            const afterFirst = TEXT.replace("let total = 0;", "let total = 10;");
            expect(second.id).not.toBe(first.id);
            expect(second.revision).toBe(fileContentRevision(afterFirst));
            expect(second.revision).not.toBe(first.revision);
            expect(fx.documentTextCalls).toBe(1);
            expect(requestsFor(fx, "tsp/cursorContext")).toBe(1);

            const third = yield* service.predict(predictInput({ assume: second.id }), client);
            expect(third.edits.length).toBeGreaterThan(0);

            const [one, two, three] = fx.streamCalls.map(promptOf);
            expect(one).toContain("let total = 0");
            expect(one).not.toContain("let total = 10");
            // The caret mark sits inside the line, so the lines are matched without their semicolon.
            expect(two).toContain("let total = 10");
            expect(two).not.toContain("let total = 0");
            expect(three).toContain("let total = 10");
            expect(three).toContain("let fee = 2;");
          }),
        {
          setup: (fx) => {
            fx.scripts.push([EDIT_TOTAL], ["=3│let fee = 2;\n"], ["=4│let sum = 0;\n"]);
          },
        },
      ),
  );

  it.effect("fails stale_document for an id it never gave, or one given for another file", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        const first = yield* service.predict(predictInput(), client);
        const calls = fx.streamCalls.length;

        const unknown = yield* service
          .predict(predictInput({ assume: "999" }), client)
          .pipe(Effect.flip);
        expect(unknown.reason).toBe("stale_document");

        const otherFile = yield* service
          .predict(predictInput({ document: OTHER, assume: first.id }), client)
          .pipe(Effect.flip);
        expect(otherFile.reason).toBe("stale_document");
        expect(fx.streamCalls).toHaveLength(calls);
      }),
    ),
  );

  it.effect("keeps only the latest eight predictions to chain from", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const ids: Array<string> = [];
          for (let index = 0; index < 9; index += 1) {
            ids.push((yield* service.predict(predictInput(), client)).id);
          }
          const calls = fx.streamCalls.length;
          const oldest = yield* service
            .predict(predictInput({ assume: ids[0]! }), client)
            .pipe(Effect.flip);
          expect(oldest.reason).toBe("stale_document");
          expect(fx.streamCalls).toHaveLength(calls);

          const newest = yield* service.predict(predictInput({ assume: ids[8]! }), client);
          expect(newest.id).not.toBe(ids[8]);
        }),
      {
        setup: (fx) => {
          fx.fallback = [EDIT_TOTAL];
        },
      },
    ),
  );
});

describe("EditPrediction: prepare", () => {
  it.effect("fetches every on-open row at once, so the slowest sets the time", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(service.prepare(prepareInput(), client));
          // Three requests wait together: the digest, the file context, one file's outline.
          yield* Queue.take(fx.started);
          yield* Queue.take(fx.started);
          yield* Queue.take(fx.started);
          yield* TestClock.adjust("1 second");
          const result = yield* Fiber.join(fiber);

          expect(result.blocks.map((block) => block.fetcher)).toEqual([
            "rules",
            "scopeChain",
            "namespace",
            "placement",
            "recentFiles",
            "recentChat",
          ]);
          expect(result.blocks.every((block) => block.ok)).toBe(true);
          expect(yield* Clock.currentTimeMillis).toBe(1_000);
          const byFetcher = Object.fromEntries(
            result.blocks.map((block) => [block.fetcher, block]),
          );
          expect(byFetcher.rules?.ms).toBe(1_000);
          expect(byFetcher.namespace?.ms).toBe(1_000);
          expect(byFetcher.recentFiles?.ms).toBe(1_000);
          expect(byFetcher.rules?.tokens).toBeGreaterThan(0);
          expect(byFetcher.recentChat?.tokens).toBe(0);
        }),
      {
        setup: (fx) => {
          fx.answers["tsp/digest"] = () =>
            slowly(fx, "digest", "1 second", { text: "DIGEST RULES" });
          fx.answers["tsp/fileContext"] = () =>
            slowly(fx, "fileContext", "1 second", { namespace: "orders", siblings: [] });
          fx.symbols = () => slowly(fx, "symbols", "1 second", { symbols: [], revision: "sym" });
        },
      },
    ),
  );

  it.effect(
    "leaves out a row that hangs past 2 s, still returns at 2 s, and asks it again next time",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(service.prepare(prepareInput(), client));
            yield* Queue.take(fx.started);
            yield* TestClock.adjust("2 seconds");
            const result = yield* Fiber.join(fiber);

            expect(yield* Clock.currentTimeMillis).toBe(2_000);
            const byFetcher = Object.fromEntries(
              result.blocks.map((block) => [block.fetcher, block]),
            );
            expect(byFetcher.rules).toEqual({ fetcher: "rules", tokens: 0, ms: 2_000, ok: false });
            expect(
              result.blocks.filter((block) => block.fetcher !== "rules").every((block) => block.ok),
            ).toBe(true);

            yield* service.predict(predictInput(), client);
            expect(promptOf(fx.streamCalls[0])).not.toContain("DIGEST RULES");

            // A row that failed is due again on the next prepare.
            fx.answers["tsp/digest"] = () => Effect.succeed({ text: "DIGEST RULES" });
            const again = yield* service.prepare(prepareInput(), client);
            expect(again.blocks.find((block) => block.fetcher === "rules")?.ok).toBe(true);
            yield* service.predict(predictInput(), client);
            expect(promptOf(fx.streamCalls[1])).toContain("DIGEST RULES");
          }),
        {
          setup: (fx) => {
            fx.answers["tsp/digest"] = () => hang(fx, "digest");
          },
        },
      ),
  );

  it.effect(
    "uses the built-in rules when the server has no tsp/digest, and the server's text when it has",
    () =>
      Effect.gen(function* () {
        yield* session(
          ({ fx, service, client }) =>
            Effect.gen(function* () {
              const result = yield* service.prepare(prepareInput(), client);
              expect(result.blocks.find((block) => block.fetcher === "rules")?.ok).toBe(true);
              yield* service.predict(predictInput(), client);
              const prompt = promptOf(fx.streamCalls[0]);
              expect(prompt).toContain(TSP_RULES_PLACEHOLDER.split("\n")[0]!);
              expect(prompt).not.toContain("DIGEST RULES");
            }),
          {
            setup: (fx) => {
              fx.answers["tsp/digest"] = undefined;
            },
          },
        );
        yield* session(({ fx, service, client }) =>
          Effect.gen(function* () {
            yield* service.prepare(prepareInput(), client);
            yield* service.predict(predictInput(), client);
            const prompt = promptOf(fx.streamCalls[0]);
            expect(prompt).toContain("DIGEST RULES");
            expect(prompt).not.toContain(TSP_RULES_PLACEHOLDER.split("\n")[0]!);
          }),
        );
      }),
  );

  it.effect("fetches a block again only when what it depends on changed", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        yield* service.prepare(prepareInput(), client);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(1);
        expect(requestsFor(fx, "tsp/digest")).toBe(1);
        expect(fx.symbolRequests).toEqual(["b.tsp"]);

        // Nothing changed: nothing is asked.
        yield* service.prepare(prepareInput(), client);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(1);
        expect(fx.symbolRequests).toEqual(["b.tsp"]);

        // A new first line refetches the placement, which reads the file context, and nothing else.
        yield* service.prepare(prepareInput({ firstLine: "/* invoices */" }), client);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(2);
        expect(requestsFor(fx, "tsp/digest")).toBe(1);
        expect(fx.symbolRequests).toEqual(["b.tsp"]);

        yield* service.predict(predictInput(), client);
        const prompt = promptOf(fx.streamCalls[0]);
        expect(prompt).toContain("line 1: /* invoices */");
        expect(prompt).not.toContain("line 1: /* orders */");

        // Another set of recent files refetches the outlines only.
        yield* service.prepare(
          prepareInput({ firstLine: "/* invoices */", recentFiles: ["c.tsp"] }),
          client,
        );
        expect(fx.symbolRequests).toEqual(["b.tsp", "c.tsp"]);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(2);
        expect(requestsFor(fx, "tsp/digest")).toBe(1);
      }),
    ),
  );

  it.effect("fetches the namespace and scope blocks again once they are older than 10 s", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        yield* service.prepare(prepareInput(), client);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(1);

        yield* TestClock.adjust("9 seconds");
        yield* service.prepare(prepareInput(), client);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(1);

        yield* TestClock.adjust("2 seconds");
        yield* service.prepare(prepareInput(), client);
        expect(requestsFor(fx, "tsp/fileContext")).toBe(2);
        expect(requestsFor(fx, "tsp/digest")).toBe(1);
      }),
    ),
  );

  it.effect(
    "puts the thread's recent messages in the next prompt, and reads them again when the thread moves",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            const withThread = prepareInput({ threadId: THREAD, chatRevision: "1" });
            yield* service.prepare(withThread, client);
            expect(fx.chatCalls).toEqual([{ threadId: THREAD, count: 4 }]);

            yield* service.predict(predictInput(), client);
            const prompt = promptOf(fx.streamCalls[0]);
            expect(prompt).toContain("user: please rename total");
            expect(prompt).toContain("assistant: done, it is renamed");
            expect(prompt.indexOf("user: please")).toBeLessThan(prompt.indexOf("assistant: done"));

            yield* service.prepare(withThread, client);
            expect(fx.chatCalls).toHaveLength(1);

            fx.chat = [{ role: "user", text: "now add a fee" }];
            yield* service.prepare({ ...withThread, chatRevision: "2" }, client);
            expect(fx.chatCalls).toHaveLength(2);
            yield* service.predict(predictInput(), client);
            const next = promptOf(fx.streamCalls[1]);
            expect(next).toContain("user: now add a fee");
            expect(next).not.toContain("please rename total");
          }),
        {
          setup: (fx) => {
            fx.chat = [
              { role: "user", text: "please rename total" },
              { role: "assistant", text: "done, it is renamed" },
            ];
          },
        },
      ),
  );

  it.effect("reads no thread when the panel has none", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        yield* service.prepare(prepareInput(), client);
        expect(fx.chatCalls).toEqual([]);
      }),
    ),
  );
});

describe("EditPrediction: the caret's context", () => {
  it.effect("is in the prompt when it answers within 40 ms", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const result = yield* service.predict(predictInput(), client);
          expect(promptOf(fx.streamCalls[0])).toContain("the caret is in: a record body");
          expect(promptOf(fx.streamCalls[0])).toContain("inside record Order");
          expect(result.timing.contextMs).toBe(0);
        }),
      {
        setup: (fx) => {
          fx.answers["tsp/cursorContext"] = () =>
            Effect.succeed({
              position: "a record body",
              enclosing: [{ kind: "record", name: "Order" }],
            });
        },
      },
    ),
  );

  it.effect("is left out, not waited for, when it takes longer than 40 ms", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          yield* TestClock.adjust("40 millis");
          const result = yield* Fiber.join(fiber);

          expect(promptOf(fx.streamCalls[0])).not.toContain("a record body");
          expect(result.timing.contextMs).toBe(40);
          expect(result.edits.length).toBeGreaterThan(0);
        }),
      {
        setup: (fx) => {
          fx.answers["tsp/cursorContext"] = () =>
            slowly(fx, "cursor", "100 millis", { position: "a record body" });
          fx.fallback = [EDIT_TOTAL];
        },
      },
    ),
  );

  it.effect("is left out when the server fails it", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const result = yield* service.predict(predictInput(), client);
          expect(result.edits.length).toBeGreaterThan(0);
          expect(promptOf(fx.streamCalls[0])).not.toContain("the caret is in");
        }),
      {
        setup: (fx) => {
          fx.answers["tsp/cursorContext"] = () =>
            Effect.fail(new CodeIntelError({ reason: "server_failed", message: "no" }));
          fx.fallback = [EDIT_TOTAL];
        },
      },
    ),
  );
});

describe("EditPrediction: status", () => {
  it.effect("names the generator and the fixed default model, listing nothing", () =>
    session(
      ({ service }) =>
        Effect.gen(function* () {
          const status = yield* service.status({});
          expect(status).toEqual({
            enabled: true,
            include: ["**/*.tsp"],
            generator: { id: ROUTER, label: "Router" },
            model: null,
            defaultModel: "gpt-6.3-astra",
            latency: [],
            failure: null,
          });
        }),
      {
        tabCompletion: { model: "" },
        setup: (fx) => {
          fx.models = [];
        },
      },
    ),
  );

  it.effect("lists each model's p50, p95 and count after predictions", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        for (const ms of [300, 100, 200]) {
          fx.scripts.push([{ sleep: ms }, EDIT_TOTAL]);
          const fiber = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          yield* TestClock.adjust(Duration.millis(ms));
          expect((yield* Fiber.join(fiber)).timing.totalMs).toBe(ms);
        }
        expect((yield* service.status({})).latency).toEqual([
          { model: "gpt-6-luna", p50Ms: 200, p95Ms: 300, count: 3 },
        ]);
      }),
    ),
  );
});

describe("EditPrediction: racing a second model", () => {
  const RACE = { model: "gpt-6.3-astra", raceWith: "claude-haiku-5-5" };

  it.effect("asks both at once, answers with the first clean reply and aborts the other", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          yield* Queue.take(fx.started);
          const busy = yield* service.predict(predictInput(), client).pipe(Effect.flip);
          expect(busy.reason).toBe("busy");
          yield* TestClock.adjust("1 second");
          const result = yield* Fiber.join(fiber);

          expect(fx.streamCalls.map((call) => call.model).toSorted()).toEqual([
            "claude-haiku-5-5",
            "gpt-6.3-astra",
          ]);
          // Each model is asked the way its own profile says.
          expect(fx.streamCalls.find((call) => call.model === "gpt-6.3-astra")?.params).toEqual({
            reasoning_effort: "none",
          });
          expect(fx.streamCalls.find((call) => call.model === "claude-haiku-5-5")?.params).toEqual({
            reasoning_effort: "none",
          });
          expect(result.edits.length).toBeGreaterThan(0);
          // The loser's stream was interrupted, not left running.
          expect(fx.finalized).toBe(2);
          expect((yield* service.status({})).latency).toEqual([
            { model: "claude-haiku-5-5", p50Ms: 1000, p95Ms: 1000, count: 1 },
          ]);
        }),
      {
        tabCompletion: RACE,
        setup: (fx) => {
          fx.byModel["gpt-6.3-astra"] = [{ hang: true }];
          fx.byModel["claude-haiku-5-5"] = [{ sleep: "1 second" }, EDIT_TOTAL];
        },
      },
    ),
  );

  it.effect("drops a reply that broke the format for a slower clean one", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(service.predict(predictInput(), client));
          yield* Queue.take(fx.started);
          yield* TestClock.adjust("1 second");
          const result = yield* Fiber.join(fiber);

          expect(result.edits.length).toBeGreaterThan(0);
          expect((yield* service.status({})).latency.map((entry) => entry.model)).toEqual([
            "claude-haiku-5-5",
          ]);
        }),
      {
        tabCompletion: RACE,
        setup: (fx) => {
          fx.byModel["gpt-6.3-astra"] = ["Here is the edit you asked for\n"];
          fx.byModel["claude-haiku-5-5"] = [{ sleep: "1 second" }, EDIT_TOTAL];
        },
      },
    ),
  );

  it.effect("fails as failed, with no backoff, when every reply broke the format", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const error = yield* service.predict(predictInput(), client).pipe(Effect.flip);
          expect(error.reason).toBe("failed");
          expect(error.retryAt).toBeUndefined();

          fx.byModel = {};
          fx.fallback = [EDIT_TOTAL];
          expect((yield* service.predict(predictInput(), client)).edits.length).toBeGreaterThan(0);
        }),
      {
        tabCompletion: RACE,
        setup: (fx) => {
          fx.byModel["gpt-6.3-astra"] = ["prose\n"];
          fx.byModel["claude-haiku-5-5"] = ["=999│outside the window\n"];
        },
      },
    ),
  );

  it.effect("answers with the fast model when the other is refused", () =>
    session(
      ({ service, client }) =>
        Effect.gen(function* () {
          const result = yield* service.predict(predictInput(), client);
          expect(result.edits.length).toBeGreaterThan(0);
        }),
      {
        tabCompletion: RACE,
        setup: (fx) => {
          fx.byModel["gpt-6.3-astra"] = [{ fail: refused() }];
          fx.byModel["claude-haiku-5-5"] = [EDIT_TOTAL];
        },
      },
    ),
  );

  it.effect("asks one model when raceWith is empty or the same model", () =>
    Effect.gen(function* () {
      for (const raceWith of ["", "gpt-6.3-astra"]) {
        yield* session(
          ({ fx, service, client }) =>
            Effect.gen(function* () {
              yield* service.predict(predictInput(), client);
              expect(fx.streamCalls.map((call) => call.model)).toEqual(["gpt-6.3-astra"]);
            }),
          {
            tabCompletion: { model: "gpt-6.3-astra", raceWith },
            setup: (fx) => {
              fx.fallback = [EDIT_TOTAL];
            },
          },
        );
      }
    }),
  );

  it.effect("alone, keeps the edits read before a broken line", () =>
    session(
      ({ service, client }) =>
        Effect.gen(function* () {
          const result = yield* service.predict(predictInput(), client);
          expect(result.edits.length).toBeGreaterThan(0);
        }),
      {
        setup: (fx) => {
          fx.fallback = [EDIT_TOTAL, "and that is all\n"];
        },
      },
    ),
  );
});

describe("EditPrediction: a composer block", () => {
  const BLOCK: CodeDocument = { cwd: "/repo", path: "composer-1.tsp", scratch: true };

  it.effect(
    "asks for the caret's section, leaves out the first section's namespace, and ignores include",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            yield* service.prepare(prepareInput({ document: BLOCK }), client);
            yield* service.predict(predictInput({ document: BLOCK }), client);

            const prompt = promptOf(fx.streamCalls[0]);
            expect(prompt).toContain("The section at the caret");
            expect(prompt).toContain("lines 1-5: marker src/shop/pay.tsp shop.payments");
            expect(prompt).not.toContain("This namespace");
            const sectionAsks = fx.sectionAsks.filter((params) => params.position !== undefined);
            expect(sectionAsks).toEqual([{ position: CARET }]);
          }),
        {
          // A pattern no block name matches: a block is never a workspace file.
          tabCompletion: { include: ["src/**/*.tsp"] },
          setup: (fx) => {
            fx.answers["tsp/fileContext"] = (input) =>
              Effect.sync(() => {
                fx.sectionAsks.push(input.params);
                return {
                  namespace: "shop.payments",
                  siblings: [],
                  sections: [
                    {
                      range: { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } },
                      placement: {
                        source: "marker",
                        path: "src/shop/pay.tsp",
                        namespace: "shop.payments",
                      },
                    },
                  ],
                };
              });
            fx.fallback = [EDIT_TOTAL];
          },
        },
      ),
  );

  it.effect(
    "asks for no section on a chained prediction, which describes text not yet written",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            const first = yield* service.predict(predictInput({ document: BLOCK }), client);
            yield* service.predict(predictInput({ document: BLOCK, assume: first.id }), client);
            expect(fx.sectionAsks.filter((params) => params.position !== undefined)).toHaveLength(
              1,
            );
          }),
        {
          setup: (fx) => {
            fx.answers["tsp/fileContext"] = (input) =>
              Effect.sync(() => {
                fx.sectionAsks.push(input.params);
                return { namespace: "shop", siblings: [] };
              });
            fx.scripts.push([EDIT_TOTAL], ["=3│let fee = 2;\n"]);
          },
        },
      ),
  );

  it.effect("keeps a block's secret-shaped name off the model", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(
          service.predict(predictInput({ document: { ...BLOCK, path: ".env.tsp" } }), client),
        );
        expect(failure.reason).toBe("off");
        expect(fx.streamCalls).toHaveLength(0);
      }),
    ),
  );
});

describe("EditPrediction: placing a scope comment", () => {
  const REFUNDS = { path: "src/shop/refunds.tsp", namespace: "shop.refunds" };
  const RETURNS = { path: "src/shop/returns.tsp", namespace: "shop.returns" };
  const ask = (comment = "where refunds are handled", candidates = [REFUNDS, RETURNS]) => ({
    cwd: "/repo",
    comment,
    candidates,
  });

  it.effect("asks the fixed model with no reasoning, with outlines and the thread's chat", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const result = yield* service.resolveScope({ ...ask(), threadId: THREAD }, client);

          expect(result).toEqual({ chosen: REFUNDS });
          expect(fx.streamCalls).toHaveLength(1);
          const [call] = fx.streamCalls;
          expect(call?.model).toBe("gpt-6.3-astra");
          expect(call?.params).toEqual({ reasoning_effort: "none" });
          expect(call?.user).toContain("Comment: where refunds are handled");
          expect(call?.user).toContain(
            "1. src/shop/refunds.tsp (namespace shop.refunds)\n   function refund",
          );
          expect(call?.user).toContain("user: fix refunds");
          expect(fx.symbolRequests.toSorted()).toEqual([REFUNDS.path, RETURNS.path]);
          expect(fx.chatCalls).toEqual([{ threadId: THREAD, count: 4 }]);
        }),
      {
        // The tab model the user chose does not change the resolver's.
        tabCompletion: { model: "gpt-6-luna" },
        setup: (fx) => {
          fx.fallback = ["1"];
          fx.chat = [{ role: "user", text: "fix refunds" }];
          fx.symbols = (path) =>
            Effect.succeed({
              symbols:
                path === REFUNDS.path
                  ? [
                      {
                        name: "refund",
                        kind: "function",
                        range: {
                          start: { line: 0, character: 0 },
                          end: { line: 0, character: 1 },
                        },
                        selectionRange: {
                          start: { line: 0, character: 0 },
                          end: { line: 0, character: 1 },
                        },
                        children: [],
                      },
                    ]
                  : [],
              revision: "sym",
            });
        },
      },
    ),
  );

  it.effect("calls no model while tab completion is off", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(service.resolveScope(ask(), client));

          expect(error.reason).toBe("off");
          expect(fx.streamCalls).toEqual([]);
          expect(fx.symbolRequests).toEqual([]);
        }),
      { tabCompletion: { enabled: false } },
    ),
  );

  it.effect("takes a lone candidate, and has no place with no valid one, without a call", () =>
    session(({ fx, service, client }) =>
      Effect.gen(function* () {
        expect(yield* service.resolveScope(ask("x", [REFUNDS]), client)).toEqual({
          chosen: REFUNDS,
        });
        expect(
          yield* service.resolveScope(
            ask("x", [{ path: "config/secrets/a.tsp", namespace: "a" }]),
            client,
          ),
        ).toEqual({ chosen: null });
        expect(fx.streamCalls).toEqual([]);
      }),
    ),
  );

  it.effect("refuses a reply that names no listed place, and asks again next time", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const unlisted = yield* Effect.flip(service.resolveScope(ask(), client));
          const outside = yield* Effect.flip(service.resolveScope(ask(), client));
          const answered = yield* service.resolveScope(ask(), client);

          expect(unlisted.reason).toBe("failed");
          expect(outside.reason).toBe("failed");
          expect(answered).toEqual({ chosen: RETURNS });
          expect(fx.streamCalls).toHaveLength(3);
        }),
      { setup: (fx) => fx.scripts.push(["3"], ["src/shop/fees.tsp"], ["2"]) },
    ),
  );

  it.effect("answers a comment asked again from memory, the candidates in any order", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const [first, second] = yield* Effect.all(
            [service.resolveScope(ask(), client), service.resolveScope(ask(), client)],
            { concurrency: "unbounded" },
          );
          const reordered = yield* service.resolveScope(
            ask("where  refunds are handled", [RETURNS, REFUNDS]),
            client,
          );
          const none = yield* service.resolveScope(ask("just a note"), client);
          const noneAgain = yield* service.resolveScope(ask("just a note"), client);

          expect([first, second, reordered]).toEqual(
            Array.from({ length: 3 }, () => ({ chosen: REFUNDS })),
          );
          expect([none, noneAgain]).toEqual([{ chosen: null }, { chosen: null }]);
          expect(fx.streamCalls).toHaveLength(2);
        }),
      { setup: (fx) => fx.scripts.push(["1"], ["none"]) },
    ),
  );

  it.effect("runs at most four model calls at once for one connection", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const run = yield* Effect.all(
            Array.from({ length: 6 }, (_, index) =>
              service.resolveScope(ask(`comment ${index}`), client),
            ),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          for (let index = 0; index < 4; index += 1) yield* Queue.take(fx.started);
          yield* Effect.yieldNow;
          expect(fx.streamCalls).toHaveLength(4);

          yield* TestClock.adjust("500 millis");
          for (let index = 0; index < 2; index += 1) yield* Queue.take(fx.started);
          expect(fx.streamCalls).toHaveLength(6);
          yield* TestClock.adjust("500 millis");

          expect(yield* Fiber.join(run)).toEqual(
            Array.from({ length: 6 }, () => ({ chosen: RETURNS })),
          );
        }),
      { setup: (fx) => (fx.fallback = [{ sleep: "500 millis" }, "2"]) },
    ),
  );

  it.effect("counts the 4 s from the model call, not from the wait for a permit", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const run = yield* Effect.all(
            Array.from({ length: 5 }, (_, index) =>
              service.resolveScope(ask(`comment ${index}`), client),
            ),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          for (let index = 0; index < 4; index += 1) yield* Queue.take(fx.started);
          yield* TestClock.adjust("3 seconds");
          yield* Queue.take(fx.started);
          yield* TestClock.adjust("3 seconds");

          expect(yield* Fiber.join(run)).toEqual(
            Array.from({ length: 5 }, () => ({ chosen: RETURNS })),
          );
        }),
      { setup: (fx) => (fx.fallback = [{ sleep: "3 seconds" }, "2"]) },
    ),
  );

  it.effect(
    "gives up on a model call after 4 s as failed, with no backoff, so the next still asks",
    () =>
      session(
        ({ fx, service, client }) =>
          Effect.gen(function* () {
            const slow = yield* Effect.flip(service.resolveScope(ask(), client)).pipe(
              Effect.forkChild,
            );
            yield* Queue.take(fx.started);
            yield* TestClock.adjust("4 seconds");
            const error = yield* Fiber.join(slow);
            const next = yield* service.resolveScope(ask("another comment"), client);

            expect(error).toMatchObject({
              reason: "failed",
              message: "The place lookup took too long.",
            });
            expect(next).toEqual({ chosen: REFUNDS });
            expect(fx.streamCalls).toHaveLength(2);
          }),
        { setup: (fx) => fx.scripts.push([{ hang: true }], ["1"]) },
      ),
  );

  it.effect("shares the model API's backoff with predictions", () =>
    session(
      ({ fx, service, client }) =>
        Effect.gen(function* () {
          const broken = yield* Effect.flip(service.resolveScope(ask(), client));
          const held = yield* Effect.flip(service.resolveScope(ask("another comment"), client));

          expect(broken.reason).toBe("key_refused");
          expect(held.reason).toBe("key_refused");
          expect(fx.streamCalls).toHaveLength(1);
        }),
      { setup: (fx) => fx.scripts.push([{ fail: refused() }]) },
    ),
  );
});
