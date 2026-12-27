import {
  AuthSessionId,
  type MailboxError,
  MailboxStorageError,
  type MailId,
  type MailKind,
  type MailPushKey,
  type MailPushSubscription,
  type MailPushUnsubscribeInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import {
  buildDeclarativePushPayload,
  decodeSubscriptionKeys,
  encryptWebPushPayload,
  generateVapidKeyPair,
  signVapidAuthorization,
  VapidKeyPairJson,
  type VapidKeyPair,
} from "./mailPushCrypto.ts";
import {
  makePushTransport,
  parsePushOrigin,
  type MailPushTransportOptions,
} from "./mailPushEndpoint.ts";

const VAPID_SECRET_NAME = "mailbox-push-vapid-key-pair";
const PUSH_TTL_SECONDS = "86400";
const PUSH_REQUEST_TIMEOUT = Duration.seconds(10);
const DEFAULT_RETRY_DELAYS: ReadonlyArray<Duration.Input> = [
  Duration.seconds(1),
  Duration.seconds(2),
  Duration.seconds(4),
];
const NOTIFY_CONCURRENCY = 4;

const decodeVapidKeyPair = Schema.decodeUnknownEffect(VapidKeyPairJson);
const encodeVapidKeyPair = Schema.encodeEffect(VapidKeyPairJson);

const PushRow = Schema.Struct({
  endpoint: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
  origin: Schema.String,
  label: Schema.NullOr(Schema.String),
  sessionId: Schema.String,
});
const decodePushRows = Schema.decodeUnknownEffect(Schema.Array(PushRow));

const isRetryablePushStatus = (status: number) =>
  status === 408 || status === 429 || (status >= 500 && status < 600);

const isDeadSubscriptionStatus = (status: number) =>
  status === 401 || status === 403 || status === 404 || status === 410;

export interface MailNotice {
  readonly mailId: MailId;
  readonly kind: MailKind;
  readonly title: string;
  readonly message: string;
  readonly openCount: number;
}

export interface MailNoticeProgress {
  readonly reached: ReadonlyArray<string>;
  readonly onReached: (endpoint: string) => Effect.Effect<void>;
  readonly stillWanted?: Effect.Effect<boolean>;
  readonly retrying?: boolean;
}

export class MailPush extends Context.Service<
  MailPush,
  {
    readonly notify: (
      notice: MailNotice,
      progress?: MailNoticeProgress,
    ) => Effect.Effect<{ readonly reached: number; readonly retry?: boolean }>;
    readonly key: Effect.Effect<MailPushKey, MailboxError>;
    readonly subscribe: (
      sessionId: AuthSessionId,
      input: MailPushSubscription,
    ) => Effect.Effect<void, MailboxError>;
    readonly unsubscribe: (input: MailPushUnsubscribeInput) => Effect.Effect<void, MailboxError>;
  }
>()("t3/mailbox/MailPush") {}

export interface MailPushOptions {
  readonly transport?: MailPushTransportOptions;
  readonly retryDelays?: ReadonlyArray<Duration.Input>;
  readonly sleep?: (duration: Duration.Duration) => Effect.Effect<void>;
}

const storageError =
  (operation: string) =>
  (cause: unknown): MailboxStorageError =>
    new MailboxStorageError({ operation, cause });

const discardBody = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.takeWhile(() => false),
    Stream.runDrain,
    Effect.ignore,
  );

const readVapidKeyPair = Effect.fn("MailPush.readVapidKeyPair")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const raw = yield* secrets.get(VAPID_SECRET_NAME);
  if (Option.isNone(raw)) return Option.none<VapidKeyPair>();
  const decoded = yield* decodeVapidKeyPair(new TextDecoder().decode(raw.value));
  return Option.some(decoded);
});

const getOrCreateVapidKeyPair = Effect.fn("MailPush.getOrCreateVapidKeyPair")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const existing = yield* readVapidKeyPair(secrets);
  if (Option.isSome(existing)) return existing.value;
  const created = yield* Effect.sync(generateVapidKeyPair);
  const encoded = yield* encodeVapidKeyPair(created);
  return yield* secrets.create(VAPID_SECRET_NAME, new TextEncoder().encode(encoded)).pipe(
    Effect.as(created),
    Effect.catchIf(ServerSecretStore.isSecretStoreError, (error) =>
      ServerSecretStore.isSecretAlreadyExistsError(error)
        ? readVapidKeyPair(secrets).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  Effect.fail(
                    new ServerSecretStore.SecretStoreConcurrentReadError({
                      resource: VAPID_SECRET_NAME,
                    }),
                  ),
              }),
            ),
          )
        : Effect.fail(error),
    ),
  );
});

const make = Effect.fn("MailPush.make")(function* (
  transport: ReturnType<typeof makePushTransport>,
  retryDelays: ReadonlyArray<Duration.Input>,
  sleep: (duration: Duration.Duration) => Effect.Effect<void>,
) {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const http = yield* HttpClient.HttpClient;
  const keyLock = yield* Semaphore.make(1);
  let cachedKeyPair: VapidKeyPair | null = null;

  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_push (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      origin TEXT NOT NULL,
      label TEXT,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_push)`;
  if (!columns.some(({ name }) => name === "session_id")) {
    yield* sql`ALTER TABLE mailbox_push ADD COLUMN session_id TEXT NOT NULL DEFAULT ''`;
  }

  const ensureKeyPair = keyLock.withPermits(1)(
    Effect.suspend(() => {
      if (cachedKeyPair !== null) return Effect.succeed(cachedKeyPair);
      return getOrCreateVapidKeyPair(secrets).pipe(
        Effect.tap((pair) =>
          Effect.sync(() => {
            cachedKeyPair = pair;
          }),
        ),
      );
    }),
  );

  const removeEndpoint = Effect.fn("MailPush.removeEndpoint")(function* (endpoint: string) {
    yield* sql`DELETE FROM mailbox_push WHERE endpoint = ${endpoint}`;
  });

  const deliverOne = Effect.fn("MailPush.deliverOne")(function* (
    row: typeof PushRow.Type,
    notice: MailNotice,
    keyPair: VapidKeyPair,
    stillWanted: Effect.Effect<boolean>,
    retrying: boolean,
  ) {
    const endpointUrl = transport.parse(row.endpoint);
    const origin = parsePushOrigin(row.origin);
    const keys = decodeSubscriptionKeys({ p256dh: row.p256dh, auth: row.auth });
    if (endpointUrl === null || origin === null || keys === null) {
      return false;
    }
    const plaintext = buildDeclarativePushPayload(notice, origin);
    const body = encryptWebPushPayload({
      plaintext,
      userPublicKey: keys.p256dh,
      authSecret: keys.auth,
    });

    const sendOnce = Effect.fnUntraced(function* () {
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const authorization = signVapidAuthorization({
        audience: endpointUrl.origin,
        keyPair,
        nowSeconds,
      });
      const request = HttpClientRequest.post(endpointUrl.href).pipe(
        HttpClientRequest.setHeaders({
          authorization,
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: PUSH_TTL_SECONDS,
          urgency: "high",
        }),
        HttpClientRequest.bodyUint8Array(body),
      );
      const response = yield* http.execute(request).pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(PUSH_REQUEST_TIMEOUT),
      );
      yield* discardBody(response.stream);
      return response.status;
    });

    const retries = retrying ? 0 : retryDelays.length;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (!(yield* stillWanted)) return false;
      if (attempt > 0 && !(yield* isSessionActive(row.sessionId, yield* DateTime.now)))
        return false;
      const outcome = yield* sendOnce().pipe(
        Effect.map((status) => ({ ok: true as const, status })),
        Effect.orElseSucceed(() => ({ ok: false as const })),
        Effect.catchDefect(() => Effect.succeed({ ok: false as const })),
      );
      if (outcome.ok) {
        if (outcome.status >= 200 && outcome.status < 300) {
          return true;
        }
        if (outcome.status >= 300 && outcome.status < 400) {
          yield* Effect.logWarning("Mailbox push redirect refused.", {
            host: endpointUrl.hostname,
            status: outcome.status,
          });
          return false;
        }
        if (!isRetryablePushStatus(outcome.status)) {
          if (isDeadSubscriptionStatus(outcome.status)) {
            yield* removeEndpoint(row.endpoint).pipe(Effect.ignore);
          }
          if (outcome.status !== 404 && outcome.status !== 410) {
            yield* Effect.logWarning("Mailbox push delivery refused.", {
              host: endpointUrl.hostname,
              status: outcome.status,
            });
          }
          return false;
        }
      }
      if (attempt === retries) {
        yield* Effect.logWarning("Mailbox push delivery failed.", {
          host: endpointUrl.hostname,
          ...(outcome.ok ? { status: outcome.status } : {}),
          attempts: attempt + 1,
        });
        return "retry" as const;
      }
      const pause = retryDelays[attempt];
      if (pause !== undefined) {
        yield* sleep(Duration.fromInputUnsafe(pause));
      }
    }
    return false;
  });

  const key: MailPush["Service"]["key"] = ensureKeyPair.pipe(
    Effect.map((pair) => ({ publicKey: pair.publicKey })),
    Effect.mapError(storageError("push.key")),
    Effect.withSpan("MailPush.key"),
  );

  const isSessionActive = Effect.fn("MailPush.isSessionActive")(function* (
    sessionId: string,
    now: DateTime.Utc,
  ) {
    if (sessionId.length === 0) return false;
    const found = yield* authSessions.getById({ sessionId: AuthSessionId.make(sessionId) });
    if (Option.isNone(found)) return false;
    if (found.value.revokedAt !== null) return false;
    return found.value.expiresAt.epochMilliseconds > now.epochMilliseconds;
  });

  const subscribe: MailPush["Service"]["subscribe"] = Effect.fn("MailPush.subscribe")(
    function* (sessionId, input) {
      const origin = parsePushOrigin(input.origin);
      if (origin === null) {
        return yield* new MailboxStorageError({ operation: "push.subscribe" });
      }
      const auth = Redacted.value(input.keys.auth);
      const decodedKeys = decodeSubscriptionKeys({ p256dh: input.keys.p256dh, auth });
      if (decodedKeys === null) {
        return yield* new MailboxStorageError({ operation: "push.subscribe" });
      }
      yield* transport
        .checkEndpoint(input.endpoint)
        .pipe(Effect.mapError(storageError("push.subscribe")));
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
      INSERT INTO mailbox_push (
        endpoint,
        p256dh,
        auth,
        origin,
        label,
        session_id,
        created_at,
        updated_at
      )
      VALUES (
        ${input.endpoint},
        ${input.keys.p256dh},
        ${auth},
        ${origin},
        ${input.label ?? null},
        ${sessionId},
        ${now},
        ${now}
      )
      ON CONFLICT (endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        origin = excluded.origin,
        label = excluded.label,
        session_id = excluded.session_id,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storageError("push.subscribe")));
    },
  );

  const unsubscribe: MailPush["Service"]["unsubscribe"] = Effect.fn("MailPush.unsubscribe")(
    function* (input) {
      yield* removeEndpoint(input.endpoint).pipe(Effect.mapError(storageError("push.unsubscribe")));
    },
  );

  const notify: MailPush["Service"]["notify"] = Effect.fn("MailPush.notify")(function* (
    notice,
    { reached: reachedBefore, onReached, stillWanted = Effect.succeed(true), retrying = false } = {
      reached: [],
      onReached: () => Effect.void,
    },
  ) {
    return yield* Effect.gen(function* () {
      const rawRows = yield* sql`
        SELECT endpoint, p256dh, auth, origin, label, session_id AS "sessionId"
        FROM mailbox_push
        ORDER BY created_at
      `;
      const rows = yield* decodePushRows(rawRows);
      if (rows.length === 0) {
        return { reached: 0 };
      }
      const now = yield* DateTime.now;
      const activeRows: Array<typeof PushRow.Type> = [];
      for (const row of rows) {
        if (yield* isSessionActive(row.sessionId, now)) {
          if (!reachedBefore.includes(row.endpoint)) activeRows.push(row);
        } else {
          yield* removeEndpoint(row.endpoint).pipe(Effect.ignore);
        }
      }
      if (activeRows.length === 0) {
        return { reached: 0 };
      }
      const keyPair = yield* ensureKeyPair;
      const results = yield* Effect.forEach(
        activeRows,
        (row) =>
          deliverOne(row, notice, keyPair, stillWanted, retrying).pipe(
            Effect.catchDefect(() => Effect.succeed(false)),
            Effect.tap((isReached) => (isReached === true ? onReached(row.endpoint) : Effect.void)),
          ),
        { concurrency: NOTIFY_CONCURRENCY },
      );
      return {
        reached: results.filter((result) => result === true).length,
        ...(results.includes("retry") ? { retry: true } : {}),
      };
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("Mailbox push notify failed.").pipe(
          Effect.as({ reached: 0, retry: true }),
        ),
      ),
      Effect.catchDefect(() =>
        Effect.logWarning("Mailbox push notify failed.").pipe(Effect.as({ reached: 0 })),
      ),
    );
  });

  return MailPush.of({
    notify,
    key,
    subscribe,
    unsubscribe,
  });
});

export const layerWithOptions = (options?: MailPushOptions) => {
  const transport = makePushTransport(options?.transport);
  const retryDelays = options?.retryDelays ?? DEFAULT_RETRY_DELAYS;
  const sleep = options?.sleep ?? Effect.sleep;
  return Layer.effect(MailPush, make(transport, retryDelays, sleep)).pipe(
    Layer.provide(Layer.mergeAll(transport.layerClient, AuthSessions.layer)),
  );
};

export const layer = layerWithOptions();
