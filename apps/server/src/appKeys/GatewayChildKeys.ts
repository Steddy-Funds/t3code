import { ForwardCompatibleArray } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  GATEWAY_KEY,
  type GatewayBudgetAccess,
  gatewayBudgetsUrl,
} from "../gatewayBudget/GatewayBudgetClient.ts";

const ANSWER_TIMEOUT = "5 seconds";

const Count = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));
const CountOrNone = Count.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));

const ChildKey = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  used_usd: Count,
  calls: Count,
  tokens: Schema.Struct({
    input: CountOrNone,
    cached_input: CountOrNone,
    cache_write_5m: CountOrNone,
    cache_write_1h: CountOrNone,
    output: CountOrNone,
  }),
  unpriced_models: Schema.NullOr(Schema.Array(Schema.String)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  counting_since: Schema.DateTimeUtcFromString,
});
export type ChildKey = typeof ChildKey.Type;

const ChildKeysAnswer = Schema.Struct({
  next: Schema.String,
  parent: Schema.Struct({ used_usd_today: Count }),
  keys: ForwardCompatibleArray(ChildKey),
});
export type ChildKeysAnswer = typeof ChildKeysAnswer.Type;

const PutAnswer = Schema.Struct({ id: Schema.String, used_usd: Count });

const decodeKeys = Schema.decodeUnknownEffect(ChildKeysAnswer);
const isListOfKeys = Schema.is(Schema.Struct({ keys: Schema.Array(Schema.Unknown) }));
const countKeys = (body: unknown) => (isListOfKeys(body) ? body.keys.length : 0);
const decodePut = Schema.decodeUnknownEffect(PutAnswer);

const failureMessages = {
  no_child_keys: "The gateway takes no keys for apps here.",
  conflict: "The gateway knows this app key with another secret.",
  unreachable: "The gateway did not answer.",
} as const;

export class ChildKeysUnavailableError extends Schema.TaggedError<ChildKeysUnavailableError>()(
  "ChildKeysUnavailableError",
  { reason: Schema.Literals(["no_child_keys", "conflict", "unreachable"]) },
) {
  override get message(): string {
    return failureMessages[this.reason];
  }
}

export interface ChildKeyTerms {
  readonly capUsd: number | null;
  readonly expiresAt: DateTime.Utc;
  readonly ended: boolean;
}

export class GatewayChildKeys extends Context.Service<
  GatewayChildKeys,
  {
    readonly list: (
      parent: GatewayBudgetAccess,
      after: string | undefined,
    ) => Effect.Effect<ChildKeysAnswer, ChildKeysUnavailableError>;
    readonly put: (
      parent: GatewayBudgetAccess,
      child: {
        readonly id: string;
        readonly keySha256: string;
        readonly label: string;
        readonly terms: ChildKeyTerms;
      },
    ) => Effect.Effect<{ readonly usedUsd: number }, ChildKeysUnavailableError>;
  }
>()("t3/appKeys/GatewayChildKeys") {}

const unavailable = (reason: ChildKeysUnavailableError["reason"]) =>
  new ChildKeysUnavailableError({ reason });

const statusFailure = (status: number) => {
  if (status === 409) return unavailable("conflict");
  return unavailable(status >= 500 || status === 429 ? "unreachable" : "no_child_keys");
};

const encodeTime = Schema.encodeSync(Schema.DateTimeUtcFromString);

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const ask = Effect.fnUntraced(function* (
    parent: GatewayBudgetAccess,
    request: (keysUrl: string) => HttpClientRequest.HttpClientRequest,
  ) {
    const budgetsUrl = gatewayBudgetsUrl(parent.url);
    const key = Redacted.value(parent.key).trim();
    if (Option.isNone(budgetsUrl) || !GATEWAY_KEY.test(key))
      return yield* unavailable("no_child_keys");
    return yield* HttpClient.withScope(httpClient)
      .execute(request(`${budgetsUrl.value}/keys`).pipe(HttpClientRequest.bearerToken(key)))
      .pipe(
        Effect.mapError(() => unavailable("unreachable")),
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? Effect.mapError(response.json, () => unavailable("no_child_keys"))
            : Effect.fail(statusFailure(response.status)),
        ),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.withTracerEnabled(false),
        Effect.timeoutOrElse({
          duration: ANSWER_TIMEOUT,
          orElse: () => Effect.fail(unavailable("unreachable")),
        }),
      );
  });

  return GatewayChildKeys.of({
    list: Effect.fn("GatewayChildKeys.list")(function* (parent, after) {
      const query = after === undefined ? "" : `?${new URLSearchParams({ after })}`;
      const body = yield* ask(parent, (url) => HttpClientRequest.get(`${url}${query}`));
      const answer = yield* decodeKeys(body).pipe(
        Effect.mapError(() => unavailable("no_child_keys")),
      );
      const unreadable = countKeys(body) - answer.keys.length;
      if (unreadable > 0) yield* Effect.logWarning("app-keys.unreadable-keys", { unreadable });
      return answer;
    }),
    put: Effect.fn("GatewayChildKeys.put")(function* (parent, { id, keySha256, label, terms }) {
      const body = yield* ask(parent, (url) =>
        HttpClientRequest.put(`${url}/${id}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            key_sha256: keySha256,
            label,
            cap_usd: terms.capUsd,
            expires_at: encodeTime(terms.expiresAt),
            ended: terms.ended,
          }),
        ),
      );
      const answer = yield* decodePut(body).pipe(
        Effect.mapError(() => unavailable("no_child_keys")),
      );
      if (answer.id !== id) return yield* unavailable("no_child_keys");
      return { usedUsd: answer.used_usd };
    }),
  });
});

export const layer = Layer.effect(GatewayChildKeys, make);
