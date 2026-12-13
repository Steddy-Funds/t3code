// oxlint-disable effecttsgo/node-builtin-import -- a real local HTTP server proves that a cut stream aborts its request.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorChunk,
  type TextGeneratorConnection,
  type TextGeneratorRequestError,
  type TextGeneratorStreamRequest,
} from "./textGeneratorDrivers.ts";

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: unknown;
}

type Handler = (response: NodeHttp.ServerResponse, seen: Seen) => void;

/** A local HTTP server for the scope; `seen` lists each request it received, body parsed. */
const fakeUpstream = (handler: Handler) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: NodeHttp.Server;
          readonly baseUrl: string;
          readonly seen: Array<Seen>;
        }>((resolve) => {
          const seen: Array<Seen> = [];
          const server = NodeHttp.createServer((request, response) => {
            const parts: Array<Buffer> = [];
            request.on("data", (part: Buffer) => parts.push(part));
            request.on("end", () => {
              const text = Buffer.concat(parts).toString("utf8");
              const entry: Seen = {
                method: request.method,
                url: request.url,
                headers: request.headers,
                body: text === "" ? undefined : JSON.parse(text),
              };
              seen.push(entry);
              handler(response, entry);
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as NodeNet.AddressInfo;
            resolve({ server, seen, baseUrl: `http://127.0.0.1:${port}/v1` });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

const connectionTo = (baseUrl: string): TextGeneratorConnection => ({
  baseUrl,
  apiKey: "secret",
  label: "Fake API",
});

const request: TextGeneratorStreamRequest = {
  model: "gpt-6-luna",
  system: "the rules",
  user: "the code",
  maxOutputTokens: 120,
  params: { reasoning_effort: "none" },
};

const sse = (...events: ReadonlyArray<unknown>) =>
  events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");

const respondWith =
  (body: string): Handler =>
  (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(body);
  };

const collect = (
  kind: keyof typeof TEXT_GENERATOR_DRIVERS,
  baseUrl: string,
  streamRequest: TextGeneratorStreamRequest = request,
) =>
  Stream.runCollect(TEXT_GENERATOR_DRIVERS[kind].stream(connectionTo(baseUrl), streamRequest)).pipe(
    Effect.map((chunks): ReadonlyArray<TextGeneratorChunk> => chunks),
    Effect.provide(FetchHttpClient.layer),
  );

describe("openaiCompatible stream", () => {
  it.live("emits text in order, then the usage with its cached tokens", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(
        respondWith(
          sse(
            { choices: [{ delta: { content: "=2│" } }] },
            { choices: [{ delta: {} }] },
            { choices: [{ delta: { content: "x" } }] },
            {
              choices: [],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 7,
                prompt_tokens_details: { cached_tokens: 64 },
              },
            },
            "[DONE]",
          ),
        ),
      );

      expect(yield* collect("openaiCompatible", upstream.baseUrl)).toEqual([
        { _tag: "text", text: "=2│" },
        { _tag: "text", text: "x" },
        { _tag: "usage", promptTokens: 100, cachedTokens: 64, completionTokens: 7 },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("asks for a stream with the system prompt first, the profile params and the key", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(respondWith(sse("[DONE]")));

      yield* collect("openaiCompatible", upstream.baseUrl);

      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0]?.method).toBe("POST");
      expect(upstream.seen[0]?.url).toBe("/v1/chat/completions");
      expect(upstream.seen[0]?.headers.authorization).toBe("Bearer secret");
      expect(upstream.seen[0]?.body).toMatchObject({
        model: "gpt-6-luna",
        stream: true,
        max_tokens: 120,
        reasoning_effort: "none",
        messages: [
          { role: "system", content: "the rules" },
          { role: "user", content: "the code" },
        ],
      });
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { status: 401, failure: "key_refused" },
    { status: 403, failure: "key_refused" },
    { status: 404, failure: "not_found" },
    { status: 429, failure: "rate_limited" },
    { status: 500, failure: "http" },
  ] as const)("a $status answer fails the stream as $failure", ({ status, failure }) =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream((response) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "nope" } }));
      });

      const error: TextGeneratorRequestError = yield* Effect.flip(
        collect("openaiCompatible", upstream.baseUrl),
      );

      expect(error._tag).toBe("TextGeneratorRequestError");
      expect(error.failure).toBe(failure);
      expect(error.detail).toContain("Fake API");
    }).pipe(Effect.scoped),
  );

  it.live("fails as unreachable when nothing listens", () =>
    Effect.gen(function* () {
      // Closing the server leaves its port free: a connection to it is refused.
      const closed = yield* Effect.scoped(
        Effect.map(fakeUpstream(respondWith("")), (upstream) => upstream.baseUrl),
      );

      const error = yield* Effect.flip(collect("openaiCompatible", closed));

      expect(error.failure).toBe("unreachable");
    }),
  );

  it.live("fails as bad_reply on an event that is not JSON", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(respondWith(sse("not json")));

      const error = yield* Effect.flip(collect("openaiCompatible", upstream.baseUrl));

      expect(error.failure).toBe("bad_reply");
    }).pipe(Effect.scoped),
  );

  it.live("aborts the HTTP request when the consumer takes only the first chunk", () =>
    Effect.gen(function* () {
      const closedEarly = Deferred.makeUnsafe<boolean>();
      const upstream = yield* fakeUpstream((response) => {
        response.on("close", () =>
          Deferred.doneUnsafe(closedEarly, Effect.succeed(!response.writableFinished)),
        );
        response.writeHead(200, { "content-type": "text/event-stream" });
        // One event, then the upstream goes on "thinking": it never ends the reply itself.
        response.write(sse({ choices: [{ delta: { content: "a" } }] }));
      });

      const chunks = yield* Stream.runCollect(
        TEXT_GENERATOR_DRIVERS.openaiCompatible
          .stream(connectionTo(upstream.baseUrl), request)
          .pipe(Stream.take(1)),
      ).pipe(Effect.provide(FetchHttpClient.layer));

      expect(Array.from(chunks)).toEqual([{ _tag: "text", text: "a" }]);
      expect(yield* Deferred.await(closedEarly)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.live("aborts the HTTP request when the consumer is interrupted", () =>
    Effect.gen(function* () {
      const firstEventWritten = Deferred.makeUnsafe<void>();
      const closedEarly = Deferred.makeUnsafe<boolean>();
      const upstream = yield* fakeUpstream((response) => {
        response.on("close", () =>
          Deferred.doneUnsafe(closedEarly, Effect.succeed(!response.writableFinished)),
        );
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(sse({ choices: [{ delta: { content: "a" } }] }), () =>
          Deferred.doneUnsafe(firstEventWritten, Effect.void),
        );
      });
      const received = Deferred.makeUnsafe<void>();

      const consumer = yield* Effect.forkChild(
        TEXT_GENERATOR_DRIVERS.openaiCompatible
          .stream(connectionTo(upstream.baseUrl), request)
          .pipe(
            Stream.tap(() => Deferred.succeed(received, undefined)),
            Stream.runDrain,
            Effect.provide(FetchHttpClient.layer),
          ),
      );
      yield* Deferred.await(firstEventWritten);
      yield* Deferred.await(received);
      yield* Fiber.interrupt(consumer);

      expect(yield* Deferred.await(closedEarly)).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("anthropic stream", () => {
  const events = (...pairs: ReadonlyArray<readonly [string, unknown]>) =>
    pairs.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

  it.live("reads text deltas, and the usage from the start and the end of the message", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(
        respondWith(
          events(
            [
              "message_start",
              {
                type: "message_start",
                message: { usage: { input_tokens: 30, cache_read_input_tokens: 70 } },
              },
            ],
            [
              "content_block_start",
              { type: "content_block_start", content_block: { type: "text" } },
            ],
            [
              "content_block_delta",
              { type: "content_block_delta", delta: { type: "text_delta", text: "=2│" } },
            ],
            [
              "content_block_delta",
              {
                type: "content_block_delta",
                delta: { type: "input_json_delta", partial_json: "{" },
              },
            ],
            [
              "content_block_delta",
              { type: "content_block_delta", delta: { type: "text_delta", text: "x" } },
            ],
            ["message_delta", { type: "message_delta", usage: { output_tokens: 9 } }],
            ["message_stop", { type: "message_stop" }],
          ),
        ),
      );

      expect(yield* collect("anthropic", upstream.baseUrl)).toEqual([
        { _tag: "text", text: "=2│" },
        { _tag: "text", text: "x" },
        { _tag: "usage", promptTokens: 100, cachedTokens: 70, completionTokens: 9 },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("marks the system prompt for caching and sends the key its own way", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(respondWith(""));

      yield* collect("anthropic", upstream.baseUrl, { ...request, params: {} });

      expect(upstream.seen[0]?.url).toBe("/v1/messages");
      expect(upstream.seen[0]?.headers["x-api-key"]).toBe("secret");
      expect(upstream.seen[0]?.headers["anthropic-version"]).toBeDefined();
      expect(upstream.seen[0]?.body).toMatchObject({
        model: "gpt-6-luna",
        stream: true,
        max_tokens: 120,
        system: [{ type: "text", text: "the rules", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "the code" }],
      });
    }).pipe(Effect.scoped),
  );

  it.live("a 401 fails the stream as key_refused", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream((response) => {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "invalid x-api-key" } }));
      });

      const error = yield* Effect.flip(collect("anthropic", upstream.baseUrl));

      expect(error.failure).toBe("key_refused");
    }).pipe(Effect.scoped),
  );
});

describe("stream failures the API reports its own way", () => {
  it.live("a gateway that can't reach its upstream (502) is unreachable, not one bad request", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream((response) => {
        response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "bad gateway" } }));
      });

      const error = yield* Effect.flip(collect("openaiCompatible", upstream.baseUrl));

      expect(error.failure).toBe("unreachable");
    }).pipe(Effect.scoped),
  );

  it.live("an error event inside a 200 stream fails it instead of ending as an empty reply", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(
        respondWith(sse({ error: { type: "rate_limit_error", message: "slow down" } })),
      );

      const error = yield* Effect.flip(collect("openaiCompatible", upstream.baseUrl));

      expect(error.failure).toBe("rate_limited");
    }).pipe(Effect.scoped),
  );

  it.live("Anthropic's error event fails the stream too", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(
        respondWith(sse({ type: "error", error: { type: "overloaded_error", message: "busy" } })),
      );

      const error = yield* Effect.flip(collect("anthropic", upstream.baseUrl));

      expect(error.failure).toBe("unreachable");
    }).pipe(Effect.scoped),
  );

  it.live("Anthropic is never sent OpenAI's reasoning_effort", () =>
    Effect.gen(function* () {
      const upstream = yield* fakeUpstream(respondWith(sse({ type: "message_stop" })));

      yield* collect("anthropic", upstream.baseUrl, {
        ...request,
        params: { reasoning_effort: "none", top_k: 5 },
      });

      const body = upstream.seen[0]?.body as Record<string, unknown>;
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.top_k).toBe(5);
    }).pipe(Effect.scoped),
  );
});
