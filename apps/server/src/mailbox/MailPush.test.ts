// oxlint-disable effecttsgo/node-builtin-import -- Tests run a real localhost HTTPS push service and generate P-256 subscriber keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, MailId, MailPushSubscription } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StillCopies from "../htmlRender/StillCopies.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MailArrivals from "./MailArrivals.ts";
import * as Mailbox from "./Mailbox.ts";
import {
  at,
  envelopeOf,
  key,
  layerMachine,
  layerNoScreener,
  mailId,
  messageIdOf,
  overLink,
  says,
  setTime,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";
import * as MailFiles from "./MailFiles.ts";
import * as MailPush from "./MailPush.ts";
import {
  buildDeclarativePushPayload,
  decryptWebPushPayload,
  encryptWebPushPayload,
  stripNotificationMarkdown,
  verifyVapidAuthorization,
} from "./mailPushCrypto.ts";
import {
  isAllowedPushServiceHost,
  makePushTransport,
  parsePushEndpoint,
} from "./mailPushEndpoint.ts";
import * as MailStore from "./MailStore.ts";
import * as MailWriter from "./MailWriter.ts";
import * as OutboxStore from "./OutboxStore.ts";

const FIXTURES_DIR = NodePath.resolve(import.meta.dirname, "../peer/fixtures");
const LOCALHOST_CERT = NodeFS.readFileSync(NodePath.join(FIXTURES_DIR, "localhost-cert.pem"));
const LOCALHOST_KEY = NodeFS.readFileSync(NodePath.join(FIXTURES_DIR, "localhost-key.pem"));

interface FakeSubscriber {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly authSecret: Uint8Array;
  readonly p256dh: string;
  readonly auth: string;
}

function makeSubscriber(): FakeSubscriber {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const privateKey = new Uint8Array(ecdh.getPrivateKey());
  const publicKey = new Uint8Array(ecdh.getPublicKey());
  const authSecret = new Uint8Array(NodeCrypto.randomBytes(16));
  return {
    privateKey,
    publicKey,
    authSecret,
    p256dh: Buffer.from(publicKey).toString("base64url"),
    auth: Buffer.from(authSecret).toString("base64url"),
  };
}

interface CapturedPushRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
}

const startLocalPushService = (
  handler: (request: CapturedPushRequest) => {
    readonly status: number;
    readonly headers?: Readonly<Record<string, string>>;
  },
) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly port: number; readonly server: NodeHttps.Server }>((resume) => {
      const server = NodeHttps.createServer(
        { cert: LOCALHOST_CERT, key: LOCALHOST_KEY },
        (req, res) => {
          const chunks: Array<Buffer> = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const result = handler({
              path: req.url ?? "/",
              headers: {
                authorization:
                  typeof req.headers.authorization === "string"
                    ? req.headers.authorization
                    : undefined,
                "content-encoding":
                  typeof req.headers["content-encoding"] === "string"
                    ? req.headers["content-encoding"]
                    : undefined,
                "content-type":
                  typeof req.headers["content-type"] === "string"
                    ? req.headers["content-type"]
                    : undefined,
                ttl: typeof req.headers.ttl === "string" ? req.headers.ttl : undefined,
                urgency: typeof req.headers.urgency === "string" ? req.headers.urgency : undefined,
              },
              body: new Uint8Array(Buffer.concat(chunks)),
            });
            res.writeHead(result.status, result.headers);
            res.end();
          });
        },
      );
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          resume(Effect.die(new Error("Unexpected server address.")));
          return;
        }
        resume(Effect.succeed({ port: address.port, server }));
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );

const layerPushDeps = () => {
  const base = Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer);
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-push-test-" }).pipe(
    Layer.provide(base),
  );
  const persistence = SqlitePersistence.layerMemory;
  const secrets = ServerSecretStore.layer.pipe(Layer.provide(config), Layer.provide(base));
  const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("test-mail-push-environment")),
  });
  const sessions = SessionStore.layer.pipe(
    Layer.provide(persistence),
    Layer.provide(secrets),
    Layer.provide(environment),
    Layer.provide(config),
    Layer.provide(base),
  );
  return Layer.mergeAll(persistence, secrets, sessions);
};

const SAMPLE_MAIL_ID = MailId.make("11111111-2222-4333-8444-555555555555");

const sampleNotice = (overrides?: Partial<MailPush.MailNotice>): MailPush.MailNotice => ({
  mailId: SAMPLE_MAIL_ID,
  kind: "decision",
  title: "Ship v1.11 to staging?",
  message: "Two checks passed and one question waits for you.",
  openCount: 3,
  ...overrides,
});

describe("MailPushSubscription origin contract", () => {
  const decode = Schema.decodeUnknownSync(MailPushSubscription);
  const base = {
    endpoint: "https://web.push.apple.com/QTestEndpoint",
    keys: { p256dh: "BKey", auth: "AuthSecret" },
  };

  it("accepts valid https origins with optional port", () => {
    for (const origin of [
      "https://steddy-compute.tail1234.ts.net",
      "https://app.t3.codes",
      "https://steddy-compute.tail1234.ts.net:8443",
      "https://steddy-compute.tail1234.ts.net:443",
      "https://[::1]:8443",
    ]) {
      const parsed = decode({ ...base, origin });
      expect(parsed.origin).toBe(origin);
    }
  });

  it("refuses missing, non-https, path, query, hash, and userinfo origins", () => {
    expect(() => decode(base)).toThrow();
    for (const origin of [
      "",
      "not-a-url",
      "http://steddy-compute.tail1234.ts.net",
      "https://",
      "https://steddy-compute.tail1234.ts.net/",
      "https://steddy-compute.tail1234.ts.net/mailbox",
      "https://steddy-compute.tail1234.ts.net:8443/mailbox",
      "https://steddy-compute.tail1234.ts.net?a=1",
      "https://steddy-compute.tail1234.ts.net?",
      "https://steddy-compute.tail1234.ts.net#frag",
      "https://steddy-compute.tail1234.ts.net#",
      "https://user@steddy-compute.tail1234.ts.net",
      "https://user:pass@steddy-compute.tail1234.ts.net",
      "https://:pass@steddy-compute.tail1234.ts.net",
      "https://@steddy-compute.tail1234.ts.net",
    ]) {
      expect(() => decode({ ...base, origin }), `expected ${origin} to fail`).toThrow();
    }
  });
});

describe("stripNotificationMarkdown", () => {
  it("strips Markdown formatting while preserving inline code content and snake_case identifiers", () => {
    expect(
      stripNotificationMarkdown(
        [
          "## Ship **v1.11** to [staging](https://example.com/a_(b))",
          "",
          "> Check `auth_sessions` and **run `a *b* c`** before _deploy_ ~~now~~",
          "",
          "- Keep snake_case_name and 3 * 4 = 12",
          "- ![chart](https://example.com/c.png) ready",
          "",
          "```ts",
          "const ok = true;",
          "```",
        ].join("\n"),
      ),
    ).toBe(
      [
        "Ship v1.11 to staging",
        "Check auth_sessions and run a *b* c before deploy now",
        "Keep snake_case_name and 3 * 4 = 12",
        "chart ready",
        "const ok = true;",
      ].join("\n"),
    );
  });
});

describe("RFC 8291 aes128gcm encryption", () => {
  it("matches the RFC 8291 Section 5 test vector byte-for-byte", () => {
    const plaintext = new TextEncoder().encode("When I grow up, I want to be a watermelon");
    const authSecret = new Uint8Array(Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url"));
    const receiverPrivate = new Uint8Array(
      Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url"),
    );
    const receiverPublic = new Uint8Array(
      Buffer.from(
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        "base64url",
      ),
    );
    const senderPrivate = new Uint8Array(
      Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
    );
    const salt = new Uint8Array(Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"));
    const expected =
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

    const encrypted = encryptWebPushPayload({
      plaintext,
      userPublicKey: receiverPublic,
      authSecret,
      salt,
      localPrivateKey: senderPrivate,
    });
    expect(Buffer.from(encrypted).toString("base64url")).toBe(expected);

    const decrypted = decryptWebPushPayload({
      body: encrypted,
      userPrivateKey: receiverPrivate,
      userPublicKey: receiverPublic,
      authSecret,
    });
    expect(new TextDecoder().decode(decrypted)).toBe("When I grow up, I want to be a watermelon");
  });
});

describe("A4 push endpoint allowlist and SSRF guard", () => {
  it("allows only browser push service https endpoints on default port without userinfo", () => {
    for (const allowed of [
      "https://web.push.apple.com/QTest123",
      "https://api.push.apple.com/3/device/abc",
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://android.googleapis.com/gcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://wns2-bl2p.notify.windows.com/w/?token=abc",
      "https://useast1.push.samsungosp.com/abc",
    ]) {
      expect(parsePushEndpoint(allowed), allowed).not.toBeNull();
    }

    for (const refused of [
      "http://web.push.apple.com/QTest123",
      "https://example.com/push",
      "https://storage.googleapis.com/bucket",
      "https://evilpush.apple.com/abc",
      "https://web.push.apple.com:8443/abc",
      "https://user@web.push.apple.com/abc",
      "https://web.push.apple.com/abc#frag",
      "https://127.0.0.1/push",
      "https://10.0.0.1/push",
      "https://100.64.0.1/push",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/push",
      "https://8.8.8.8/push",
      "https://localhost/push",
    ]) {
      expect(parsePushEndpoint(refused), refused).toBeNull();
    }

    expect(isAllowedPushServiceHost("web.push.apple.com.")).toBe(false);
    expect(isAllowedPushServiceHost("push.apple.com")).toBe(false);
  });

  it.effect("refuses private and non-push-service subscriptions in production MailPush.layer", () =>
    Effect.gen(function* () {
      const push = yield* MailPush.MailPush;
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const session = yield* sessions.issue({ subject: "owner" });
      const sub = makeSubscriber();

      for (const endpoint of [
        "https://127.0.0.1/push",
        "https://localhost/push",
        "https://169.254.169.254/push",
        "https://example.com/push",
      ]) {
        const error = yield* Effect.flip(
          push.subscribe(session.sessionId, {
            endpoint,
            origin: "https://app.t3.codes",
            keys: { p256dh: sub.p256dh, auth: Redacted.make(sub.auth) },
          }),
        );
        expect(error._tag).toBe("MailboxStorageError");
      }

      const rows = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`;
      expect(rows[0]?.count).toBe(0);
    }).pipe(Effect.provide(MailPush.layer.pipe(Layer.provideMerge(layerPushDeps())))),
  );

  it.effect("blocks socket connections to private addresses even on DNS lookup", () =>
    Effect.gen(function* () {
      let targetHits = 0;
      const server = yield* startLocalPushService(() => {
        targetHits += 1;
        return { status: 201 };
      });
      const transport = makePushTransport();
      const clientContext = yield* Layer.build(transport.layerClient);
      const client = Context.get(clientContext, HttpClient.HttpClient);
      const error = yield* Effect.flip(client.post(`https://localhost:${server.port}/push`));
      expect(error.reason._tag).toBe("TransportError");
      expect(targetHits).toBe(0);
    }).pipe(Effect.scoped),
  );
});

describe("MailPush service end-to-end against localhost HTTPS push service", () => {
  it.effect(
    "persists VAPID keys across restarts and delivers encrypted declarative push payloads with tag",
    () =>
      Effect.gen(function* () {
        const received: Array<CapturedPushRequest> = [];
        const server = yield* startLocalPushService((req) => {
          received.push(req);
          return { status: 201 };
        });

        const deps = yield* Layer.build(layerPushDeps());
        const sessions = Context.get(deps, SessionStore.SessionStore);
        const session1 = yield* sessions.issue({ subject: "phone-1" });
        const session2 = yield* sessions.issue({ subject: "phone-2" });
        const pushLayer = MailPush.layerWithOptions({
          transport: { allowedTestHosts: ["127.0.0.1"], ca: LOCALHOST_CERT },
        });
        const firstInstance = Context.get(
          yield* Layer.build(pushLayer.pipe(Layer.provide(Layer.succeedContext(deps)))),
          MailPush.MailPush,
        );
        const firstKey = yield* firstInstance.key;

        const restartedInstance = Context.get(
          yield* Layer.build(pushLayer.pipe(Layer.provide(Layer.succeedContext(deps)))),
          MailPush.MailPush,
        );
        const secondKey = yield* restartedInstance.key;
        expect(secondKey.publicKey).toBe(firstKey.publicKey);

        const phone1 = makeSubscriber();
        const phone1Updated = makeSubscriber();
        const phone2 = makeSubscriber();
        const endpoint1 = `https://127.0.0.1:${server.port}/sub/phone-1`;
        const endpoint2 = `https://127.0.0.1:${server.port}/sub/phone-2`;

        yield* restartedInstance.subscribe(session1.sessionId, {
          endpoint: endpoint1,
          origin: "https://box.tail1234.ts.net:443",
          keys: { p256dh: phone1.p256dh, auth: Redacted.make(phone1.auth) },
          label: "iPhone",
        });
        yield* restartedInstance.subscribe(session1.sessionId, {
          endpoint: endpoint1,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: phone1Updated.p256dh, auth: Redacted.make(phone1Updated.auth) },
          label: "iPhone 16",
        });
        yield* restartedInstance.subscribe(session2.sessionId, {
          endpoint: endpoint2,
          origin: "https://app.t3.codes:8443",
          keys: { p256dh: phone2.p256dh, auth: Redacted.make(phone2.auth) },
        });

        const sql = Context.get(deps, SqlClient.SqlClient);
        const countRows = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`;
        expect(countRows[0]?.count).toBe(2);

        const result = yield* restartedInstance.notify(sampleNotice());
        expect(result).toEqual({ reached: 2 });
        expect(received).toHaveLength(2);

        const byPath = new Map(received.map((entry) => [entry.path, entry]));
        const req1 = byPath.get("/sub/phone-1")!;
        const req2 = byPath.get("/sub/phone-2")!;

        for (const req of [req1, req2]) {
          expect(req.headers["content-encoding"]).toBe("aes128gcm");
          expect(req.headers["content-type"]).toBe("application/octet-stream");
          expect(req.headers.ttl).toBe("86400");
          expect(req.headers.urgency).toBe("high");
          const vapid = verifyVapidAuthorization(req.headers.authorization ?? "");
          expect(vapid).not.toBeNull();
          expect(vapid?.publicKey).toBe(firstKey.publicKey);
          expect(vapid?.audience).toBe(`https://127.0.0.1:${server.port}`);
          expect(vapid?.subject).toBe("https://t3.codes");
        }

        expect(() =>
          decryptWebPushPayload({
            body: req1.body,
            userPrivateKey: phone2.privateKey,
            userPublicKey: phone2.publicKey,
            authSecret: phone2.authSecret,
          }),
        ).toThrow();

        const decrypted1 = JSON.parse(
          new TextDecoder().decode(
            decryptWebPushPayload({
              body: req1.body,
              userPrivateKey: phone1Updated.privateKey,
              userPublicKey: phone1Updated.publicKey,
              authSecret: phone1Updated.authSecret,
            }),
          ),
        ) as {
          readonly web_push: number;
          readonly app_badge: number;
          readonly notification: Record<string, unknown>;
        };
        const decrypted2 = JSON.parse(
          new TextDecoder().decode(
            decryptWebPushPayload({
              body: req2.body,
              userPrivateKey: phone2.privateKey,
              userPublicKey: phone2.publicKey,
              authSecret: phone2.authSecret,
            }),
          ),
        ) as {
          readonly web_push: number;
          readonly app_badge: number;
          readonly notification: Record<string, unknown>;
        };

        expect(decrypted1).toEqual({
          web_push: 8030,
          app_badge: 3,
          notification: {
            title: "Ship v1.11 to staging?",
            body: "Two checks passed and one question waits for you.",
            navigate: `https://box.tail1234.ts.net/mailbox/${SAMPLE_MAIL_ID}`,
            tag: SAMPLE_MAIL_ID,
          },
        });
        expect(decrypted2.notification.navigate).toBe(
          `https://app.t3.codes:8443/mailbox/${SAMPLE_MAIL_ID}`,
        );
        expect(new URL(String(decrypted1.notification.navigate)).pathname).toBe(
          `/mailbox/${SAMPLE_MAIL_ID}`,
        );
        const encodedPayload = JSON.parse(
          new TextDecoder().decode(
            buildDeclarativePushPayload(
              sampleNotice({ mailId: "mail/with space&1" as MailId }),
              "https://box.tail1234.ts.net",
            ),
          ),
        ) as { readonly notification: { readonly navigate: string; readonly tag: string } };
        expect(encodedPayload.notification.navigate).toBe(
          "https://box.tail1234.ts.net/mailbox/mail%2Fwith%20space%261",
        );
        expect(encodedPayload.notification.tag).toBe("mail/with space&1");
        const hugeEscaped = buildDeclarativePushPayload(
          sampleNotice({ message: "\u0001".repeat(600) }),
          "https://box.tail1234.ts.net",
        );
        expect(hugeEscaped.byteLength).toBeLessThanOrEqual(3993);
        expect(Object.keys(decrypted1).toSorted()).toEqual([
          "app_badge",
          "notification",
          "web_push",
        ]);
        expect(Object.keys(decrypted1.notification).toSorted()).toEqual([
          "body",
          "navigate",
          "tag",
          "title",
        ]);

        yield* restartedInstance.unsubscribe({ endpoint: endpoint2 });
        yield* restartedInstance.unsubscribe({ endpoint: endpoint2 });
        received.length = 0;
        expect(yield* restartedInstance.notify(sampleNotice({ openCount: 1 }))).toEqual({
          reached: 1,
        });
        expect(received.map((entry) => entry.path)).toEqual(["/sub/phone-1"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "stops delivery and deletes rows when sessions are revoked via revoke, revokeByProofKey, or revokeAllExcept",
    () =>
      Effect.gen(function* () {
        const hits: Array<string> = [];
        const server = yield* startLocalPushService((req) => {
          hits.push(req.path);
          return { status: 201 };
        });

        const deps = yield* Layer.build(layerPushDeps());
        const sessions = Context.get(deps, SessionStore.SessionStore);
        const sql = Context.get(deps, SqlClient.SqlClient);
        const push = Context.get(
          yield* Layer.build(
            MailPush.layerWithOptions({
              transport: { allowedTestHosts: ["127.0.0.1"], ca: LOCALHOST_CERT },
            }).pipe(Layer.provide(Layer.succeedContext(deps))),
          ),
          MailPush.MailPush,
        );

        const subscribeDevice = (sessionId: AuthSessionId, path: string) => {
          const sub = makeSubscriber();
          return push.subscribe(sessionId, {
            endpoint: `https://127.0.0.1:${server.port}${path}`,
            origin: "https://box.tail1234.ts.net",
            keys: { p256dh: sub.p256dh, auth: Redacted.make(sub.auth) },
          });
        };

        const direct = yield* sessions.issue({ subject: "direct-phone" });
        yield* subscribeDevice(direct.sessionId, "/revoke-direct");
        yield* sessions.revoke(direct.sessionId);
        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0 });
        expect(hits).toEqual([]);
        expect(
          (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`)[0]?.count,
        ).toBe(0);

        const byKey = yield* sessions.issue({
          subject: "relay-phone",
          method: "dpop-access-token",
          proofKeyThumbprint: "device-proof-key-1",
        });
        yield* subscribeDevice(byKey.sessionId, "/revoke-proof-key");
        yield* sessions.revokeByProofKey("device-proof-key-1");
        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0 });
        expect(hits).toEqual([]);
        expect(
          (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`)[0]?.count,
        ).toBe(0);

        const keeper = yield* sessions.issue({ subject: "keeper-phone" });
        const other = yield* sessions.issue({ subject: "other-phone" });
        yield* subscribeDevice(keeper.sessionId, "/keeper");
        yield* subscribeDevice(other.sessionId, "/other");
        yield* sessions.revokeAllExcept(keeper.sessionId);
        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 1 });
        expect(hits).toEqual(["/keeper"]);
        const remaining = yield* sql<{ endpoint: string }>`SELECT endpoint FROM mailbox_push`;
        expect(remaining.map((row) => new URL(row.endpoint).pathname)).toEqual(["/keeper"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "deletes expired and legacy unbound rows, and resumes delivery when a replaced session re-subscribes",
    () =>
      Effect.gen(function* () {
        const hits: Array<string> = [];
        const server = yield* startLocalPushService((req) => {
          hits.push(req.path);
          return { status: 201 };
        });

        const deps = yield* Layer.build(layerPushDeps());
        const sessions = Context.get(deps, SessionStore.SessionStore);
        const sql = Context.get(deps, SqlClient.SqlClient);

        const legacySub = makeSubscriber();
        yield* sql`
          CREATE TABLE mailbox_push (
            endpoint TEXT PRIMARY KEY,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL,
            origin TEXT NOT NULL,
            label TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO mailbox_push (endpoint, p256dh, auth, origin, label, created_at, updated_at)
          VALUES (
            ${`https://127.0.0.1:${server.port}/legacy`},
            ${legacySub.p256dh},
            ${legacySub.auth},
            ${"https://box.tail1234.ts.net"},
            ${"Old Phone"},
            ${"2026-12-26T00:00:00.000Z"},
            ${"2026-12-26T00:00:00.000Z"}
          )
        `;

        const push = Context.get(
          yield* Layer.build(
            MailPush.layerWithOptions({
              transport: { allowedTestHosts: ["127.0.0.1"], ca: LOCALHOST_CERT },
            }).pipe(Layer.provide(Layer.succeedContext(deps))),
          ),
          MailPush.MailPush,
        );

        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0 });
        expect(hits).toEqual([]);
        expect(
          (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`)[0]?.count,
        ).toBe(0);

        const shortLived = yield* sessions.issue({
          subject: "expiring-phone",
          ttl: Duration.seconds(30),
        });
        const expiringSub = makeSubscriber();
        yield* push.subscribe(shortLived.sessionId, {
          endpoint: `https://127.0.0.1:${server.port}/expiring`,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: expiringSub.p256dh, auth: Redacted.make(expiringSub.auth) },
        });
        yield* TestClock.adjust(Duration.seconds(31));
        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0 });
        expect(hits).toEqual([]);
        expect(
          (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`)[0]?.count,
        ).toBe(0);

        const first = yield* sessions.issue({
          subject: "replaced-phone",
          method: "dpop-access-token",
          proofKeyThumbprint: "replace-key",
        });
        const replacedSub = makeSubscriber();
        const endpoint = `https://127.0.0.1:${server.port}/replaced`;
        yield* push.subscribe(first.sessionId, {
          endpoint,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: replacedSub.p256dh, auth: Redacted.make(replacedSub.auth) },
        });
        const replacement = yield* sessions.issue({
          subject: "replaced-phone",
          method: "dpop-access-token",
          proofKeyThumbprint: "replace-key",
          replaceActiveForSubjectAndMethod: true,
        });
        yield* push.subscribe(replacement.sessionId, {
          endpoint,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: replacedSub.p256dh, auth: Redacted.make(replacedSub.auth) },
        });
        const reached: Array<string> = [];
        const onReached = (device: string) => Effect.sync(() => void reached.push(device));
        expect(yield* push.notify(sampleNotice(), { reached, onReached })).toEqual({ reached: 1 });
        expect(reached).toEqual([endpoint]);
        expect(yield* push.notify(sampleNotice(), { reached, onReached })).toEqual({ reached: 0 });
        expect(hits).toEqual(["/replaced"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "removes 401/403/404/410 subscriptions, keeps 400/413 without retrying, and refuses redirects",
    () =>
      Effect.gen(function* () {
        const hits = new Map<string, number>();
        const pauses: Array<number> = [];
        let rejectMessageOnce = true;
        let serverPort = 0;
        const server = yield* startLocalPushService((req) => {
          hits.set(req.path, (hits.get(req.path) ?? 0) + 1);
          if (req.path === "/refused-400") return { status: rejectMessageOnce ? 400 : 201 };
          if (req.path === "/refused-401") return { status: 401 };
          if (req.path === "/refused-403") return { status: 403 };
          if (req.path === "/gone-404") return { status: 404 };
          if (req.path === "/gone-410") return { status: 410 };
          if (req.path === "/refused-413") return { status: rejectMessageOnce ? 413 : 201 };
          if (req.path === "/redirect") {
            return {
              status: 302,
              headers: { location: `https://127.0.0.1:${serverPort}/redirect-target` },
            };
          }
          return { status: 201 };
        });
        serverPort = server.port;

        const deps = yield* Layer.build(layerPushDeps());
        const sessions = Context.get(deps, SessionStore.SessionStore);
        const session = yield* sessions.issue({ subject: "owner" });
        const push = Context.get(
          yield* Layer.build(
            MailPush.layerWithOptions({
              transport: { allowedTestHosts: ["127.0.0.1"], ca: LOCALHOST_CERT },
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }).pipe(Layer.provide(Layer.succeedContext(deps))),
          ),
          MailPush.MailPush,
        );

        const deadPaths = ["/refused-401", "/refused-403", "/gone-404", "/gone-410"];
        const messageRefusedPaths = ["/refused-400", "/refused-413"];
        for (const path of [...deadPaths, ...messageRefusedPaths, "/redirect", "/healthy"]) {
          const sub = makeSubscriber();
          yield* push.subscribe(session.sessionId, {
            endpoint: `https://127.0.0.1:${server.port}${path}`,
            origin: "https://box.tail1234.ts.net",
            keys: { p256dh: sub.p256dh, auth: Redacted.make(sub.auth) },
          });
        }

        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 1 });
        for (const path of [...deadPaths, ...messageRefusedPaths]) {
          expect(hits.get(path), path).toBe(1);
        }
        expect(hits.get("/redirect")).toBe(1);
        expect(hits.get("/redirect-target")).toBeUndefined();
        expect(hits.get("/healthy")).toBe(1);
        expect(pauses).toEqual([]);

        const sql = Context.get(deps, SqlClient.SqlClient);
        const remaining = yield* sql<{ endpoint: string }>`
          SELECT endpoint FROM mailbox_push ORDER BY endpoint
        `;
        expect(remaining.map((row) => new URL(row.endpoint).pathname)).toEqual([
          "/healthy",
          "/redirect",
          "/refused-400",
          "/refused-413",
        ]);

        rejectMessageOnce = false;
        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 3 });
        for (const path of deadPaths) {
          expect(hits.get(path), path).toBe(1);
        }
        for (const path of messageRefusedPaths) {
          expect(hits.get(path), path).toBe(2);
        }
        expect(pauses).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "retries only 408, 429, 5xx, and transport failures with growing pauses and keeps the row",
    () =>
      Effect.gen(function* () {
        const pauses: Array<number> = [];
        const flakyStatuses = [408, 429, 201];
        let flakyAttempt = 0;
        let always503Hits = 0;

        const server = yield* startLocalPushService((req) => {
          if (req.path === "/flaky") {
            const status = flakyStatuses[flakyAttempt] ?? 201;
            flakyAttempt += 1;
            return { status };
          }
          always503Hits += 1;
          return { status: 503 };
        });

        const deps = yield* Layer.build(layerPushDeps());
        const sessions = Context.get(deps, SessionStore.SessionStore);
        const session = yield* sessions.issue({ subject: "owner" });
        const push = Context.get(
          yield* Layer.build(
            MailPush.layerWithOptions({
              transport: { allowedTestHosts: ["127.0.0.1"], ca: LOCALHOST_CERT },
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }).pipe(Layer.provide(Layer.succeedContext(deps))),
          ),
          MailPush.MailPush,
        );

        const flakySub = makeSubscriber();
        yield* push.subscribe(session.sessionId, {
          endpoint: `https://127.0.0.1:${server.port}/flaky`,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: flakySub.p256dh, auth: Redacted.make(flakySub.auth) },
        });

        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 1 });
        expect(flakyAttempt).toBe(3);
        expect(pauses).toEqual([1000, 2000]);

        pauses.length = 0;
        yield* push.unsubscribe({ endpoint: `https://127.0.0.1:${server.port}/flaky` });
        const brokenSub = makeSubscriber();
        yield* push.subscribe(session.sessionId, {
          endpoint: `https://127.0.0.1:${server.port}/always-503`,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: brokenSub.p256dh, auth: Redacted.make(brokenSub.auth) },
        });

        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0, retry: true });
        expect(always503Hits).toBe(4);
        expect(pauses).toEqual([1000, 2000, 4000]);

        pauses.length = 0;
        yield* push.notify(sampleNotice(), {
          reached: [],
          onReached: () => Effect.void,
          stillWanted: Effect.sync(() => always503Hits === 4),
        });
        expect(always503Hits).toBe(5);
        expect(pauses).toEqual([1000]);

        const sql = Context.get(deps, SqlClient.SqlClient);
        const kept = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`;
        expect(kept[0]?.count).toBe(1);

        yield* push.unsubscribe({ endpoint: `https://127.0.0.1:${server.port}/always-503` });
        pauses.length = 0;
        const closedPort = yield* Effect.scoped(
          startLocalPushService(() => ({ status: 201 })).pipe(Effect.map((s) => s.port)),
        );
        const transportSub = makeSubscriber();
        yield* push.subscribe(session.sessionId, {
          endpoint: `https://127.0.0.1:${closedPort}/closed`,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: transportSub.p256dh, auth: Redacted.make(transportSub.auth) },
        });
        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0, retry: true });
        expect(pauses).toEqual([1000, 2000, 4000]);
        const keptAfterTransport = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM mailbox_push
        `;
        expect(keptAfterTransport[0]?.count).toBe(1);
      }).pipe(Effect.scoped),
  );
});

describe("Mailbox.notify message text", () => {
  it.effect(
    "uses written.message for the first agent message, the newest body on follow-ups, and strips Markdown",
    () =>
      Effect.gen(function* () {
        yield* setTime("10:00:00");
        const notices = yield* Queue.unbounded<MailPush.MailNotice>();
        const writerLayer = Layer.succeed(MailWriter.MailWriter, {
          write: () =>
            Effect.succeed({
              title: "Deploy decision",
              message: "## Ready\n\n- Check `auth_sessions` and **[staging](https://example.com)**",
              writtenBy: "test-writer",
            }),
        });
        const pushLayer = Layer.succeed(MailPush.MailPush, {
          notify: (notice) => Queue.offer(notices, notice).pipe(Effect.as({ reached: 1 })),
          key: Effect.succeed({ publicKey: "test-key" }),
          subscribe: () => Effect.void,
          unsubscribe: () => Effect.void,
        });
        const services = yield* Layer.build(
          Layer.mergeAll(Mailbox.layer, MailArrivals.layer).pipe(
            Layer.provideMerge(Layer.mergeAll(MailStore.layer, MailFiles.layer, OutboxStore.layer)),
            Layer.provide(
              Layer.mergeAll(writerLayer, layerNoScreener, pushLayer, StillCopies.layerEmpty),
            ),
          ),
        );
        const mailbox = Context.get(services, Mailbox.Mailbox);
        const arrivals = Context.get(services, MailArrivals.MailArrivals);

        yield* arrivals.deliver({
          envelope: envelopeOf(mailId, {
            title: "Original title",
            body: "Raw **draft** body that should not replace written.message",
          }),
          key,
          arrivedOver: overLink,
        });
        yield* untilMailIs(mailbox, "open");
        const firstNotice = yield* Queue.take(notices);
        expect(firstNotice.title).toBe("Deploy decision");
        expect(firstNotice.message).toBe("Ready\nCheck auth_sessions and staging");

        yield* mailbox.reply(says("reply-1", words("Go ahead")));
        yield* TestClock.adjust("10 seconds");
        yield* arrivals.answers({
          asks: [{ mailId, key, after: 0, closedAt: null }],
          arrivals: [],
          waitSeconds: 0,
        });
        yield* arrivals.writeBack({
          mailId,
          key,
          message: {
            id: messageIdOf("follow-up"),
            at: at("10:05:00"),
            body: "> **Follow-up**: run `vp run check` and _verify_ ~~old~~ new",
          },
          files: [],
        });

        const secondNotice = yield* Queue.take(notices);
        expect(secondNotice.title).toBe("Deploy decision");
        expect(secondNotice.message).toBe("Follow-up: run vp run check and verify old new");
      }).pipe(Effect.scoped, Effect.provide(layerMachine)),
  );
});
