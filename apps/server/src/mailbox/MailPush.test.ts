// oxlint-disable effecttsgo/node-builtin-import -- Tests run a real localhost HTTPS push service and generate P-256 subscriber keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { MailId, MailPushSubscription } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MailPush from "./MailPush.ts";
import {
  buildDeclarativePushPayload,
  decryptWebPushPayload,
  encryptWebPushPayload,
  verifyVapidAuthorization,
} from "./mailPushCrypto.ts";
import {
  isAllowedPushServiceHost,
  makePushTransport,
  parsePushEndpoint,
} from "./mailPushEndpoint.ts";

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

const layerPushDeps = () =>
  Layer.mergeAll(
    SqlitePersistence.layerMemory,
    ServerSecretStore.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mail-push-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
    ),
  );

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
      const sql = yield* SqlClient.SqlClient;
      const sub = makeSubscriber();

      for (const endpoint of [
        "https://127.0.0.1/push",
        "https://localhost/push",
        "https://169.254.169.254/push",
        "https://example.com/push",
      ]) {
        const error = yield* Effect.flip(
          push.subscribe({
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
    "persists VAPID keys across restarts and delivers encrypted declarative push payloads",
    () =>
      Effect.gen(function* () {
        const received: Array<CapturedPushRequest> = [];
        const server = yield* startLocalPushService((req) => {
          received.push(req);
          return { status: 201 };
        });

        const deps = yield* Layer.build(layerPushDeps());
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

        yield* restartedInstance.subscribe({
          endpoint: endpoint1,
          origin: "https://box.tail1234.ts.net:443",
          keys: { p256dh: phone1.p256dh, auth: Redacted.make(phone1.auth) },
          label: "iPhone",
        });
        yield* restartedInstance.subscribe({
          endpoint: endpoint1,
          origin: "https://box.tail1234.ts.net",
          keys: { p256dh: phone1Updated.p256dh, auth: Redacted.make(phone1Updated.auth) },
          label: "iPhone 16",
        });
        yield* restartedInstance.subscribe({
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
        ) as { readonly notification: { readonly navigate: string } };
        expect(encodedPayload.notification.navigate).toBe(
          "https://box.tail1234.ts.net/mailbox/mail%2Fwith%20space%261",
        );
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
    "removes 404 and 410 subscriptions immediately without retrying and refuses redirects",
    () =>
      Effect.gen(function* () {
        const hits = new Map<string, number>();
        let serverPort = 0;
        const server = yield* startLocalPushService((req) => {
          hits.set(req.path, (hits.get(req.path) ?? 0) + 1);
          if (req.path === "/gone-404") return { status: 404 };
          if (req.path === "/gone-410") return { status: 410 };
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
        const push = Context.get(
          yield* Layer.build(
            MailPush.layerWithOptions({
              transport: { allowedTestHosts: ["127.0.0.1"], ca: LOCALHOST_CERT },
            }).pipe(Layer.provide(Layer.succeedContext(deps))),
          ),
          MailPush.MailPush,
        );

        for (const path of ["/gone-404", "/gone-410", "/redirect", "/healthy"]) {
          const sub = makeSubscriber();
          yield* push.subscribe({
            endpoint: `https://127.0.0.1:${server.port}${path}`,
            origin: "https://box.tail1234.ts.net",
            keys: { p256dh: sub.p256dh, auth: Redacted.make(sub.auth) },
          });
        }

        expect(yield* push.notify(sampleNotice())).toEqual({ reached: 1 });
        expect(hits.get("/gone-404")).toBe(1);
        expect(hits.get("/gone-410")).toBe(1);
        expect(hits.get("/redirect")).toBe(1);
        expect(hits.get("/redirect-target")).toBeUndefined();
        expect(hits.get("/healthy")).toBe(1);

        const sql = Context.get(deps, SqlClient.SqlClient);
        const remaining = yield* sql<{ endpoint: string }>`
        SELECT endpoint FROM mailbox_push ORDER BY endpoint
      `;
        expect(remaining.map((row) => new URL(row.endpoint).pathname)).toEqual([
          "/healthy",
          "/redirect",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("retries transient failures with growing pauses and never throws when all fail", () =>
    Effect.gen(function* () {
      const pauses: Array<number> = [];
      const flakyStatuses = [503, 500, 201];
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
      yield* push.subscribe({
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
      yield* push.subscribe({
        endpoint: `https://127.0.0.1:${server.port}/always-503`,
        origin: "https://box.tail1234.ts.net",
        keys: { p256dh: brokenSub.p256dh, auth: Redacted.make(brokenSub.auth) },
      });

      expect(yield* push.notify(sampleNotice())).toEqual({ reached: 0 });
      expect(always503Hits).toBe(4);
      expect(pauses).toEqual([1000, 2000, 4000]);

      const sql = Context.get(deps, SqlClient.SqlClient);
      const kept = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM mailbox_push`;
      expect(kept[0]?.count).toBe(1);
    }).pipe(Effect.scoped),
  );
});
