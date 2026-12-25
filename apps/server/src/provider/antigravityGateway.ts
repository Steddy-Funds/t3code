import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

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

/**
 * agy hides a gateway it cannot list models from: it falls back to a built-in list and fails on
 * the first prompt. Asking the same question first gives the real reason.
 */
export const checkAntigravityGateway = Effect.fn("checkAntigravityGateway")(
  function* (address: string, key: string) {
    const http = yield* HttpClient.HttpClient;
    const { status } = yield* http
      .execute(
        HttpClientRequest.get(`${address}/v1beta/models?pageSize=1`).pipe(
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
    if (status >= 200 && status < 300) return;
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
