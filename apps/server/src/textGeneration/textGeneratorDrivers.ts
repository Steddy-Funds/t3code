import type { TextGeneratorKind, TextGeneratorModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** What went wrong, for callers that react to the kind of failure rather than show it. */
export const TextGeneratorFailure = Schema.Literals([
  "unreachable",
  "key_refused",
  "rate_limited",
  "not_found",
  "http",
  "bad_reply",
  "timeout",
]);
export type TextGeneratorFailure = typeof TextGeneratorFailure.Type;

/** Why a model API call failed, worded for the person who configured it. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  {
    detail: Schema.String,
    failure: Schema.optional(TextGeneratorFailure),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** One streamed call: a system prompt kept apart so a provider can cache it as a prefix. */
export interface TextGeneratorStreamRequest {
  readonly model: string;
  readonly system: string;
  readonly user: string;
  readonly maxOutputTokens: number;
  /** Body fields a model needs beyond the common ones, such as `reasoning_effort`. */
  readonly params: Readonly<Record<string, unknown>>;
}

export type TextGeneratorChunk =
  | { readonly _tag: "text"; readonly text: string }
  | {
      readonly _tag: "usage";
      readonly promptTokens: number;
      readonly cachedTokens: number;
      readonly completionTokens: number;
    };

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
  /** Text as it arrives. Ending or interrupting the stream aborts the HTTP request. */
  readonly stream: (
    connection: TextGeneratorConnection,
    request: TextGeneratorStreamRequest,
  ) => Stream.Stream<TextGeneratorChunk, TextGeneratorRequestError, HttpClient.HttpClient>;
}

const GENERATE_TIMEOUT = "2 minutes";
const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;
const MAX_ERROR_DETAIL_LENGTH = 300;

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const trimmed = message?.trim();
  const end =
    (trimmed?.codePointAt(MAX_ERROR_DETAIL_LENGTH - 1) ?? 0) > 0xffff
      ? MAX_ERROR_DETAIL_LENGTH - 1
      : MAX_ERROR_DETAIL_LENGTH;
  const detail = trimmed?.slice(0, end);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

const failureForStatus = (status: number): TextGeneratorFailure =>
  status === 401 || status === 403
    ? "key_refused"
    : status === 404
      ? "not_found"
      : status === 429
        ? "rate_limited"
        : // A gateway that can't reach its upstream: the API is down, not this request.
          status === 502 || status === 503 || status === 504
          ? "unreachable"
          : "http";

const endpoint = (connection: TextGeneratorConnection, path: string) => {
  const url = new URL(connection.baseUrl);
  // The settings schema accepts a trailing empty "?" or "#"; drop them so the path lands in the pathname.
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url.toString();
};

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** An error the API sends inside a 200 stream: OpenAI's `{error}`, Anthropic's `{type: "error", error}`. */
const StreamError = Schema.Struct({
  error: Schema.Struct({
    type: Schema.optional(Schema.NullOr(Schema.String)),
    code: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
    message: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const decodeStreamError = Schema.decodeUnknownOption(StreamError);

const streamErrorFailure = (label: string, error: (typeof StreamError.Type)["error"]) => {
  const kind = `${error.type ?? ""} ${error.code ?? ""}`.toLowerCase();
  const failure: TextGeneratorFailure = /rate|429/.test(kind)
    ? "rate_limited"
    : /auth|permission|401|403/.test(kind)
      ? "key_refused"
      : /overload|unavailable|timeout|5\d\d/.test(kind)
        ? "unreachable"
        : "http";
  return new TextGeneratorRequestError({
    detail: `${label} stopped with an error${error.message ? `: ${error.message.trim().slice(0, 300)}` : "."}`,
    failure,
  });
};
const isTextGeneratorRequestError = Schema.is(TextGeneratorRequestError);

const unreachable = (label: string) => (cause: unknown) =>
  new TextGeneratorRequestError({
    detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
    failure: "unreachable",
    cause,
  });

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const http = yield* HttpClient.HttpClient;
  const response: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(unreachable(label)),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  if (response.status < 200 || response.status >= 300) {
    const message = decodeApiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message : undefined,
    );
    return yield* new TextGeneratorRequestError({
      detail: describeStatus(label, response.status, message),
      failure: failureForStatus(response.status),
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply T3 Code couldn't read.`,
          failure: "bad_reply",
          cause,
        }),
    ),
  );
});

/**
 * Sends a request answered with server-sent events and emits each event's `data` as JSON. The
 * response body stream aborts the request when it ends early or is interrupted.
 */
const streamEvents = (label: string, request: HttpClientRequest.HttpClientRequest) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const response = yield* http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.mapError(unreachable(label)),
        );
      if (response.status < 200 || response.status >= 300) {
        const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
        const message = decodeApiErrorBody(body).pipe((option) =>
          option._tag === "Some" ? option.value.error.message : undefined,
        );
        return yield* new TextGeneratorRequestError({
          detail: describeStatus(label, response.status, message),
          failure: failureForStatus(response.status),
        });
      }
      return response.stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => (line.startsWith("data:") ? line.slice(5).trim() : "")),
        Stream.filter((data) => data.length > 0),
        Stream.takeUntil((data) => data === "[DONE]", { excludeLast: true }),
        Stream.mapEffect((data) =>
          decodeJson(data).pipe(
            Effect.mapError(
              (cause) =>
                new TextGeneratorRequestError({
                  detail: `${label} returned a reply T3 Code couldn't read.`,
                  failure: "bad_reply",
                  cause,
                }),
            ),
          ),
        ),
        Stream.mapEffect((event) => {
          const error = decodeStreamError(event);
          return error._tag === "None"
            ? Effect.succeed(event)
            : Effect.fail(streamErrorFailure(label, error.value.error));
        }),
        Stream.mapError((error) =>
          isTextGeneratorRequestError(error) ? error : unreachable(label)(error),
        ),
      );
    }),
  );

const withTimeout =
  (label: string, duration: typeof GENERATE_TIMEOUT | typeof LIST_MODELS_TIMEOUT) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorRequestError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} took too long to respond.`,
              failure: "timeout",
            }),
          ),
      }),
    );

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
});
const OpenAIStreamEvent = Schema.Struct({
  choices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        delta: Schema.optional(
          Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
        ),
      }),
    ),
  ),
  usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        prompt_tokens: Schema.optional(Schema.Number),
        completion_tokens: Schema.optional(Schema.Number),
        prompt_tokens_details: Schema.optional(
          Schema.NullOr(Schema.Struct({ cached_tokens: Schema.optional(Schema.Number) })),
        ),
      }),
    ),
  ),
});
const decodeOpenAIStreamEvent = Schema.decodeUnknownOption(OpenAIStreamEvent);

const openAIChunks = (data: unknown): ReadonlyArray<TextGeneratorChunk> => {
  const event = decodeOpenAIStreamEvent(data);
  if (event._tag === "None") return [];
  const chunks: Array<TextGeneratorChunk> = [];
  const text = event.value.choices?.[0]?.delta?.content;
  if (text) chunks.push({ _tag: "text", text });
  const usage = event.value.usage;
  if (usage) {
    chunks.push({
      _tag: "usage",
      promptTokens: usage.prompt_tokens ?? 0,
      cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
      completionTokens: usage.completion_tokens ?? 0,
    });
  }
  return chunks;
};

const OpenAIModelList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.String) })),
});

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt) => {
    const { label } = connection;
    let request = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
      HttpClientRequest.bodyJsonUnsafe({ model, messages: [{ role: "user", content: prompt }] }),
    );
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, ChatCompletion).pipe(
      Effect.flatMap((completion) => {
        const choice = completion.choices[0];
        const text = choice?.message.content?.trim();
        if (choice?.finish_reason === "length") {
          return Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} reached its output limit.` }),
          );
        }
        return text
          ? Effect.succeed(text)
          : Effect.fail(new TextGeneratorRequestError({ detail: `${label} returned no text.` }));
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
  stream: (connection, request) => {
    let http = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        ...request.params,
        model: request.model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: request.maxOutputTokens,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.user },
        ],
      }),
    );
    if (connection.apiKey) http = HttpClientRequest.bearerToken(http, connection.apiKey);
    return streamEvents(connection.label, http).pipe(
      Stream.map(openAIChunks),
      Stream.flattenIterable,
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, display_name: Schema.optional(Schema.String) }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const AnthropicStreamEvent = Schema.Struct({
  type: Schema.String,
  delta: Schema.optional(
    Schema.Struct({ type: Schema.optional(Schema.String), text: Schema.optional(Schema.String) }),
  ),
  message: Schema.optional(
    Schema.Struct({
      usage: Schema.optional(
        Schema.Struct({
          input_tokens: Schema.optional(Schema.Number),
          cache_read_input_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        }),
      ),
    }),
  ),
  usage: Schema.optional(Schema.Struct({ output_tokens: Schema.optional(Schema.Number) })),
});
const decodeAnthropicStreamEvent = Schema.decodeUnknownOption(AnthropicStreamEvent);

/** Anthropic reports input tokens as the stream starts and output tokens as it ends. */
const anthropicChunks = () => {
  let promptTokens = 0;
  let cachedTokens = 0;
  return (data: unknown): ReadonlyArray<TextGeneratorChunk> => {
    const event = decodeAnthropicStreamEvent(data);
    if (event._tag === "None") return [];
    const { type, delta, message, usage } = event.value;
    if (type === "message_start") {
      const cached = message?.usage?.cache_read_input_tokens ?? 0;
      cachedTokens = cached;
      promptTokens = (message?.usage?.input_tokens ?? 0) + cached;
      return [];
    }
    if (type === "content_block_delta" && delta?.type === "text_delta" && delta.text) {
      return [{ _tag: "text", text: delta.text }];
    }
    if (type === "message_delta" && usage) {
      return [
        {
          _tag: "usage",
          promptTokens,
          cachedTokens,
          completionTokens: usage.output_tokens ?? 0,
        },
      ];
    }
    return [];
  };
};

/** `reasoning_effort` is OpenAI's field; Anthropic's API refuses unknown fields. */
const anthropicParams = ({
  reasoning_effort: _openAIOnly,
  ...params
}: Readonly<Record<string, unknown>>) => params;

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt) => {
    const { label } = connection;
    const request = anthropicRequest(
      HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          model,
          max_tokens: 8192,
          messages: [{ role: "user", content: prompt }],
        }),
      ),
      connection.apiKey,
    );
    return sendJson(label, request, AnthropicMessage).pipe(
      Effect.flatMap((message) => {
        if (message.stop_reason === "max_tokens") {
          return Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} reached its output limit.` }),
          );
        }
        const text = message.content
          .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
          .join("")
          .trim();
        return text
          ? Effect.succeed(text)
          : Effect.fail(new TextGeneratorRequestError({ detail: `${label} returned no text.` }));
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const { label } = connection;
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          label,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
  stream: (connection, request) =>
    Stream.suspend(() =>
      streamEvents(
        connection.label,
        anthropicRequest(
          HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              ...anthropicParams(request.params),
              model: request.model,
              stream: true,
              max_tokens: request.maxOutputTokens,
              // The system prompt is the stable prefix: mark it so the API caches it.
              system: [
                { type: "text", text: request.system, cache_control: { type: "ephemeral" } },
              ],
              messages: [{ role: "user", content: request.user }],
            }),
          ),
          connection.apiKey,
        ),
      ).pipe(Stream.map(anthropicChunks()), Stream.flattenIterable),
    ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
