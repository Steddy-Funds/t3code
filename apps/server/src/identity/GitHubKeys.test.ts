import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Roster from "./IdentityRoster.ts";
import * as GitHub from "./GitHubKeys.ts";
import { key, at } from "./signing.testkit.ts";

const lookup = (
  respond: (url: string) => Response | undefined,
  options?: GitHub.GitHubKeysOptions,
) =>
  GitHub.make(options).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const response = respond(request.url);
        return response === undefined
          ? Effect.never
          : Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
    ),
  );

it.effect("uses the GitHub API or the matching key in a public bundle, never changing trust", () =>
  Effect.gen(function* () {
    const a = yield* key("ash");
    const b = yield* key("brook");
    const urls: string[] = [];
    const api = "https://api.github.com/users/test-signer/gpg_keys";
    const bundle = "https://github.com/test-signer.gpg";
    const item = {
      key_id: a.fingerprint.slice(-16),
      raw_key: a.publicKey,
      created_at: at(1),
      expires_at: null,
      emails: [{ email: "ash@example.test", verified: true }],
      can_sign: true,
      subkeys: [],
    };
    const github = yield* lookup((url) => {
      urls.push(url);
      return Response.json([item]);
    });
    const query = { username: "test-signer", fingerprint: a.fingerprint };
    expect((yield* github.checkPublished(query)).published).toBe(true);
    expect((yield* github.checkPublished({ ...query, fingerprint: b.fingerprint })).published).toBe(
      false,
    );
    expect(urls).toEqual([api, api]);
    const fallback = yield* lookup((url) => {
      urls.push(url);
      return url === api
        ? Response.json([{ ...item, raw_key: null }])
        : new Response(`${b.publicKey}\n${a.publicKey}`);
    });
    const keys = yield* fallback.fetchForUser(query.username);
    expect(keys.map((k) => k.fingerprint)).toEqual([a.fingerprint, b.fingerprint]);
    expect(urls.slice(2)).toEqual([api, bundle]);
    expect((yield* Roster.IdentityRoster.use((r) => r.current)).keys).toEqual([]);
  }).pipe(Effect.provide(Roster.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
);

it.effect("rejects invalid logins before opening a URL", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const github = yield* lookup((url) => {
      urls.push(url);
      return Response.json([]);
    });
    for (const login of [
      "-bad",
      "bad-",
      "a--b",
      "../test",
      "a/b",
      "x".repeat(40),
      "",
      "a b",
      "a_b",
    ]) {
      expect((yield* Effect.flip(github.fetchForUser(login))).code).toBe("invalid_input");
    }
    expect(urls).toEqual([]);
  }),
);

it.effect.each([403, 404, 429])("maps HTTP %i to a typed lookup error", (status) =>
  Effect.gen(function* () {
    const github = yield* lookup(() => new Response(null, { status }));
    expect((yield* Effect.flip(github.fetchForUser("ash"))).code).toBe(
      status === 404 ? "not_found" : "github_unavailable",
    );
  }),
);
it.effect("bounds both declared and streamed sizes and interrupts a stalled request", () =>
  Effect.gen(function* () {
    for (const response of [
      new Response("[]", { headers: { "content-length": "100" } }),
      new Response("[]         "),
    ]) {
      const github = yield* lookup(() => response, { maxResponseBytes: 5 });
      expect((yield* Effect.flip(github.fetchForUser("ash"))).code).toBe("github_unavailable");
    }
    const stalled = yield* lookup(() => undefined, { timeout: "1 second" });
    const result = yield* stalled.fetchForUser("ash").pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    expect((yield* Fiber.join(result)).code).toBe("github_unavailable");
  }),
);
