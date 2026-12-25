import {
  type GitHubGpgKey,
  type GitHubKeyPublicationStatus,
  IdentityError,
} from "@t3tools/contracts";
import {
  inspectPublicKey,
  inspectPublicKeys,
  normalizeFingerprint,
  type ParsedPublicKey,
} from "@t3tools/shared/signatureVerify";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const GITHUB_USERNAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
const GITHUB_API_BASE_URL = "https://api.github.com";
const GITHUB_WEB_BASE_URL = "https://github.com";
const GITHUB_REQUEST_TIMEOUT = Duration.seconds(10);
const GITHUB_MAX_RESPONSE_BYTES = 1_048_576;

export function isValidGitHubUsername(username: string): boolean {
  return GITHUB_USERNAME_PATTERN.test(username);
}

const GitHubApiGpgEmail = Schema.Struct({
  email: Schema.optional(Schema.NullOr(Schema.String)),
  verified: Schema.optional(Schema.Boolean),
});

const GitHubApiGpgSubkey = Schema.Struct({
  key_id: Schema.optional(Schema.String),
  can_sign: Schema.optional(Schema.Boolean),
});

const GitHubApiGpgKeyItem = Schema.Struct({
  key_id: Schema.optional(Schema.String),
  raw_key: Schema.optional(Schema.NullOr(Schema.String)),
  emails: Schema.optional(Schema.Array(GitHubApiGpgEmail)),
  can_sign: Schema.optional(Schema.Boolean),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  expires_at: Schema.optional(Schema.NullOr(Schema.String)),
  subkeys: Schema.optional(Schema.Array(GitHubApiGpgSubkey)),
});
type GitHubApiGpgKeyItem = typeof GitHubApiGpgKeyItem.Type;

const decodeGitHubApiGpgKeys = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(GitHubApiGpgKeyItem)),
);

export interface GitHubKeysOptions {
  readonly apiBaseUrl?: string;
  readonly webBaseUrl?: string;
  readonly timeout?: Duration.Input;
  readonly maxResponseBytes?: number;
}

export class GitHubKeys extends Context.Service<
  GitHubKeys,
  {
    readonly fetchForUser: (
      username: string,
    ) => Effect.Effect<ReadonlyArray<GitHubGpgKey>, IdentityError>;
    readonly checkPublished: (input: {
      readonly username: string;
      readonly fingerprint: string;
    }) => Effect.Effect<GitHubKeyPublicationStatus, IdentityError>;
  }
>()("t3/identity/GitHubKeys") {}

const readBoundedResponseText = Effect.fn("GitHubKeys.readBoundedResponseText")(function* (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
): Effect.fn.Return<string, IdentityError> {
  const contentLengthHeader = response.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return yield* new IdentityError({
        code: "github_unavailable",
        message: "GitHub response exceeded the allowed size limit.",
      });
    }
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  yield* response.stream.pipe(
    Stream.mapError(
      (cause) =>
        new IdentityError({
          code: "github_unavailable",
          message: "Could not read GitHub response body.",
          cause,
        }),
    ),
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          return Effect.fail(
            new IdentityError({
              code: "github_unavailable",
              message: "GitHub response exceeded the allowed size limit.",
            }),
          );
        }
        chunks.push(chunk);
        return Effect.void;
      }),
    ),
  );

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
});

function mergeKeyMetadata(parsed: ParsedPublicKey, item?: GitHubApiGpgKeyItem): GitHubGpgKey {
  const emailSet = new Set<string>(parsed.emails);
  if (item?.emails !== undefined) {
    for (const entry of item.emails) {
      const email = entry.email?.trim();
      if (email && email.length > 0) {
        emailSet.add(email);
      }
    }
  }
  const createdAt = item?.created_at ?? parsed.createdAt;
  const expiresAt = item?.expires_at !== undefined ? item.expires_at : parsed.expiresAt;
  const canSign =
    parsed.canSign &&
    (item?.can_sign === true ||
      item?.can_sign === undefined ||
      (item.subkeys?.some((subkey) => subkey.can_sign === true) ?? false));

  return {
    keyId: (item?.key_id ?? parsed.keyId).toUpperCase(),
    fingerprint: parsed.fingerprint,
    publicKey: parsed.armored,
    emails: [...emailSet],
    ...(createdAt !== null && createdAt !== undefined ? { createdAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    canSign,
  };
}

function matchFallbackKey(
  item: GitHubApiGpgKeyItem,
  fallbackKeys: ReadonlyArray<ParsedPublicKey>,
): ParsedPublicKey | undefined {
  const targetKeyId = item.key_id?.trim().toUpperCase();
  if (targetKeyId !== undefined && targetKeyId.length > 0) {
    const byId = fallbackKeys.find(
      (candidate) =>
        candidate.keyId === targetKeyId ||
        candidate.signingKeyIds.includes(targetKeyId) ||
        candidate.fingerprint.endsWith(targetKeyId),
    );
    if (byId !== undefined) return byId;
  }
  return undefined;
}

export const make = Effect.fn("GitHubKeys.make")(function* (options?: GitHubKeysOptions) {
  const httpClient = yield* HttpClient.HttpClient;
  const apiBaseUrl = options?.apiBaseUrl ?? GITHUB_API_BASE_URL;
  const webBaseUrl = options?.webBaseUrl ?? GITHUB_WEB_BASE_URL;
  const timeout = options?.timeout ?? GITHUB_REQUEST_TIMEOUT;
  const maxResponseBytes = options?.maxResponseBytes ?? GITHUB_MAX_RESPONSE_BYTES;

  const executeGet = Effect.fn("GitHubKeys.executeGet")(function* (
    url: string,
    accept: string,
  ): Effect.fn.Return<string, IdentityError> {
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeaders({
        accept,
        "user-agent": "t3code",
        "x-github-api-version": "2022-11-28",
      }),
    );

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* httpClient.execute(request).pipe(
          Effect.timeout(timeout),
          Effect.catchTags({
            TimeoutError: (cause) =>
              Effect.fail(
                new IdentityError({
                  code: "github_unavailable",
                  message: "GitHub request timed out.",
                  cause,
                }),
              ),
            HttpClientError: (cause) =>
              Effect.fail(
                new IdentityError({
                  code: "github_unavailable",
                  message: "Could not reach GitHub.",
                  cause,
                }),
              ),
          }),
        );

        if (response.status === 404) {
          return yield* new IdentityError({
            code: "not_found",
            message: "GitHub user was not found.",
          });
        }

        if (response.status === 403 || response.status === 429) {
          return yield* new IdentityError({
            code: "github_unavailable",
            message: "GitHub rate limit reached.",
          });
        }

        if (response.status < 200 || response.status >= 300) {
          return yield* new IdentityError({
            code: "github_unavailable",
            message: "GitHub returned an unexpected error status.",
          });
        }

        return yield* readBoundedResponseText(response, maxResponseBytes).pipe(
          Effect.timeout(timeout),
          Effect.catchTags({
            TimeoutError: (cause) =>
              Effect.fail(
                new IdentityError({
                  code: "github_unavailable",
                  message: "GitHub response timed out.",
                  cause,
                }),
              ),
          }),
        );
      }),
    );
  });

  const fetchForUser: GitHubKeys["Service"]["fetchForUser"] = Effect.fn("GitHubKeys.fetchForUser")(
    function* (username) {
      if (!isValidGitHubUsername(username)) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "Invalid GitHub username.",
        });
      }

      const apiBody = yield* executeGet(
        `${apiBaseUrl}/users/${username}/gpg_keys`,
        "application/vnd.github+json",
      );

      const items = yield* decodeGitHubApiGpgKeys(apiBody).pipe(
        Effect.mapError(
          (cause) =>
            new IdentityError({
              code: "github_unavailable",
              message: "GitHub returned an unreadable GPG key list.",
              cause,
            }),
        ),
      );

      const needsFallback = items.some(
        (item) =>
          item.raw_key === null || item.raw_key === undefined || item.raw_key.trim().length === 0,
      );

      let fallbackKeys: ReadonlyArray<ParsedPublicKey> = [];
      if (needsFallback) {
        const gpgText = yield* executeGet(`${webBaseUrl}/${username}.gpg`, "text/plain");
        fallbackKeys = yield* Effect.tryPromise({
          try: () => inspectPublicKeys(gpgText),
          catch: (cause) =>
            new IdentityError({
              code: "github_unavailable",
              message: "Could not parse GitHub GPG key bundle.",
              cause,
            }),
        });
      }

      const keysByFp = new Map<string, GitHubGpgKey>();
      const matchedFallbackFps = new Set<string>();

      for (const item of items) {
        const rawKey = item.raw_key?.trim();
        let parsed: ParsedPublicKey | null = null;
        if (rawKey !== undefined && rawKey.length > 0) {
          parsed = yield* Effect.tryPromise({
            try: () => inspectPublicKey(rawKey),
            catch: (cause) =>
              new IdentityError({
                code: "github_unavailable",
                message: "Could not parse GitHub public key.",
                cause,
              }),
          });
        } else {
          const matched = matchFallbackKey(item, fallbackKeys);
          if (matched !== undefined) {
            parsed = matched;
            matchedFallbackFps.add(matched.fingerprint);
          }
        }

        if (parsed !== null && !keysByFp.has(parsed.fingerprint)) {
          keysByFp.set(parsed.fingerprint, mergeKeyMetadata(parsed, item));
        }
      }

      if (needsFallback) {
        for (const fallback of fallbackKeys) {
          if (
            !matchedFallbackFps.has(fallback.fingerprint) &&
            !keysByFp.has(fallback.fingerprint)
          ) {
            keysByFp.set(fallback.fingerprint, mergeKeyMetadata(fallback));
          }
        }
      }

      return [...keysByFp.values()];
    },
  );

  const checkPublished: GitHubKeys["Service"]["checkPublished"] = Effect.fn(
    "GitHubKeys.checkPublished",
  )(function* ({ username, fingerprint }) {
    const normalized = normalizeFingerprint(fingerprint);
    if (normalized.length === 0) {
      return yield* new IdentityError({
        code: "invalid_input",
        message: "Key fingerprint is required.",
      });
    }
    const keys = yield* fetchForUser(username);
    const matched = keys.find((key) => normalizeFingerprint(key.fingerprint) === normalized);
    return {
      username,
      fingerprint: normalized,
      published: matched !== undefined,
      ...(matched !== undefined ? { key: matched } : {}),
    };
  });

  return GitHubKeys.of({
    fetchForUser,
    checkPublished,
  });
});

export const layer = Layer.effect(GitHubKeys, make());

export const layerWithOptions = (options: GitHubKeysOptions) =>
  Layer.effect(GitHubKeys, make(options));
