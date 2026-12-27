// oxlint-disable effecttsgo/node-builtin-import -- APNs requires HTTP/2 and P-256 signing in IEEE P1363 format.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import {
  type IsoDateTime,
  MailApnsKey,
  MailboxStorageError,
  type MailDeviceRegistration,
  type MailId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const KEY_NAME = "mailbox-apns-key";
const isMailboxError = Schema.is(MailboxStorageError);
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const keyJson = Schema.fromJsonString(MailApnsKey);
const decodeKey = Schema.decodeUnknownOption(keyJson);
const encodeKey = Schema.encodeEffect(keyJson);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
);
const TOKEN_REUSE_SECONDS = 45 * 60;

type Phone = Extract<MailDeviceRegistration, { kind: "iphone" }>;
export type PhoneNotice = { readonly badge: number } & (
  | { readonly mailId: MailId; readonly sender: string; readonly queuedAt?: IsoDateTime }
  | { readonly clearedMailIds: ReadonlyArray<MailId> }
);
export type Delivery = "sent" | "invalid" | "failed" | "retry" | "cancelled";

export class MailApns extends Context.Service<
  MailApns,
  {
    readonly hasKey: Effect.Effect<boolean>;
    readonly setKey: (key: MailApnsKey | null) => Effect.Effect<void, MailboxStorageError>;
    readonly send: (
      phone: Phone,
      notice: PhoneNotice,
      stillWanted: Effect.Effect<boolean, MailboxStorageError>,
      retrying?: boolean,
    ) => Effect.Effect<Delivery, MailboxStorageError>;
  }
>()("t3/mailbox/MailApns") {}

const signingKey = (input: MailApnsKey) => {
  const pem = Redacted.value(input.privateKey).trim();
  if (!pem.startsWith("-----BEGIN PRIVATE KEY-----")) return null;
  try {
    const key = NodeCrypto.createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1"
      ? { key, keyId: input.keyId, teamId: input.teamId }
      : null;
  } catch {
    return null;
  }
};

const jwtFor = (credentials: NonNullable<ReturnType<typeof signingKey>>, iat: number) => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = part({ alg: "ES256", kid: Redacted.value(credentials.keyId) });
  const payload = part({ iss: Redacted.value(credentials.teamId), iat });
  const input = `${header}.${payload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
    key: credentials.key,
    dsaEncoding: "ieee-p1363",
  });
  return { iat, jwt: Redacted.make(`${input}.${signature.toString("base64url")}`) };
};

interface Reply {
  readonly status: number;
  readonly reason?: string;
}

const request = (
  session: NodeHttp2.ClientHttp2Session,
  headers: NodeHttp2.OutgoingHttpHeaders,
  body: string,
) =>
  Effect.callback<Reply>((resume) => {
    const stream = session.request(headers);
    let status = 0;
    let response = "";
    stream.setEncoding("utf8");
    stream.on("response", (h) => {
      status = Number(h[":status"]);
    });
    stream.on("data", (chunk: string) => {
      response += chunk;
    });
    stream.on("end", () => {
      const error = decodeError(response);
      resume(Effect.succeed({ status, ...(Option.isSome(error) ? error.value : {}) }));
    });
    stream.on("error", () => resume(Effect.succeed({ status: 0 })));
    stream.on("close", () => resume(Effect.succeed({ status: 0 })));
    stream.end(body);
    return Effect.sync(() => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
  });

const make = Effect.fn("MailApns.make")(function* (
  connect: (host: string) => NodeHttp2.ClientHttp2Session,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const lock = yield* Semaphore.make(1);
  const connections = new Map<string, NodeHttp2.ClientHttp2Session>();
  const reset = () => {
    for (const session of connections.values()) session.destroy();
    connections.clear();
  };
  yield* Effect.addFinalizer(() => Effect.sync(reset));

  const sessionFor = (environment: Phone["environment"]) => {
    const cached = connections.get(environment);
    if (cached && !cached.closed && !cached.destroyed) return cached;
    const host = environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
    const session = connect(`https://${host}`);
    const forget = () => {
      if (connections.get(environment) === session) connections.delete(environment);
    };
    session.on("error", () => session.destroy());
    session.on("goaway", () => session.close());
    session.on("close", forget);
    connections.set(environment, session);
    return session;
  };

  const saved = yield* secrets
    .get(KEY_NAME)
    .pipe(
      Effect.catch(() =>
        Effect.logWarning("The mailbox couldn't read its Apple push key.").pipe(
          Effect.as(Option.none<Uint8Array>()),
        ),
      ),
    );
  const parsed = Option.flatMap(saved, (raw) => decodeKey(new TextDecoder().decode(raw)));
  let credentials = Option.isSome(parsed) ? signingKey(parsed.value) : null;
  let token: ReturnType<typeof jwtFor> | null = null;

  const setKey: MailApns["Service"]["setKey"] = Effect.fn("MailApns.setKey")(
    function* (input) {
      const next = input === null ? null : signingKey(input);
      if (input === null) {
        yield* secrets.remove(KEY_NAME);
      } else {
        if (!next) return yield* new MailboxStorageError({ operation: "apns.invalidKey" });
        const encoded = yield* encodeKey(input);
        yield* secrets.set(KEY_NAME, new TextEncoder().encode(encoded));
      }
      credentials = next;
      token = null;
      reset();
    },
    Effect.mapError((error) =>
      isMailboxError(error) ? error : new MailboxStorageError({ operation: "apns.setKey" }),
    ),
    Effect.uninterruptible,
    lock.withPermit,
  );

  const send: MailApns["Service"]["send"] = Effect.fn("MailApns.send")(function* (
    phone,
    notice,
    stillWanted,
    retrying = false,
  ) {
    const alert = "mailId" in notice;
    const body = yield* encodePayload({
      environmentId,
      ...(alert
        ? {
            mailId: notice.mailId,
            ...(notice.queuedAt === undefined ? {} : { queuedAt: notice.queuedAt }),
            aps: {
              alert: { title: "New mail", body: notice.sender.slice(0, 256) },
              badge: notice.badge,
              sound: "default",
            },
          }
        : {
            clearedMailIds: notice.clearedMailIds,
            aps: { badge: notice.badge, "content-available": 1 },
          }),
    }).pipe(
      Effect.mapError((cause) => new MailboxStorageError({ operation: "apns.payload", cause })),
    );
    let refreshed = false;
    for (let attempt = 0; ;) {
      if (!(yield* stillWanted)) return "cancelled" as const;
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      if (!credentials) return "cancelled" as const;
      if (!token || now < token.iat || now - token.iat >= TOKEN_REUSE_SECONDS) {
        token = jwtFor(credentials, now);
      }
      const used = token;
      const response = yield* Effect.suspend(() => {
        const session = sessionFor(phone.environment);
        return request(
          session,
          {
            ":method": "POST",
            ":path": `/3/device/${Redacted.value(phone.token)}`,
            authorization: `bearer ${Redacted.value(used.jwt)}`,
            "content-type": "application/json",
            "apns-push-type": "alert",
            "apns-priority": alert ? "10" : "5",
            "apns-topic": phone.bundleId,
            "apns-expiration": String(now + 86_400),
            ...(alert ? { "apns-collapse-id": notice.mailId } : {}),
          },
          body,
        ).pipe(
          Effect.timeout("10 seconds"),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (exit._tag === "Failure" || exit.value.status === 0) session.destroy();
            }),
          ),
        );
      }).pipe(Effect.catchCause(() => Effect.succeed<Reply>({ status: 0 })));
      const { status, reason } = response;
      if (status === 200) return "sent" as const;
      if (status === 410 || (status === 400 && reason === "BadDeviceToken"))
        return "invalid" as const;
      if (status === 403 && reason === "ExpiredProviderToken" && !refreshed) {
        if (used === token) token = null;
        refreshed = true;
        continue;
      }
      if (!(status === 0 || status === 408 || status === 429 || status >= 500)) {
        yield* Effect.logWarning("Apple didn't accept a mail notification.", { status });
        return "failed" as const;
      }
      if (!alert || retrying || attempt === 3) return "retry" as const;
      yield* Effect.sleep(1000 * 2 ** attempt);
      attempt += 1;
    }
  });

  return MailApns.of({ hasKey: Effect.sync(() => credentials !== null), setKey, send });
});

export const layerWithConnection = (connect: (host: string) => NodeHttp2.ClientHttp2Session) =>
  Layer.effect(MailApns, make(connect)).pipe(Layer.provide(ServerEnvironment.layerIdentity));

export const layer = layerWithConnection((host) => NodeHttp2.connect(host));
