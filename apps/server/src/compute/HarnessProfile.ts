import type { ProviderDriverKind, ProviderSessionId } from "@t3tools/contracts";
import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The adapter factory accepts a file system without an Effect Path layer.
import * as NodePath from "node:path";

type Harness = "codex" | "claude";
const label = { codex: "Codex", claude: "Claude" };

/** Why a sandbox session cannot start, in words the user reads. */
export class HarnessRefused extends Schema.TaggedError<HarnessRefused>()("HarnessRefused", {
  detail: Schema.String,
  requiresSignIn: Schema.optionalKey(Schema.Literal(true)),
}) {
  override get message() {
    return this.detail;
  }
}
export const isRefused = Schema.is(HarnessRefused);

/** An open failure whose cause is the refusal's own text, which the thread shows. */
export const harnessOpenError = (
  driver: ProviderDriverKind,
  { providerSessionId }: { readonly providerSessionId: ProviderSessionId },
  cause: unknown,
) =>
  new ProviderAdapterOpenSessionError({
    driver,
    providerSessionId,
    ...(isRefused(cause) && cause.requiresSignIn ? { requiresSignIn: true } : {}),
    cause: isRefused(cause) ? cause.detail : cause,
  });

const readsHost = () =>
  new HarnessRefused({
    detail:
      "Agent settings on this server would apply inside the sandbox session, so it can’t start there.",
  });

export const signsInElsewhere = (provider: Harness) =>
  new HarnessRefused({
    requiresSignIn: true,
    detail: `This ${label[provider]} provider signs in through a helper command or a cloud platform, which a sandbox thread can’t use. Choose a ${label[provider]} provider with an account sign-in or an API key.`,
  });

/** What the installed harness says it is. A session never starts on one that doesn't say. */
export const harnessVersion = Effect.fn("Compute.harnessVersion")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  provider: Harness,
  binary: string,
  { cwd, env }: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) {
  const options = { cwd, env, extendEnv: false, forceKillAfter: "2 seconds" as const };
  const version = yield* spawner.string(ChildProcess.make(binary, ["--version"], options)).pipe(
    Effect.timeout("30 seconds"),
    // A wrapper may print other versions first.
    Effect.map(
      (text) =>
        (/\d+\.\d+\.\d+(?=\S* \(Claude Code\))/.exec(text) ?? /\d+\.\d+\.\d+/.exec(text))?.[0],
    ),
    Effect.orElseSucceed(() => undefined),
  );
  return (
    version ??
    (yield* new HarnessRefused({
      detail: `${label[provider]} did not report its version on this server, so the sandbox thread can’t start. Check the ${label[provider]} path in Settings, then send the message again.`,
    }))
  );
});

// Codex's app-server reads no key variable of its own; its model route names the ones it needs.
const loginVariables = {
  codex: [],
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
};
const routeVariables = {
  codex: ["CODEX_CA_CERTIFICATE"],
  claude: ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"],
};
const proxyVariables = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];

/** What a harness needs of its provider's model route beyond its own variables. */
interface ModelRoute {
  readonly config?: string;
  readonly variables: ReadonlyArray<string>;
  readonly needsLogin: boolean;
}

const OWN_LOGIN: ModelRoute = { variables: [], needsLogin: true };

const homeFolder = { codex: ".codex", claude: ".claude" };

export const harnessHome = (
  provider: Harness,
  source: NodeJS.ProcessEnv,
  configuredHome: string | undefined,
) =>
  configuredHome ||
  (provider === "codex" ? source.CODEX_HOME : source.CLAUDE_CONFIG_DIR) ||
  (source.HOME ? NodePath.join(source.HOME, homeFolder[provider]) : undefined);

export function harnessEnvironment(
  source: NodeJS.ProcessEnv,
  home: string,
  provider: Harness,
  variables: ReadonlyArray<string> = [],
) {
  const env: NodeJS.ProcessEnv = {};
  for (const variable of [
    ...variables,
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TZ",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    ...loginVariables[provider],
    ...routeVariables[provider],
    ...proxyVariables,
    ...proxyVariables.map((name) => name.toLowerCase()),
  ]) {
    if (source[variable]) env[variable] = source[variable];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = NodePath.join(home, ".config");
  if (provider === "codex") env.CODEX_HOME = NodePath.join(home, ".codex");
  else env.CLAUDE_CONFIG_DIR = NodePath.join(home, ".claude");
  return env;
}

const managed = {
  codex: [
    "/etc/codex/config.toml",
    "/etc/codex/managed_config.toml",
    "/etc/codex/requirements.toml",
    "/etc/codex/hooks.json",
    "/Library/Managed Preferences/com.openai.codex.plist",
  ],
  claude: [
    "/etc/claude-code/managed-settings.json",
    "/etc/claude-code/managed-settings.d",
    "/etc/claude-code/managed-mcp.json",
    "/Library/Application Support/ClaudeCode/managed-settings.json",
    "/Library/Managed Preferences/com.anthropic.claudecode.plist",
  ],
};

// Unknown keys are dropped, so a refresh token never leaves the main login file.
const ClaudeLogin = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.Struct({
      accessToken: Schema.NonEmptyString,
      expiresAt: Schema.optional(Schema.NullOr(Schema.Number)),
      scopes: Schema.optional(Schema.Unknown),
      subscriptionType: Schema.optional(Schema.Unknown),
      rateLimitTier: Schema.optional(Schema.Unknown),
    }),
  }),
);
const CodexLogin = Schema.fromJsonString(
  Schema.Struct({
    auth_mode: Schema.optional(Schema.Unknown),
    OPENAI_API_KEY: Schema.optional(Schema.NullOr(Schema.String)),
    tokens: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          id_token: Schema.optional(Schema.Unknown),
          access_token: Schema.NonEmptyString,
          account_id: Schema.optional(Schema.Unknown),
        }),
      ),
    ),
    last_refresh: Schema.optional(Schema.Unknown),
  }),
);
const decodeClaudeLogin = Schema.decodeUnknownOption(ClaudeLogin);
const decodeCodexLogin = Schema.decodeUnknownOption(CodexLogin);
const decodeExpiry = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Number })),
);

export function codexSignInKey(raw: string) {
  const login = Option.getOrUndefined(decodeCodexLogin(raw));
  const isApiKeyMode = (login?.auth_mode ?? "apikey") === "apikey";
  return isApiKeyMode ? (login?.OPENAI_API_KEY ?? undefined) : undefined;
}

function accessOnlyLogin(provider: Harness, raw: string) {
  if (provider === "claude") {
    const login = Option.getOrUndefined(decodeClaudeLogin(raw));
    return (
      login && { text: JSON.stringify(login), expiresAtMs: login.claudeAiOauth.expiresAt ?? null }
    );
  }
  const login = Option.getOrUndefined(decodeCodexLogin(raw));
  if (!login?.tokens)
    return login?.OPENAI_API_KEY ? { text: JSON.stringify(login), expiresAtMs: null } : undefined;
  const claims = Buffer.from(login.tokens.access_token.split(".")[1] ?? "", "base64url");
  const expiry = Option.getOrUndefined(decodeExpiry(claims.toString()));
  return {
    // Codex cannot parse a login without this key.
    text: JSON.stringify({ ...login, tokens: { ...login.tokens, refresh_token: "" } }),
    expiresAtMs: expiry ? expiry.exp * 1000 : null,
  };
}

const loginFile = { codex: "auth.json", claude: ".credentials.json" };

// Both harnesses renew a login this close to its end, and leave an earlier one alone.
const LOGIN_MARGIN_MS = 5 * 60_000;

// The session gets a private copy of the access token. A refresh token would let it use up or
// replace the main login, and a symlink breaks when Claude replaces the file.
const copyLogin = Effect.fn("Compute.copyLogin")(function* (
  fs: FileSystem.FileSystem,
  provider: Harness,
  from: string | undefined,
  to: string,
  signedInByVariable: boolean,
  renewLogin: Effect.Effect<unknown>,
) {
  const keychain = provider === "claude" && (yield* HostProcess.Platform) === "darwin";
  const read = Effect.gen(function* () {
    if (from === undefined || keychain) return undefined;
    const raw = yield* fs.readFileString(from).pipe(Effect.orElseSucceed(() => ""));
    const login = accessOnlyLogin(provider, raw);
    const ends = login?.expiresAtMs ?? Infinity;
    return (
      login && { ...login, current: ends > (yield* Clock.currentTimeMillis) + LOGIN_MARGIN_MS }
    );
  });
  let login = yield* read;
  if (login && !login.current) {
    yield* renewLogin;
    login = yield* read;
  }
  if (login?.current) {
    yield* fs.writeFileString(to, login.text, { mode: 0o600 });
    return (login.expiresAtMs ?? Infinity) - LOGIN_MARGIN_MS;
  }
  if (signedInByVariable) return Infinity;
  const name = label[provider];
  return yield* new HarnessRefused({
    requiresSignIn: true,
    detail: keychain
      ? "Claude keeps its sign-in in the macOS Keychain, which a sandbox thread can’t use. Add an API key or CLAUDE_CODE_OAUTH_TOKEN to this Claude provider, or use a Linux server."
      : login
        ? `The ${name} sign-in on this server has expired and couldn’t be renewed. Sign in to ${name} again, then resend your message.`
        : `A sandbox thread needs a ${name} account sign-in or an API key on this server. Sign in to ${name} or add a key, then resend your message.`,
  });
});

/** Whether a sandbox session would find a sign-in here. An expired one counts: the start renews it. */
export const canSignIn = Effect.fn("Compute.canSignIn")(
  function* (
    fs: FileSystem.FileSystem,
    provider: Harness,
    source: NodeJS.ProcessEnv,
    configuredHome: string | undefined,
    route: ModelRoute = OWN_LOGIN,
  ) {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return false;
    for (const file of managed[provider]) if (yield* fs.exists(file)) return false;
    if (!route.needsLogin || loginVariables[provider].some((name) => source[name])) return true;
    const home = harnessHome(provider, source, configuredHome);
    if (!home || (provider === "claude" && platform === "darwin")) return false;
    const login = yield* fs.readFileString(NodePath.join(home, loginFile[provider]));
    return accessOnlyLogin(provider, login) !== undefined;
  },
  Effect.orElseSucceed(() => false),
);

/** The harness may still write there for a moment after its end, which mustn't fail the next turn. */
const privateHome = (fs: FileSystem.FileSystem) =>
  Effect.acquireRelease(fs.makeTempDirectory({ prefix: "t3-isolated-" }), (home) =>
    fs.remove(home, { recursive: true, force: true }).pipe(
      Effect.retry({ times: 20, schedule: Schedule.spaced("250 millis") }),
      Effect.catch((error) =>
        Effect.logWarning("Could not remove a sandbox session's private folder", { error }),
      ),
    ),
  );

// One disposable profile per harness. Beyond the model route, no settings, instructions, plugins, homes, session stores
// or provider tokens go to the worker.
export const harnessProfile = Effect.fn("Compute.harnessProfile")(
  function* (
    fs: FileSystem.FileSystem,
    provider: Harness,
    source: NodeJS.ProcessEnv,
    configuredHome: string | undefined,
    /** The provider's own status check, which renews the main login under the harness's lock. */
    renewLogin: Effect.Effect<unknown> = Effect.void,
    route: ModelRoute = OWN_LOGIN,
  ) {
    if ((yield* HostProcess.Platform) === "win32") return yield* readsHost();
    for (const file of managed[provider]) if (yield* fs.exists(file)) return yield* readsHost();
    const home = yield* privateHome(fs);
    const cwd = NodePath.join(home, "workspace");
    const env = harnessEnvironment(source, home, provider, route.variables);
    const folder = homeFolder[provider];
    const profile = NodePath.join(home, folder);
    const existing = harnessHome(provider, source, configuredHome);
    yield* fs.makeDirectory(cwd, { mode: 0o700 });
    yield* fs.makeDirectory(profile, { mode: 0o700 });
    for (let parent = NodePath.dirname(home); ; parent = NodePath.dirname(parent)) {
      for (const name of [folder, "AGENTS.md", "CLAUDE.md", ".mcp.json", ".git"]) {
        if (yield* fs.exists(NodePath.join(parent, name))) return yield* readsHost();
      }
      if (parent === NodePath.dirname(parent)) break;
    }
    if (route.config !== undefined)
      yield* fs.writeFileString(NodePath.join(profile, "config.toml"), route.config, {
        mode: 0o600,
      });
    if (!route.needsLogin) return { cwd, profile, env, signedInUntilMs: Infinity };
    const login = loginFile[provider];
    const signedInUntilMs = yield* copyLogin(
      fs,
      provider,
      existing && NodePath.join(existing, login),
      NodePath.join(profile, login),
      loginVariables[provider].some((name) => env[name]),
      renewLogin,
    );
    return { cwd, profile, env, signedInUntilMs };
  },
  Effect.catchTags({
    PlatformError: () =>
      Effect.fail(new HarnessRefused({ detail: "The sandbox session’s private folder failed." })),
  }),
);
