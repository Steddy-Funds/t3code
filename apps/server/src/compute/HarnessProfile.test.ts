import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { parse } from "smol-toml";

import { signInEnvironment } from "../orchestration-v2/Adapters/ComputeClaude.ts";
import { codexApiAddress, codexRoute } from "./CodexRoute.ts";
import { harnessEnvironment, harnessProfile, isRefused } from "./HarnessProfile.ts";
import { readUserInstructions } from "./workspace/Instructions.ts";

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
      let removals = 0;
      // The first removal finds the harness still writing.
      const slow: FileSystem.FileSystem = {
        ...fs,
        remove: (path, options) =>
          Effect.suspend(() => fs.remove(path, ++removals === 1 ? {} : options)),
      };
      const scope = yield* Scope.make();
      const { profile, env } = yield* harnessProfile(slow, provider, {}, home).pipe(
        Scope.provide(scope),
      );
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

      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      while (!closing.pollUnsafe()) yield* TestClock.adjust("1 second");
      yield* Fiber.join(closing);
      assert.isFalse(yield* fs.exists(profile));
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

const codexHome = Effect.fn(function* (config: string) {
  const fs = yield* FileSystem.FileSystem;
  const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-route-" });
  yield* fs.writeFileString(`${homePath}/config.toml`, config);
  return { fs, homePath };
});

it.effect(
  "takes only the model route from Codex's settings, with no login beside its own key",
  () =>
    Effect.gen(function* () {
      const { fs, homePath } = yield* codexHome(`
model_provider = "other"
chatgpt_base_url = "https://chat.example"
developer_instructions = "host rule"
[features]
hooks = true
[mcp_servers.host]
command = "host-tool"
[projects."/host"]
trust_level = "trusted"
[model_providers.gateway]
name = "Gateway"
base_url = "https://old.example/v1"
wire_api = "responses"
experimental_bearer_token = "table-token"
requires_openai_auth = true
env_http_headers = { X-Team = "TEAM" }
[model_providers.other]
name = "Other"
experimental_bearer_token = "other-token"
`);
      const source = { TEAM: "blue", OPENAI_API_KEY: "unused", CODEX_HOME: "/elsewhere" };
      const launchArgs = `-c model_provider=gateway --config 'model_providers.gateway.base_url="https://new.example/v1"' -c mcp_servers.more.command=more --enable hooks`;
      const route = yield* codexRoute(fs, source, { homePath, launchArgs });
      const isolated = yield* harnessProfile(fs, "codex", source, homePath, Effect.void, route);
      const file = `${isolated.profile}/config.toml`;
      assert.deepEqual(parse(yield* fs.readFileString(file)), {
        model_provider: "gateway",
        chatgpt_base_url: "https://chat.example",
        model_providers: {
          gateway: {
            name: "Gateway",
            base_url: "https://new.example/v1",
            wire_api: "responses",
            experimental_bearer_token: "table-token",
            requires_openai_auth: true,
            env_http_headers: { "X-Team": "TEAM" },
          },
        },
      });
      assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
      assert.equal(isolated.env.TEAM, "blue");
      assert.isUndefined(isolated.env.OPENAI_API_KEY);
      assert.notInclude(JSON.stringify(isolated.env), "table-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("knows the address Codex sends its model calls to, unless a set key goes first", () =>
  Effect.gen(function* () {
    const table = `[model_providers.gw]\nname = "gw"\nbase_url = "https://gw.example/v1"\n`;
    for (const [config, launchArgs, address] of [
      [`model_provider = "gw"\n${table}`, "", "https://gw.example/v1"],
      [table, "", undefined],
      [table, "-c model_provider=gw", "https://gw.example/v1"],
      ["model_provider = oops", "", undefined],
      [`model_provider = "my.gw"\n${table.replace("gw]", '"my.gw"]')}`, "", undefined],
      [`model_provider = "gw"\n${table}env_key = "OWN_KEY"\n`, "", undefined],
    ] as const) {
      const { fs, homePath } = yield* codexHome(config);
      assert.equal(yield* codexApiAddress(fs, {}, { homePath, launchArgs }), address);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a Codex route it cannot read or sign in to, without quoting it", () =>
  Effect.gen(function* () {
    const open = Effect.fn(function* (config: string, launchArgs = "") {
      const { fs, homePath } = yield* codexHome(config).pipe(Effect.orDie);
      const route = yield* codexRoute(fs, {}, { homePath, launchArgs });
      return yield* harnessProfile(fs, "codex", {}, homePath, Effect.void, route);
    });
    const table = (rest: string) => `model_provider = "gw"\n[model_providers.gw]\n${rest}`;
    for (const [config, reason] of [
      [table('experimental_bearer_token = "secret"\nbase_url = oops'), "couldn’t read"],
      ['model_provider = "gone"', "couldn’t read"],
      [table("base_url = 1\nenv_key = 2"), "couldn’t read"],
      [table('auth = { command = "print-token" }'), "helper command"],
      ['model_provider = "amazon-bedrock"', "cloud platform"],
      ["", "needs a Codex account sign-in"],
      [table("requires_openai_auth = true"), "needs a Codex account sign-in"],
    ] as const) {
      const refused = yield* open(config).pipe(Effect.flip);
      assert.include(refused.detail, reason);
      assert.notInclude(JSON.stringify(refused), "secret");
    }
    assert.include(
      (yield* open("", "-c model_provider=gone").pipe(Effect.flip)).detail,
      "couldn’t read",
    );
    yield* open(table('env_key = "KEY"'));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("follows the sign-in in Claude's settings and refuses one a sandbox cannot use", () => {
  assert.deepInclude(signInEnvironment({ A: "1" }, { env: { ANTHROPIC_AUTH_TOKEN: "x" } }), {
    A: "1",
    ANTHROPIC_AUTH_TOKEN: "x",
  });
  const route = {
    ANTHROPIC_BASE_URL: "https://gateway.example",
    ANTHROPIC_CUSTOM_HEADERS: "X-Team: blue",
    https_proxy: "http://proxy.example",
  };
  const settings = signInEnvironment({ https_proxy: route.https_proxy }, { env: route });
  assert(!isRefused(settings));
  assert.deepInclude(harnessEnvironment(settings, "/empty", "claude"), route);
  for (const settings of [{ apiKeyHelper: "cmd" }, { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }])
    assert.property(signInEnvironment({}, settings), "detail");
});

it.each([
  { name: "ANTHROPIC_AUTH_TOKEN", runs: true },
  { name: "ANTHROPIC_API_KEY", runs: true },
  { name: "CLAUDE_CODE_OAUTH_TOKEN", runs: false },
])("starts on $name beside a key helper only if Claude sends it then", ({ name, runs }) => {
  const helper = { apiKeyHelper: "cmd" };
  const key = { [name]: "own" };
  assert.equal(!isRefused(signInEnvironment(key, helper)), runs);
  assert.equal(!isRefused(signInEnvironment({}, { ...helper, env: key })), runs);
  for (const blank of ["", " "])
    assert(isRefused(signInEnvironment(key, { ...helper, env: { [name]: blank } })));
  assert(isRefused(signInEnvironment({ ...key, CLAUDE_CODE_USE_BEDROCK: "1" }, helper)));
});

it.effect("gives a session the user's own instructions, with what Claude imports into them", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const user = yield* fs.makeTempDirectoryScoped({ prefix: "t3-user-" });
    const home = `${user}/work`;
    yield* fs.makeDirectory(`${home}/rules`, { recursive: true });
    const write = (path: string, text: string) => fs.writeFileString(`${user}/${path}`, text);
    const read = (provider: "claude" | "codex") =>
      readUserInstructions(fs, provider, home).pipe(
        Effect.provideService(HostProcess.HomeDirectory, user),
      );
    assert.equal(yield* read("claude"), "");
    yield* write(
      "work/CLAUDE.md",
      `Mine. @${user}/absolute.md @~/tilde.md @rules/near.md @rules @missing.md @~/.netrc \`@~/code.md\``,
    );
    yield* write("absolute.md", "Absolute.");
    yield* write("tilde.md", "Tilde.");
    yield* write("work/rules/near.md", "Near. @next.md");
    yield* write("work/rules/next.md", "Next.");
    yield* write(".netrc", "Secret.");
    yield* write("code.md", "Code.");
    const claude = yield* read("claude");
    for (const text of ["Mine.", "Absolute.", "Tilde.", "Near.", "Next."])
      assert.include(claude, text);
    assert.notMatch(claude, /Secret|Code\./);
    assert.match(claude, /on the machine that runs T3\. It does not exist in this sandbox/);

    yield* write("work/AGENTS.md", "Agents. @rules/near.md");
    const codex = yield* read("codex");
    assert.include(codex, "Agents.");
    assert.notMatch(codex, /Mine|Near\./);
    yield* write("work/AGENTS.override.md", "Override.");
    assert.notInclude(yield* read("codex"), "Agents.");
    yield* write("work/AGENTS.override.md", "x".repeat(200_001));
    assert.equal((yield* read("codex").pipe(Effect.flip)).reason, "quota");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
