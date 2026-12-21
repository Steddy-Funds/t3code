import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { signInEnvironment } from "../orchestration-v2/Adapters/ComputeClaude.ts";
import { harnessProfile } from "./HarnessProfile.ts";

const HOUR = 3_600_000;
const claudeLogin = (name: string, expiresAt: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `${name}-access`,
      refreshToken: `${name}-refresh`,
      expiresAt,
      subscriptionType: "max",
    },
    mcpOAuth: { other: "other-secret" },
  });
const codexLogin = (name: string, expiresAt: number) => {
  const claims = Buffer.from(JSON.stringify({ exp: expiresAt / 1000, name })).toString("base64url");
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { id_token: "id", access_token: `h.${claims}.s`, refresh_token: `${name}-refresh` },
  });
};

const mainLogin = Effect.fn(function* (provider: "claude" | "codex", raw: string) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-main-login-" });
  const name = provider === "claude" ? ".credentials.json" : "auth.json";
  const file = `${home}/${name}`;
  yield* fs.writeFileString(file, raw);
  return { fs, home, name, file };
});

const harnesses = [
  { provider: "claude", login: claudeLogin },
  { provider: "codex", login: codexLogin },
] as const;

it.effect.each(harnesses)(
  "gives a bound $provider session a login that cannot renew or replace main's",
  ({ provider, login }) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const raw = login("first", now + HOUR);
      const { fs, home, name, file } = yield* mainLogin(provider, raw);
      const { profile, env } = yield* harnessProfile(fs, provider, {}, home);
      const copy = `${profile}/${name}`;
      const held = yield* fs.readFileString(copy);
      assert.notInclude(held, "first-refresh");
      assert.notInclude(held, "other-secret");
      assert.notInclude(JSON.stringify(env), "first");
      assert.equal((yield* fs.stat(copy)).mode & 0o777, 0o600);

      // What a harness does when it renews or drops its login: write, replace, then remove it.
      yield* fs.writeFileString(copy, "written by the session");
      yield* fs.writeFileString(`${copy}.new`, "replaced by the session");
      yield* fs.rename(`${copy}.new`, copy);
      yield* fs.remove(copy);
      assert.equal(yield* fs.readFileString(file), raw);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(harnesses)(
  "lets main renew a $provider login near its end, once, or refuses the session",
  ({ provider, login }) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { fs, home, name, file } = yield* mainLogin(provider, login("old", now + 60_000));
      let checks = 0;
      const refused = yield* harnessProfile(
        fs,
        provider,
        {},
        home,
        Effect.sync(() => checks++),
      ).pipe(Effect.flip);
      assert.equal(checks, 1);
      assert.include(refused.detail, "has expired and couldn’t be renewed");

      const renewed = login("new", now + HOUR);
      const { profile } = yield* harnessProfile(
        fs,
        provider,
        {},
        home,
        fs.writeFileString(file, renewed).pipe(Effect.orDie),
      );
      assert.notInclude(yield* fs.readFileString(`${profile}/${name}`), 'refresh"');
      assert.equal(yield* fs.readFileString(file), renewed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a macOS Keychain sign-in but accepts an API key", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const refused = yield* harnessProfile(fs, "claude", {}, "/missing").pipe(Effect.flip);
    assert.include(refused.detail, "Keychain");
    const { env } = yield* harnessProfile(fs, "claude", { ANTHROPIC_API_KEY: "key" }, "/missing");
    assert.equal(env.ANTHROPIC_API_KEY, "key");
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provide(NodeServices.layer),
  ),
);

it("follows the sign-in in Claude's settings and refuses one a sandbox cannot use", () => {
  assert.deepInclude(signInEnvironment({ A: "1" }, { env: { ANTHROPIC_AUTH_TOKEN: "x" } }), {
    A: "1",
    ANTHROPIC_AUTH_TOKEN: "x",
  });
  for (const settings of [{ apiKeyHelper: "cmd" }, { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }])
    assert.property(signInEnvironment({}, settings), "detail");
});
