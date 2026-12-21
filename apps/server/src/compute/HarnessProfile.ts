import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The adapter factory accepts a file system without an Effect Path layer.
import * as NodePath from "node:path";
import { failure } from "./Core.ts";

export function harnessEnvironment(
  source: NodeJS.ProcessEnv,
  home: string,
  provider: "codex" | "claude",
) {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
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

// One disposable profile per harness. Only the main-side login file is shared. No settings,
// instructions, plugins, homes, session stores or provider tokens go to the worker.
export const harnessProfile = Effect.fn("Compute.harnessProfile")(function* (
  fs: FileSystem.FileSystem,
  provider: "codex" | "claude",
  source: NodeJS.ProcessEnv,
  configuredHome?: string,
) {
  if ((yield* HostProcess.Platform) === "win32")
    return yield* failure("unsupported_surface", "startup_reads");
  for (const file of managed[provider])
    if (yield* fs.exists(file)) return yield* failure("unsupported_surface", "startup_reads");
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-isolated-" });
  const cwd = NodePath.join(home, "workspace");
  const env = harnessEnvironment(source, home, provider);
  const folder = provider === "codex" ? ".codex" : ".claude";
  const profile = NodePath.join(home, folder);
  const existing =
    configuredHome ||
    (provider === "codex" ? source.CODEX_HOME : source.CLAUDE_CONFIG_DIR) ||
    (source.HOME ? NodePath.join(source.HOME, folder) : undefined);
  yield* fs.makeDirectory(cwd, { mode: 0o700 });
  yield* fs.makeDirectory(profile, { mode: 0o700 });
  for (let parent = NodePath.dirname(home); ; parent = NodePath.dirname(parent)) {
    for (const name of [folder, "AGENTS.md", "CLAUDE.md", ".mcp.json", ".git"]) {
      if (yield* fs.exists(NodePath.join(parent, name)))
        return yield* failure("unsupported_surface", "startup_reads");
    }
    if (parent === NodePath.dirname(parent)) break;
  }
  if (existing) {
    const name = provider === "codex" ? "auth.json" : ".credentials.json";
    const file = NodePath.join(existing, name);
    if (yield* fs.exists(file)) {
      if ((yield* fs.lstat(file)).type !== "File")
        return yield* failure("unsupported_surface", "startup_reads");
      yield* fs.symlink(file, NodePath.join(profile, name));
    }
  }
  return { cwd, profile, env };
});
