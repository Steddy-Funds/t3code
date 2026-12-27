// oxlint-disable effecttsgo/node-builtin-import -- The fixture terminates real TLS and verifies the ES256 signature.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { MailApnsKey } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MailApns from "./MailApns.ts";
import { at, layerMachine, mailId, setTime } from "./Mailbox.testkit.ts";

const readKey = Schema.decodeUnknownEffect(MailApnsKey);
const fixture = (file: string) =>
  NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "../peer/fixtures", file));
const cert = fixture("localhost-cert.pem");
const phone = {
  kind: "iphone",
  id: "phone",
  name: "Phone",
  bundleId: "app.example",
  token: Redacted.make("ab".repeat(32)),
  environment: "sandbox",
} as const;
const alert = { mailId, sender: "Agent", badge: 2, queuedAt: at("10:00:00") };

interface Request {
  readonly headers: NodeHttp2.IncomingHttpHeaders;
  readonly payload: unknown;
}

type Response = "drop" | "hang" | { readonly status: number; readonly reason?: string };

const fixtureApns = Effect.fnUntraced(function* (...responses: ReadonlyArray<Response>) {
  const requests: Request[] = [];
  const hosts: string[] = [];
  const received = yield* Queue.unbounded<number>();
  const server = NodeHttp2.createSecureServer({ cert, key: fixture("localhost-key.pem") });
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => {
      requests.push({ headers, payload: JSON.parse(body) });
      Queue.offerUnsafe(received, requests.length);
      const response = responses[requests.length - 1] ?? { status: 200 };
      if (response === "hang") return;
      if (response === "drop") {
        stream.session?.destroy();
        return;
      }
      stream.respond({ ":status": response.status });
      stream.end(response.reason ? JSON.stringify({ reason: response.reason }) : "");
    });
  });
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") return resume(Effect.die("No APNs port"));
        resume(Effect.succeed(address.port));
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );
  const layer = MailApns.layerWithConnection((host) => {
    hosts.push(host);
    return NodeHttp2.connect(`https://127.0.0.1:${port}`, { ca: cert, servername: "localhost" });
  });
  const start = Effect.map(Layer.build(Layer.fresh(layer)), (ctx) =>
    Context.get(ctx, MailApns.MailApns),
  );
  const apns = yield* start;
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const key = yield* readKey({
    keyId: "K".repeat(10),
    teamId: "T".repeat(10),
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }),
  });
  yield* apns.setKey(key);
  return { requests, hosts, received, apns, key, publicKey, start };
});

const jwt = (request: Request) => String(request.headers.authorization).replace(/^bearer /, "");

describe("mail to Apple over HTTP/2", () => {
  it.effect(
    "keeps the signing key across restarts, signs private alerts, refreshes and clears the badge silently",
    () =>
      Effect.gen(function* () {
        yield* setTime("10:00:00");
        const { requests, hosts, key, publicKey, start } = yield* fixtureApns();
        const { getEnvironmentId } = yield* ServerEnvironment.ServerEnvironmentIdentity;
        const environmentId = yield* getEnvironmentId;
        const apns = yield* start;
        assert.isTrue(yield* apns.hasKey);
        const invalid = yield* Effect.flip(
          apns.setKey({ ...key, privateKey: Redacted.make("invalid") }),
        );
        assert.strictEqual(invalid.operation, "apns.invalidKey");
        assert.strictEqual(yield* apns.send(phone, alert, Effect.succeed(true)), "sent");
        const [first] = requests;
        assert.isDefined(first);
        const iat = Date.parse(at("10:00:00")) / 1000;
        assert.include(first.headers, {
          ":method": "POST",
          ":path": `/3/device/${Redacted.value(phone.token)}`,
          "apns-topic": phone.bundleId,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-collapse-id": mailId,
          "apns-expiration": String(iat + 86_400),
        });
        assert.deepStrictEqual(first.payload, {
          mailId,
          queuedAt: at("10:00:00"),
          environmentId,
          aps: { alert: { title: "New mail", body: "Agent" }, badge: 2, sound: "default" },
        });
        const [header, payload, signature] = jwt(first).split(".");
        assert.deepStrictEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), {
          alg: "ES256",
          kid: Redacted.value(key.keyId),
        });
        assert.deepStrictEqual(JSON.parse(Buffer.from(payload!, "base64url").toString()), {
          iss: Redacted.value(key.teamId),
          iat,
        });
        assert.isTrue(
          NodeCrypto.verify(
            "sha256",
            Buffer.from(`${header}.${payload}`),
            { key: publicKey, dsaEncoding: "ieee-p1363" },
            Buffer.from(signature!, "base64url"),
          ),
        );
        yield* TestClock.adjust("40 minutes");
        const quiet = { badge: 0, clearedMailIds: [mailId] };
        yield* apns.send({ ...phone, environment: "production" }, quiet, Effect.succeed(true));
        assert.deepStrictEqual(hosts, [
          "https://api.sandbox.push.apple.com",
          "https://api.push.apple.com",
        ]);
        assert.strictEqual(jwt(requests[1]!), jwt(first));
        assert.include(requests[1]!.headers, { "apns-priority": "5", "apns-push-type": "alert" });
        assert.deepStrictEqual(requests[1]!.payload, {
          environmentId,
          clearedMailIds: [mailId],
          aps: { badge: 0, "content-available": 1 },
        });
        yield* TestClock.adjust("10 minutes");
        yield* apns.send(phone, alert, Effect.succeed(true));
        assert.notStrictEqual(jwt(requests[2]!), jwt(first));
        yield* apns.setKey(null);
        const cleared = yield* start;
        assert.isFalse(yield* cleared.hasKey);
        assert.strictEqual(yield* cleared.send(phone, alert, Effect.succeed(true)), "cancelled");
        assert.lengthOf(requests, 3);
      }).pipe(
        Effect.provide(ServerEnvironment.layerIdentity.pipe(Layer.provideMerge(layerMachine))),
      ),
  );

  it.effect("renews an expired JWT once, and retires only unregistered or invalid tokens", () =>
    Effect.gen(function* () {
      const { apns, requests } = yield* fixtureApns(
        { status: 403, reason: "ExpiredProviderToken" },
        { status: 200 },
        { status: 400, reason: "BadDeviceToken" },
        { status: 410, reason: "Unregistered" },
        { status: 403, reason: "InvalidProviderToken" },
      );
      const send = apns.send(phone, alert, Effect.succeed(true));
      assert.strictEqual(yield* send, "sent");
      assert.notStrictEqual(jwt(requests[0]!), jwt(requests[1]!));
      assert.strictEqual(yield* send, "invalid");
      assert.strictEqual(yield* send, "invalid");
      assert.strictEqual(yield* send, "failed");
      assert.lengthOf(requests, 5);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("discards an HTTP/2 session that accepts a request and never answers it", () =>
    Effect.gen(function* () {
      const { apns, hosts, received } = yield* fixtureApns("hang");
      const sending = yield* apns.send(phone, alert, Effect.succeed(true)).pipe(Effect.forkChild);
      assert.strictEqual(yield* Queue.take(received), 1);
      yield* TestClock.adjust("11 seconds");
      assert.strictEqual(yield* Fiber.join(sending), "sent");
      assert.lengthOf(hosts, 2);
    }).pipe(Effect.scoped, Effect.provide(layerMachine)),
  );

  it.effect("reports temporary failures for the mailbox to retry with current state", () =>
    Effect.gen(function* () {
      const { apns, requests, received } = yield* fixtureApns("hang", "hang", "hang", "hang", {
        status: 429,
      });
      const sending = yield* apns.send(phone, alert, Effect.succeed(true)).pipe(Effect.forkChild);
      for (const delay of [11, 12, 14, 10]) {
        yield* Queue.take(received);
        yield* TestClock.adjust(delay * 1000);
      }
      assert.strictEqual(yield* Fiber.join(sending), "retry");
      assert.lengthOf(requests, 4);
      const badge = { badge: 1, clearedMailIds: [mailId] };
      assert.strictEqual(yield* apns.send(phone, badge, Effect.succeed(true)), "retry");
      assert.lengthOf(requests, 5);
    }).pipe(Effect.scoped, Effect.provide(layerMachine)),
  );

  it.effect("renews an expired provider token for a clear too", () =>
    Effect.gen(function* () {
      const { apns, requests } = yield* fixtureApns(
        { status: 403, reason: "ExpiredProviderToken" },
        { status: 200 },
      );
      const clear = { badge: 0, clearedMailIds: [mailId] };
      assert.strictEqual(yield* apns.send(phone, clear, Effect.succeed(true)), "sent");
      assert.notStrictEqual(jwt(requests[0]!), jwt(requests[1]!));
      assert.deepStrictEqual(requests[1]!.payload, requests[0]!.payload);
    }).pipe(Effect.scoped, Effect.provide(layerMachine)),
  );

  it.live.each<Response>([{ status: 429, reason: "TooManyRequests" }, "drop"])(
    "retries %j on the local HTTP/2 server",
    (response) =>
      Effect.gen(function* () {
        const { apns, requests } = yield* fixtureApns(response);
        assert.strictEqual(yield* apns.send(phone, alert, Effect.succeed(true)), "sent");
        assert.lengthOf(requests, 2);
      }).pipe(Effect.scoped, Effect.provide(layerMachine)),
  );
});
