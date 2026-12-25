import {
  type MailboxError,
  MailboxStorageError,
  type MailId,
  type MailKind,
  type MailPushKey,
  type MailPushSubscription,
  type MailPushUnsubscribeInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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
});
const decodePushRows = Schema.decodeUnknownEffect(Schema.Array(PushRow));

export interface MailNotice {
  readonly mailId: MailId;
  readonly kind: MailKind;
  readonly title: string;
  readonly message: string;
  readonly openCount: number;
}

export class MailPush extends Context.Service<
  MailPush,
  {
    readonly notify: (notice: MailNotice) => Effect.Effect<{ readonly reached: number }>;
    readonly key: Effect.Effect<MailPushKey, MailboxError>;
    readonly subscribe: (input: MailPushSubscription) => Effect.Effect<void, MailboxError>;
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

const make = (
  transport: ReturnType<typeof makePushTransport>,
  retryDelays: ReadonlyArray<Duration.Input>,
  sleep: (duration: Duration.Duration) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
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
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;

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

      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        const outcome = yield* sendOnce().pipe(
          Effect.map((status) => ({ ok: true as const, status })),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.succeed({ ok: false as const, cause }),
          ),
        );
        if (outcome.ok) {
          if (outcome.status >= 200 && outcome.status < 300) {
            return true;
          }
          if (outcome.status === 404 || outcome.status === 410) {
            yield* removeEndpoint(row.endpoint).pipe(Effect.ignore);
            return false;
          }
          if (outcome.status >= 300 && outcome.status < 400) {
            yield* Effect.logWarning("Mailbox push redirect refused.", {
              host: endpointUrl.hostname,
              status: outcome.status,
            });
            return false;
          }
          if (attempt === retryDelays.length) {
            yield* Effect.logWarning("Mailbox push delivery failed.", {
              host: endpointUrl.hostname,
              status: outcome.status,
              attempts: attempt + 1,
            });
            return false;
          }
        } else if (attempt === retryDelays.length) {
          yield* Effect.logWarning("Mailbox push delivery failed.", {
            host: endpointUrl.hostname,
            attempts: attempt + 1,
          });
          return false;
        }
        const pause = retryDelays[attempt];
        if (pause !== undefined) {
          yield* sleep(Duration.fromInputUnsafe(pause));
        }
      }
      return false;
    });

    const key: MailPush["Service"]["key"] = Effect.fn("MailPush.key")(function* () {
      const pair = yield* ensureKeyPair.pipe(Effect.mapError(storageError("push.key")));
      return { publicKey: pair.publicKey };
    })();

    const subscribe: MailPush["Service"]["subscribe"] = Effect.fn("MailPush.subscribe")(
      function* (input) {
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
          INSERT INTO mailbox_push (endpoint, p256dh, auth, origin, label, created_at, updated_at)
          VALUES (
            ${input.endpoint},
            ${input.keys.p256dh},
            ${auth},
            ${origin},
            ${input.label ?? null},
            ${now},
            ${now}
          )
          ON CONFLICT (endpoint) DO UPDATE SET
            p256dh = excluded.p256dh,
            auth = excluded.auth,
            origin = excluded.origin,
            label = excluded.label,
            updated_at = excluded.updated_at
        `.pipe(Effect.mapError(storageError("push.subscribe")));
      },
    );

    const unsubscribe: MailPush["Service"]["unsubscribe"] = Effect.fn("MailPush.unsubscribe")(
      function* (input) {
        yield* removeEndpoint(input.endpoint).pipe(
          Effect.mapError(storageError("push.unsubscribe")),
        );
      },
    );

    const notify: MailPush["Service"]["notify"] = Effect.fn("MailPush.notify")(function* (notice) {
      return yield* Effect.gen(function* () {
        const rawRows = yield* sql`
          SELECT endpoint, p256dh, auth, origin, label
          FROM mailbox_push
          ORDER BY created_at
        `;
        const rows = yield* decodePushRows(rawRows);
        if (rows.length === 0) {
          return { reached: 0 };
        }
        const keyPair = yield* ensureKeyPair;
        const results = yield* Effect.forEach(
          rows,
          (row) =>
            deliverOne(row, notice, keyPair).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(false),
              ),
            ),
          { concurrency: NOTIFY_CONCURRENCY },
        );
        return { reached: results.filter(Boolean).length };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Mailbox push notify failed.").pipe(Effect.as({ reached: 0 })),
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
    Layer.provide(transport.layerClient),
  );
};

export const layer = layerWithOptions();
