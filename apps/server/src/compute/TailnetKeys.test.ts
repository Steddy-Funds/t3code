import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as TailnetKeys from "./TailnetKeys.ts";

const client = { id: "made-up-id", secret: "made-up-secret" };

const parts = Effect.fnUntraced(function* (status: number) {
  const sent: Array<{ readonly line: string; readonly body: string }> = [];
  let stored = Option.none<Uint8Array>();
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const { body, method, url } = request;
      sent.push({
        line: `${method} ${new URL(url).pathname}`,
        body: body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "",
      });
      const answer = url.endsWith("/token")
        ? { access_token: "made-up-token" }
        : { id: "k1", key: ["tskey", "auth", "made", "up"].join("-") };
      return HttpClientResponse.fromWeb(request, Response.json(answer, { status }));
    }),
  );
  const unexpected = () => Effect.die("unexpected secret");
  const keys = yield* TailnetKeys.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(ServerSecretStore, {
          get: () => Effect.sync(() => stored),
          set: (_, value) => Effect.sync(() => void (stored = Option.some(value))),
          create: unexpected,
          getOrCreateRandom: unexpected,
          remove: () => Effect.sync(() => void (stored = Option.none())),
        }),
      ),
    ),
  );
  return { keys, sent };
});

it.effect("makes a key that is good for one short-lived machine of the level it is for", () =>
  Effect.gen(function* () {
    const { keys, sent } = yield* parts(200);
    assert.equal((yield* Effect.flip(keys.makeKey("full"))).code, "not_found");
    yield* keys.save(client);
    // One of each level was made to see that the client may, and is gone again.
    assert.deepEqual(
      sent.map(({ line }) => line.replace("/api/v2/", "")),
      [
        "POST oauth/token",
        "POST tailnet/-/keys",
        "DELETE tailnet/-/keys/k1",
        "POST tailnet/-/keys",
        "DELETE tailnet/-/keys/k1",
      ],
    );
    const key = yield* keys.makeKey("limited");
    assert.notInclude(String(key), "made");
    assert.include(Redacted.value(key), "made");
    const { expirySeconds, capabilities } = JSON.parse(sent.at(-1)!.body);
    assert.equal(expirySeconds, 300);
    assert.deepEqual(capabilities.devices.create, {
      reusable: false,
      ephemeral: true,
      preauthorized: true,
      tags: ["tag:t3-sandbox"],
    });
  }),
);

it.effect("doesn't save a client that Tailscale refuses, and says nothing of its secret", () =>
  Effect.gen(function* () {
    const { keys } = yield* parts(401);
    const refused = yield* Effect.flip(keys.save(client));
    assert.equal(refused.code, "denied");
    assert.notInclude(JSON.stringify(refused), "made-up");
    assert.isFalse(yield* keys.saved);
  }),
);
