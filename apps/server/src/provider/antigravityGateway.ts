import {
  classifyProviderOutage,
  isGatewayText,
  providerWords,
} from "@t3tools/provider-core/server/outage";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const REQUEST_TIMEOUT = "10 seconds";
const RETRIES = 3;

class AntigravityGatewayError extends Schema.TaggedError<AntigravityGatewayError>()(
  "AntigravityGatewayError",
  {
    detail: Schema.String,
    transient: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

const ModelList = Schema.Struct({ models: Schema.Array(Schema.Struct({ name: Schema.String })) });
const LEVEL = /-(?:minimal|low|medium|high|xhigh|max)$/u;

const isOffered = (listed: string, model: string) => {
  const name = listed.replace(/^models\//u, "");
  return name === model || name.replace(LEVEL, "") === model;
};

const whyNotServed = Effect.fn("whyNotServed")(
  function* (address: string, key: string, model: string) {
    const http = yield* HttpClient.HttpClient;
    const answer = yield* http.execute(
      HttpClientRequest.post(
        `${address}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      ).pipe(
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.bodyJsonUnsafe({
          contents: [{ role: "user", parts: [{ text: "Hello" }] }],
          generationConfig: { maxOutputTokens: 1 },
        }),
      ),
    );
    if (answer.status < 400) return undefined;
    const words = providerWords(yield* answer.text);
    return isGatewayText(words) && classifyProviderOutage(words) ? words.text : undefined;
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.timeout(REQUEST_TIMEOUT),
  Effect.orElseSucceed(() => undefined),
);

/**
 * agy hides a gateway it cannot list models from: it falls back to a built-in list and fails on
 * the first prompt. Asking the same question first gives the real reason.
 */
export const checkAntigravityGateway = Effect.fn("checkAntigravityGateway")(
  function* (address: string, key: string, model?: string) {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http
      .execute(
        HttpClientRequest.get(`${address}/v1beta/models?pageSize=1000`).pipe(
          HttpClientRequest.bearerToken(key),
        ),
      )
      .pipe(
        // A redirect can end on a sign-in page, which answers 200 to any key.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new AntigravityGatewayError({
              detail: `Could not reach the gateway at ${address}.`,
              transient: true,
              cause,
            }),
        ),
      );
    const { status } = response;
    if (status >= 200 && status < 300) {
      if (model === undefined) return;
      const isListed = yield* HttpClientResponse.schemaBodyJson(ModelList)(response).pipe(
        Effect.map(({ models }) => models.some(({ name }) => isOffered(name, model))),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => true),
      );
      const detail = isListed ? undefined : yield* whyNotServed(address, key, model);
      if (detail === undefined) return;
      return yield* new AntigravityGatewayError({ detail, transient: false });
    }
    return yield* new AntigravityGatewayError({
      detail:
        status === 401 || status === 403
          ? `The gateway at ${address} refused the key (HTTP ${status}).`
          : `The gateway at ${address} did not list its models (HTTP ${status}).`,
      transient: status >= 500,
    });
  },
  Effect.scoped,
  Effect.retry({
    while: (error) => error.transient,
    schedule: Schedule.exponential("500 millis"),
    times: RETRIES,
  }),
);
