import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The adapter factory accepts a file system without an Effect Path layer.
import * as Path from "node:path";
import { failure } from "./Core.ts";

export function harnessEnvironment(
  source: NodeJS.ProcessEnv,
  home: string,
  provider: "codex" | "claude",
) {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: Path.join(home, ".config"),
  };
  const authentication =
    provider === "codex"
      ? ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"]
      : [
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "ANTHROPIC_BASE_URL",
        ];
  for (const variable of [
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TZ",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    ...authentication,
  ]) {
    if (source[variable]) env[variable] = source[variable];
  }
  if (provider === "codex") env.CODEX_HOME = Path.join(home, ".codex");
  else env.CLAUDE_CONFIG_DIR = Path.join(home, ".claude");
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

// One disposable profile per harness. Only the main-side login file is shared. No settings,
// instructions, plugins, homes, session stores or provider tokens go to the worker.
export const harnessProfile = Effect.fn("Compute.harnessProfile")(function* (
  fs: FileSystem.FileSystem,
  provider: "codex" | "claude",
  source: NodeJS.ProcessEnv,
  configuredHome?: string,
) {
  if (process.platform === "win32") return yield* failure("unsupported_surface", "startup_reads");
  for (const file of managed[provider])
    if (yield* fs.exists(file)) return yield* failure("unsupported_surface", "startup_reads");
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-isolated-" });
  const cwd = Path.join(home, "workspace");
  const env = harnessEnvironment(source, home, provider);
  const folder = provider === "codex" ? ".codex" : ".claude";
  const profile = Path.join(home, folder);
  const existing =
    configuredHome ||
    (provider === "codex" ? source.CODEX_HOME : source.CLAUDE_CONFIG_DIR) ||
    (source.HOME ? Path.join(source.HOME, folder) : undefined);
  yield* fs.makeDirectory(cwd, { mode: 0o700 });
  yield* fs.makeDirectory(profile, { mode: 0o700 });
  for (let parent = Path.dirname(home); ; parent = Path.dirname(parent)) {
    for (const name of [folder, "AGENTS.md", "CLAUDE.md", ".mcp.json", ".git"]) {
      if (yield* fs.exists(Path.join(parent, name)))
        return yield* failure("unsupported_surface", "startup_reads");
    }
    if (parent === Path.dirname(parent)) break;
  }
  if (existing) {
    const name = provider === "codex" ? "auth.json" : ".credentials.json";
    const file = Path.join(existing, name);
    if (yield* fs.exists(file)) {
      if ((yield* fs.lstat(file)).type !== "File")
        return yield* failure("unsupported_surface", "startup_reads");
      yield* fs.symlink(file, Path.join(profile, name));
    }
  }
  return { cwd, profile, env };
});
