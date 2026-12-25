import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import type { ThreadArtifact } from "../persistence/ThreadArtifacts.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";

const API = "https://api.cloudflare.com/client/v4/accounts";
const NAMESPACE = "t3-threads";
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
// Only what may go in a header: no space, CR or LF.
const API_TOKEN = /^[A-Za-z0-9._~+/=-]{20,512}$/;
const REQUEST_TIMEOUT = "20 seconds";
const PUSH_TOKEN_TTL_SECONDS = 600;
const NOT_FOUND = 404;
const NO_BODY = Effect.succeed(null);

export class CloudflareArtifactsError extends Schema.TaggedError<CloudflareArtifactsError>()(
  "CloudflareArtifactsError",
  {
    operation: Schema.Literals(["getRepo", "createRepo", "createToken", "deleteRepo"]),
    /** Cloudflare's HTTP status, or null when no usable answer came. */
    status: Schema.NullOr(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.status === null) return "Could not reach Cloudflare.";
    return isRefused(this)
      ? "Cloudflare refused the account ID or token."
      : `Cloudflare answered ${this.status}.`;
  }
}

/** The account ID or token is not accepted. */
export const isRefused = ({ status }: { readonly status: number | null }) =>
  status === 401 || status === 403;

/** Whether the repository may exist although asking for it failed. */
export const mayHaveCreated = ({ operation, status }: CloudflareArtifactsError) =>
  operation === "createToken" || (operation === "createRepo" && (status === null || status >= 500));

export const saveState = (
  account: Option.Option<string>,
  artifact: Pick<ThreadArtifact, "revision" | "savedRevision" | "saveError">,
) => {
  if (Option.isNone(account)) return "off" as const;
  if (artifact.saveError !== null) return "failing" as const;
  return artifact.savedRevision < artifact.revision ? ("waiting" as const) : ("saved" as const);
};

export interface ArtifactsRemote {
  readonly url: string;
  readonly token: string;
}

export class CloudflareArtifacts extends Context.Service<
  CloudflareArtifacts,
  {
    /** The account in use, or none without a token. Says nothing about whether Cloudflare takes it. */
    readonly account: Effect.Effect<Option.Option<string>>;
    /**
     * The thread's repo, created on first use, with a short-lived token that can push to it. None
     * when `account` is no longer the one in use.
     */
    readonly remote: (input: {
      readonly account: string;
      readonly repo: string;
      readonly description: string;
    }) => Effect.Effect<Option.Option<ArtifactsRemote>, CloudflareArtifactsError>;
    /** Deletes the thread's repo with its history. Gone already counts as deleted. */
    readonly remove: (input: {
      readonly account: string;
      readonly repo: string;
    }) => Effect.Effect<void, CloudflareArtifactsError>;
  }
>()("t3/threadRecords/CloudflareArtifacts") {}

const decodeRepo = Schema.decodeUnknownEffect(
  Schema.Struct({ result: Schema.Struct({ remote: Schema.String }) }),
);
const decodeToken = Schema.decodeUnknownEffect(
  Schema.Struct({ result: Schema.Struct({ plaintext: Schema.String }) }),
);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const httpClient = yield* HttpClient.HttpClient;

  const credentials = Effect.gen(function* () {
    const { threadRecords } = yield* settings.getSettings;
    const accountId = threadRecords.accountId.toLowerCase();
    if (!ACCOUNT_ID.test(accountId) || threadRecords.apiToken === "") return Option.none();
    const token = (yield* requireSettingsSecret(resolver, threadRecords.apiToken)).trim();
    return API_TOKEN.test(token) ? Option.some({ accountId, token }) : Option.none();
  }).pipe(Effect.orElseSucceed(() => Option.none()));

  /** Sends one request and returns the answer's JSON body. */
  const send = Effect.fnUntraced(function* (
    operation: CloudflareArtifactsError["operation"],
    request: HttpClientRequest.HttpClientRequest,
  ) {
    const answer = yield* HttpClient.withScope(httpClient)
      .execute(request)
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(
            response.status >= 200 && response.status < 300 ? response.json : NO_BODY,
            (body) => ({
              status: response.status,
              body,
            }),
          ),
        ),
        Effect.scoped,
        // Spans would carry the account in the URL and the token in the headers.
        Effect.withTracerEnabled(false),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(
          (cause) => new CloudflareArtifactsError({ operation, status: null, cause }),
        ),
      );
    if (answer.status < 200 || answer.status >= 300) {
      return yield* new CloudflareArtifactsError({ operation, status: answer.status });
    }
    return answer.body;
  });
  const unreadable = (operation: CloudflareArtifactsError["operation"]) => (cause: unknown) =>
    new CloudflareArtifactsError({ operation, status: null, cause });

  return CloudflareArtifacts.of({
    account: credentials.pipe(
      Effect.map((current) => Option.map(current, ({ accountId }) => accountId)),
    ),
    remote: Effect.fn("CloudflareArtifacts.remote")(function* ({ account, repo, description }) {
      const current = yield* credentials;
      if (Option.isNone(current) || current.value.accountId !== account) return Option.none();
      const { accountId, token } = current.value;
      const base = `${API}/${accountId}/artifacts/namespaces/${NAMESPACE}`;
      const authorized = HttpClientRequest.bearerToken(token);
      const { result } = yield* send(
        "getRepo",
        HttpClientRequest.get(`${base}/repos/${repo}`).pipe(authorized),
      ).pipe(
        Effect.catchTags({
          CloudflareArtifactsError: (error) =>
            error.status === NOT_FOUND
              ? send(
                  "createRepo",
                  HttpClientRequest.post(`${base}/repos`).pipe(
                    authorized,
                    HttpClientRequest.bodyJsonUnsafe({
                      name: repo,
                      description,
                      default_branch: "main",
                    }),
                  ),
                )
              : Effect.fail(error),
        }),
        Effect.flatMap((body) => decodeRepo(body).pipe(Effect.mapError(unreadable("createRepo")))),
      );
      const minted = yield* send(
        "createToken",
        HttpClientRequest.post(`${base}/tokens`).pipe(
          authorized,
          HttpClientRequest.bodyJsonUnsafe({ repo, scope: "write", ttl: PUSH_TOKEN_TTL_SECONDS }),
        ),
      ).pipe(
        Effect.flatMap((body) =>
          decodeToken(body).pipe(Effect.mapError(unreadable("createToken"))),
        ),
      );
      return Option.some({ url: result.remote, token: minted.result.plaintext });
    }),
    remove: Effect.fn("CloudflareArtifacts.remove")(function* ({ account, repo }) {
      const current = yield* credentials;
      if (Option.isNone(current) || current.value.accountId !== account) {
        return yield* new CloudflareArtifactsError({ operation: "deleteRepo", status: null });
      }
      const { accountId, token } = current.value;
      yield* send(
        "deleteRepo",
        HttpClientRequest.delete(
          `${API}/${accountId}/artifacts/namespaces/${NAMESPACE}/repos/${repo}`,
        ).pipe(HttpClientRequest.bearerToken(token)),
      ).pipe(
        Effect.catchTags({
          CloudflareArtifactsError: (error) =>
            error.status === NOT_FOUND ? Effect.void : Effect.fail(error),
        }),
      );
    }),
  });
});

export const layer = Layer.effect(CloudflareArtifacts, make);
