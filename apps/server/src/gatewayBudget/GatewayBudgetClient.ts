import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  GatewayBudgetChangeAnswer,
  GatewayBudgetErrorAnswer,
  GatewayBudgetEventsPage,
  GatewayBudgetForecast,
  GatewayBudgetStatus,
  GatewayBudgetVersion,
  type GatewayBudgetChange,
  type GatewayBudgetChangeRequest,
} from "./GatewayBudgetApi.ts";

const ANSWER_TIMEOUT = "5 seconds";
const HEADER_SAFE_KEY = /^[\x21-\x7e]{1,512}$/;
const MAX_REFUSAL_MESSAGE = 500;
const MAX_REFUSAL_CODE = 64;

export interface GatewayBudgetAccess {
  readonly url: string;
  readonly key: Redacted.Redacted<string>;
}

const failureMessages = {
  invalid_access: "The gateway's address or key is not usable.",
  key_rejected: "The gateway does not accept this key.",
  unreachable: "The gateway did not answer.",
  no_budgets: "The gateway answers, but has no budgets at this address.",
  unsupported_version: "The gateway's budgets have a version this T3 Code does not know.",
  unexpected_answer: "The gateway gave an answer this T3 Code cannot read.",
} as const;

export class GatewayBudgetUnavailableError extends Schema.TaggedError<GatewayBudgetUnavailableError>()(
  "GatewayBudgetUnavailableError",
  {
    reason: Schema.Literals([
      "invalid_access",
      "key_rejected",
      "unreachable",
      "no_budgets",
      "unsupported_version",
      "unexpected_answer",
    ]),
  },
) {
  override get message(): string {
    return failureMessages[this.reason];
  }
}

export class GatewayBudgetChangeRefusedError extends Schema.TaggedError<GatewayBudgetChangeRefusedError>()(
  "GatewayBudgetChangeRefusedError",
  {
    code: Schema.String,
    explanation: Schema.String,
    bound: Schema.NullOr(Schema.Number),
    asked: Schema.NullOr(Schema.Number),
  },
) {
  override get message(): string {
    return this.explanation;
  }
}

export class GatewayBudgetClient extends Context.Service<
  GatewayBudgetClient,
  {
    readonly status: (
      gateway: GatewayBudgetAccess,
    ) => Effect.Effect<GatewayBudgetStatus, GatewayBudgetUnavailableError>;
    readonly forecast: (
      gateway: GatewayBudgetAccess,
      hours: number,
    ) => Effect.Effect<GatewayBudgetForecast, GatewayBudgetUnavailableError>;
    readonly events: (
      gateway: GatewayBudgetAccess,
      page: { readonly after: string | null; readonly limit: number },
    ) => Effect.Effect<GatewayBudgetEventsPage, GatewayBudgetUnavailableError>;
    readonly change: (
      gateway: GatewayBudgetAccess,
      change: GatewayBudgetChangeRequest,
    ) => Effect.Effect<
      GatewayBudgetChange,
      GatewayBudgetUnavailableError | GatewayBudgetChangeRefusedError
    >;
  }
>()("t3/gatewayBudget/GatewayBudgetClient") {}

const unavailable = (reason: GatewayBudgetUnavailableError["reason"]) =>
  new GatewayBudgetUnavailableError({ reason });

export const gatewayBudgetsUrl = (address: string): Option.Option<string> => {
  const url = URL.parse(address.trim());
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return Option.none();
  if (url.username !== "" || url.password !== "") return Option.none();
  const base = url.pathname.replace(/\/+$/, "").replace(/\/v1(?:\/budgets)?$/, "");
  return Option.some(`${url.origin}${base}/v1/budgets`);
};

const decodeVersion = Schema.decodeUnknownEffect(GatewayBudgetVersion);

const readAnswer = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return Effect.fnUntraced(function* (body: unknown) {
    const { version } = yield* decodeVersion(body).pipe(
      Effect.mapError(() => unavailable("unexpected_answer")),
    );
    if (version !== 1) return yield* unavailable("unsupported_version");
    return yield* decode(body).pipe(Effect.mapError(() => unavailable("unexpected_answer")));
  });
};

const readStatus = readAnswer(GatewayBudgetStatus);
const readForecast = readAnswer(GatewayBudgetForecast);
const readEvents = readAnswer(GatewayBudgetEventsPage);
const readChange = readAnswer(GatewayBudgetChangeAnswer);
const readRefusal = readAnswer(GatewayBudgetErrorAnswer);

const isSuccess = (status: number) => status >= 200 && status < 300;

const statusFailure = (status: number) => {
  if (status === 401 || status === 403) return unavailable("key_rejected");
  if (status === 404 || status === 405) return unavailable("no_budgets");
  if (status >= 500) return unavailable("unreachable");
  return unavailable("unexpected_answer");
};

const withoutKey = (text: string, key: Redacted.Redacted<string>) =>
  text.replaceAll(Redacted.value(key).trim(), "[key]");

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const ask = Effect.fnUntraced(function* (
    gateway: GatewayBudgetAccess,
    request: (budgetsUrl: string) => HttpClientRequest.HttpClientRequest,
  ) {
    const budgetsUrl = gatewayBudgetsUrl(gateway.url);
    const key = Redacted.value(gateway.key).trim();
    if (Option.isNone(budgetsUrl) || !HEADER_SAFE_KEY.test(key)) {
      return yield* unavailable("invalid_access");
    }
    return yield* HttpClient.withScope(httpClient)
      .execute(request(budgetsUrl.value).pipe(HttpClientRequest.bearerToken(key)))
      .pipe(
        Effect.mapError(() => unavailable("unreachable")),
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.map((body): unknown => body),
            Effect.catch(() =>
              isSuccess(response.status)
                ? Effect.fail(unavailable("unexpected_answer"))
                : Effect.succeed(null),
            ),
            Effect.map((body) => ({ status: response.status, body })),
          ),
        ),
        Effect.scoped,
        Effect.withTracerEnabled(false),
        Effect.timeoutOrElse({
          duration: ANSWER_TIMEOUT,
          orElse: () => Effect.fail(unavailable("unreachable")),
        }),
      );
  });

  const get = Effect.fnUntraced(function* <A>(
    gateway: GatewayBudgetAccess,
    path: string,
    read: (body: unknown) => Effect.Effect<A, GatewayBudgetUnavailableError>,
  ) {
    const { status, body } = yield* ask(gateway, (url) => HttpClientRequest.get(`${url}${path}`));
    return isSuccess(status) ? yield* read(body) : yield* statusFailure(status);
  });

  const status = Effect.fn("GatewayBudgetClient.status")((gateway: GatewayBudgetAccess) =>
    get(gateway, "", readStatus),
  );

  const forecast = Effect.fn("GatewayBudgetClient.forecast")(
    (gateway: GatewayBudgetAccess, hours: number) =>
      get(gateway, `/forecast?${new URLSearchParams({ hours: String(hours) })}`, readForecast),
  );

  const events = Effect.fn("GatewayBudgetClient.events")((
    gateway: GatewayBudgetAccess,
    page: { readonly after: string | null; readonly limit: number },
  ) => {
    const query = new URLSearchParams({ limit: String(page.limit) });
    if (page.after !== null) query.set("after", page.after);
    return get(gateway, `/events?${query}`, readEvents);
  });

  const change = Effect.fn("GatewayBudgetClient.change")(function* (
    gateway: GatewayBudgetAccess,
    wanted: GatewayBudgetChangeRequest,
  ) {
    const { status, body } = yield* ask(gateway, (url) =>
      HttpClientRequest.post(`${url}/changes`).pipe(HttpClientRequest.bodyJsonUnsafe(wanted)),
    );
    if (isSuccess(status)) return (yield* readChange(body)).change;
    const { error } = yield* readRefusal(body).pipe(Effect.mapError(() => statusFailure(status)));
    return yield* new GatewayBudgetChangeRefusedError({
      code: withoutKey(error.code, gateway.key).slice(0, MAX_REFUSAL_CODE),
      explanation: withoutKey(error.message, gateway.key).slice(0, MAX_REFUSAL_MESSAGE),
      bound: error.bound,
      asked: error.asked,
    });
  });

  return GatewayBudgetClient.of({ status, forecast, events, change });
});

export const layer = Layer.effect(GatewayBudgetClient, make);
