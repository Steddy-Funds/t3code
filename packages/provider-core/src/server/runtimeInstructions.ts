import type { AgentFeedbackMode, ThreadAutonomy } from "@t3tools/contracts";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** The fork's addition to upstream's runtime notes; recorded transcripts were made without it. */
export const DOC_FENCE_INSTRUCTIONS = ` When revising prose or documents in chat, wrap the updated text in a \`\`\`doc fence (e.g. \`\`\`doc title="Name" version=v2 base=v1, workspace-relative base=file:path, or inline <<<before\\n...\\n>>> when editing a file on disk; use a longer outer fence like \`\`\`\`doc if the document contains \`\`\` blocks) so T3 renders an inline diff.`;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Per-turn, not per-session: the flag can change between turns and must survive compaction. */
export function buildAutonomyInstructions(input: {
  readonly autonomy: ThreadAutonomy;
  /** A subagent or delegated task, whose questions go to its parent thread. */
  readonly delegated: boolean;
}): string {
  if (input.autonomy === "on") {
    const routing = input.delegated
      ? " This is a delegated thread: your decisions and questions go to your parent thread, not the user."
      : "";
    return `<autonomy>
Autonomy is on for this thread, an experimental flag the user set. Never ask the user to confirm an option you recommend that can be undone: take it, log it under "Deferred decisions" in your final report and in the body of any PR you open, and keep going. Never ask about a step of your own work cycle: tests, lint, review, commit, push, a draft PR, fixing its checks or conflicts. Stop and ask only for: money or live paid calls, production, destructive or irreversible actions, and merging into a base branch the user merges. Stop where the user set a hold. A load per core above 9.0 (1-minute load average divided by CPU cores; t3_machine_read shows it): wait and re-check before heavy work, don't ask. A real product question: keep building the reversible default meanwhile, and ask once, in one line, with that default. On hold: stay quiet, don't ask again. An answer or grant the user gave once stays valid for this thread and its children, also after compaction.${routing} Give these rules to native subagents you start; delegated tasks inherit them.
</autonomy>`;
  }
  if (input.autonomy === "off") {
    const askee = input.delegated ? "your parent thread" : "the user";
    return `<autonomy>
Autonomy is off for this thread. Before a product or scope decision, even one that can be undone, ask ${askee} and wait. This overrides any instruction to take defaults on your own.
</autonomy>`;
  }
  return "";
}

export function buildMailAndSettleInstructions(): string {
  return `<mail_and_settle>
The user armed "Mail & settle" for this request and is not waiting in this chat.
Complete the request, including any background scouts or subagents you start. When you have the final answer, send it with \`t3_mail_send\` using \`kind: "update"\`, \`userAskedIn: {}\`, and \`settleThread: true\` (or \`kind: "decision"\` with \`settleThread: true\` if you need their call). For interim progress updates before you are done, pass \`settleThread: false\`. Make the mail stand on its own, then end your turn cleanly without repeating the full answer in chat. If the user replies to the mail later, T3 Code will reopen this thread automatically.
</mail_and_settle>`;
}

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.${DOC_FENCE_INSTRUCTIONS}</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  return [linked + feedback, ...(workspace === "" ? [] : [workspace])].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
