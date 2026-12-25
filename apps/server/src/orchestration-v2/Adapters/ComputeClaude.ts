import type {
  McpServerStatus,
  Options,
  SDKControlGetContextUsageResponse,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ComputeSessionContext } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { ChildProcessSpawner } from "effect/process";

import type { harnessProfile } from "../../compute/HarnessProfile.ts";
import { HarnessRefused, harnessVersion, signsInElsewhere } from "../../compute/HarnessProfile.ts";
import { computeInstructions, newsText } from "../../compute/Launch.ts";
import { isBoundTool } from "../../compute/Tools.ts";
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapter.ts";

type Profile = Effect.Success<ReturnType<typeof harnessProfile>>;

const SERVER = "t3-code";
const TOOL_PREFIX = `mcp__${SERVER}__`;

/** The first Claude Code that keeps every locked setting below. */
export const FIRST_ISOLATED = "2.1.290";

/** The installed version, if a sandbox session may start on it. */
export const preflight = Effect.fn("ComputeClaude.preflight")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  binary: string,
  profile: Pick<Profile, "cwd" | "env">,
) {
  const version = yield* harnessVersion(spawner, "claude", binary, profile);
  if (compareSemverVersions(version, FIRST_ISOLATED) >= 0) return version;
  return yield* new HarnessRefused({
    detail: `This thread’s Claude Code is ${version}. A sandbox thread needs Claude Code ${FIRST_ISOLATED} or later. Update Claude Code on this server in Settings or with \`claude update\`, then send the message again.`,
  });
});

const lockedSettings = {
  disableAllHooks: true,
  autoMemoryEnabled: false,
  disableBundledSkills: true,
  disableWorkflows: true,
  disableClaudeAiConnectors: true,
  // Not every read goes through a tool. A sandbox session reads no file of this machine.
  permissions: { deny: ["Read"] },
} satisfies Exclude<Options["settings"], string | undefined>;

export const withLockedSettings = <S extends object>(settings: S) => ({
  ...settings,
  ...lockedSettings,
});

const isOff = (value: unknown) => ["", "0", "false"].includes(String(value ?? "").toLowerCase());

const ownKeys = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];

/** The instance's environment with the sign-in its Claude settings add; later settings win. */
export function signInEnvironment(
  environment: NodeJS.ProcessEnv,
  ...settings: ReadonlyArray<Readonly<Record<string, unknown>> | undefined>
): NodeJS.ProcessEnv | HarnessRefused {
  const merged = { ...environment };
  for (const { env } of settings.map((entry) => entry ?? {})) {
    if (!Predicate.isObject(env)) continue;
    for (const [name, value] of Object.entries(env))
      if (typeof value === "string") merged[name] = value;
  }
  const elsewhere =
    (settings.some((entry) => Boolean(entry?.apiKeyHelper)) &&
      !ownKeys.some((name) => merged[name]?.trim())) ||
    Object.entries(merged).some(
      ([name, value]) => name.startsWith("CLAUDE_CODE_USE_") && !isOff(value),
    );
  return elsewhere ? signsInElsewhere("claude") : merged;
}

// Built up from nothing: an option added to unbound sessions later stays out of sandbox ones.
export function isolatedOptions(
  options: ClaudeAgentSdkQueryOptions,
  { cwd }: Pick<Profile, "cwd">,
  context: ComputeSessionContext,
): ClaudeAgentSdkQueryOptions {
  const { title, effort, thinking, resumeSessionAt, pathToClaudeCodeExecutable, onElicitation } =
    options;
  const server = options.mcpServers?.[SERVER];
  // Turns on Claude in Chrome, which drives a browser on this machine.
  const { CLAUDE_CODE_ENABLE_CFC: _, ...env } = options.env ?? {};
  return {
    ...(options.resume === undefined
      ? { sessionId: options.sessionId }
      : { resume: options.resume }),
    model: options.model,
    ...(title === undefined ? {} : { title }),
    ...(effort === undefined ? {} : { effort }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
    ...(pathToClaudeCodeExecutable === undefined ? {} : { pathToClaudeCodeExecutable }),
    ...(onElicitation === undefined ? {} : { onElicitation }),
    includePartialMessages: true,
    cwd,
    // Tool search is a built-in tool, so the sandbox tools load in full instead.
    env: { ...env, ENABLE_TOOL_SEARCH: "false" },
    mcpServers: server === undefined ? {} : { [SERVER]: server },
    strictMcpConfig: true,
    tools: [],
    allowedTools: [`${TOOL_PREFIX}*`],
    permissionMode: "dontAsk",
    settingSources: [],
    skills: [],
    plugins: [],
    settings: withLockedSettings(typeof options.settings === "object" ? options.settings : {}),
    systemPrompt: `You are a coding agent using the authenticated workspace tools provided by T3.\n\n${computeInstructions(context)}`,
  };
}

const allowedContext: ReadonlySet<string | undefined> = new Set([
  "system_prompt",
  "mcp_tools",
  "mcp_instructions",
  "messages",
]);

/** What a started process holds beyond the sandbox tools, read before it gets any conversation. */
export function unexpectedSurface(
  servers: ReadonlyArray<McpServerStatus>,
  usage: Pick<SDKControlGetContextUsageResponse, "categories"> | undefined,
): string | undefined {
  const [server, ...others] = servers;
  const tools = server?.tools?.map(({ name }) => name) ?? [];
  if (server?.name !== SERVER || server.status !== "connected" || !tools.includes("compute_read"))
    return "Claude did not connect to the sandbox tools.";
  if (others.length > 0 || !tools.every((name) => isBoundTool(name, true)))
    return "Claude loaded tools from outside the sandbox.";
  if (
    !usage ||
    usage.categories.some(
      ({ id, kind }) => (kind === "used" || kind === "deferred") && !allowedContext.has(id),
    )
  )
    return "Claude loaded context from outside the sandbox.";
  return undefined;
}

export const reportsUnexpectedTools = (message: SDKMessage) =>
  message.type === "system" &&
  message.subtype === "init" &&
  (message.tools.some((name) => !name.startsWith(TOOL_PREFIX)) ||
    message.plugins.some(({ path }) => path !== "builtin"));

const preamble = (...parts: string[]) =>
  `<t3_compute>\n${parts.filter(Boolean).join("\n\n")}\n</t3_compute>\n\n`;
const UNCHANGED = "The workspace and permissions you were last given are current.";

/** Also keeps a message from starting with `/`, which Claude Code would run as a command. */
export const turnPreamble = (opened: ComputeSessionContext) => {
  const first = computeInstructions(opened);
  let told = first;
  return {
    turn: (current: ComputeSessionContext) => {
      const instructions = computeInstructions(current);
      const now =
        instructions === told
          ? UNCHANGED
          : `These replace the workspace and permissions you were given before.\n\n${instructions}`;
      told = instructions;
      return preamble(now, newsText(current));
    },
    steer: preamble(UNCHANGED),
    /** Claude keeps its system prompt then, but not what replaced a part of it later. */
    compacted: () => void (told = first),
  };
};
