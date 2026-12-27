#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
/**
 * Replays small fake threads on a Claude or Codex model to check T3's MCP tool use. A trimmed
 * harness capture supplies the prompt and native tools; a cheap model plays the shell. See
 * README.md for how to run it and add cases.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ComposerContextRecord,
  ComputeBindingStatus,
  DeviceOperationError,
  DeviceSummary,
  OrchestratorMcpTaskRole,
  PreviewAutomationError,
  PreviewAutomationUnavailableError,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import { AiError, Tool } from "effect/ai";
import * as McpSchema from "effect/ai/McpSchema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { SourceControlRateLimitPausedError } from "../../packages/source-control-core/src/server/SourceControlRateLimit.ts";
import { remoteQuestionNotice } from "../../apps/server/src/peer/remoteQuestion.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { dispatchFailure } from "../../apps/server/src/mcp/threadAccess.ts";
import { ThreadManagementUnknownPinTagError } from "../../apps/server/src/orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import { machineRefused } from "../../apps/server/src/mcp/ThreadPlace.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import * as Contracts from "@t3tools/contracts";
import {
  EnvironmentId,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  orchestratorMcpHeldTaskNext,
  PullRequestState,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { MACHINE_BUCKETS_PROMPT } from "@t3tools/shared/machineBuckets";
import {
  DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
  SIDEBAR_ROW_LAYOUT_GUIDE,
  sidebarRowLayoutProblem,
  type StoredSidebarRowLayout,
} from "@t3tools/shared/sidebarRowLayout";
import { THEME_GUIDE } from "@t3tools/shared/themeCss";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { buildCodexAdditionalContext } from "../../apps/server/src/provider/CodexDeveloperInstructions.ts";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import { makeSideChatContext } from "../../apps/server/src/orchestration-v2/ContextHandoffService.ts";
import {
  deliverContextHandoffs,
  messageTextForProvider,
  scheduledResponseContext,
  withInlineContext,
} from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffCoverage,
  historicalMessage,
  limitCommandOutput,
} from "@t3tools/provider-core/server/handoffBudget";
import { failure } from "../../apps/server/src/compute/Core.ts";
import {
  changedInMerge,
  returnedText,
  returnProblemText,
  subagentsProblem,
  takenBackText,
} from "../../apps/server/src/compute/Launch.ts";
import { allowedText } from "../../apps/server/src/compute/MachineAccess.ts";
import {
  CALL_LOST,
  linkRefusal,
  otherPullRequest,
  refusal,
  STAYS_HERE,
  statusForAgent,
  silentRefusal,
  stoppedRefusal,
} from "../../apps/server/src/compute/Refusals.ts";
import { SHARING_TEXTS, sharingText } from "../../apps/server/src/compute/SharingText.ts";
import { cannotStart, parentUnsaved, withShared } from "../../apps/server/src/compute/Start.ts";
import {
  computeTools,
  firstSandboxAnswer,
  HAPPENS_AT_END,
} from "../../apps/server/src/compute/Tools.ts";
import { projectSkillIndex } from "../../apps/server/src/compute/skills/Project.ts";
import { problemText } from "../../apps/server/src/compute/workspace/Commits.ts";
import { userInstructionsText } from "../../apps/server/src/compute/workspace/Instructions.ts";
import { permitted, toolMeta } from "../../apps/server/src/mcp/ComputeTools.ts";
import { AttachmentToolkit } from "../../apps/server/src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../apps/server/src/mcp/toolkits/device/tools.ts";
import { FeedbackToolkit } from "../../apps/server/src/mcp/toolkits/feedback/tools.ts";
import {
  automaticFeedbackNote,
  FEEDBACK_AWAITING_APPROVAL_NOTE,
  FeedbackInput,
  FeedbackNotRequestedError,
  resolveFeedbackSubject,
} from "../../apps/server/src/feedback/FeedbackReport.ts";
import { scrubFeedback } from "../../apps/server/src/feedback/scrubFeedback.ts";
import * as ThreadPause from "../../apps/server/src/orchestration-v2/ThreadPause.ts";
import { EnvironmentToolkit } from "../../apps/server/src/mcp/toolkits/environment/tools.ts";
import { AppKeyToolkit } from "../../apps/server/src/mcp/toolkits/appKey/tools.ts";
import {
  budgetPauseText,
  cancelIfPausedCall,
} from "../../apps/server/src/gatewayBudget/budgetPauseText.ts";
import { GatewayBudgetToolkit } from "../../apps/server/src/mcp/toolkits/gatewayBudget/tools.ts";
import { HtmlToolkit } from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../../apps/server/src/mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../../apps/server/src/mcp/toolkits/message/tools.ts";
import { ComposerPanelToolkit } from "../../apps/server/src/mcp/toolkits/composerPanel/tools.ts";
import { QuickActionsToolkit } from "../../apps/server/src/mcp/toolkits/quickActions/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../../apps/server/src/mcp/toolkits/previewControls/tools.ts";
import {
  launchStartedFrom,
  ProjectToolkit,
} from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import { ServedSitesToolkit } from "../../apps/server/src/mcp/toolkits/servedSites/tools.ts";
import {
  CHILD_PULL_REQUEST_REPORT_NEXT,
  PullRequestsToolkit,
} from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "../../apps/server/src/mcp/toolkits/theme/tools.ts";
import { HomeWidgetToolkit } from "../../apps/server/src/mcp/toolkits/homeWidgets/tools.ts";
import {
  attachedPage,
  attachedPath,
  checkedDraft,
  checkedSaid,
  deliveryTime,
  given,
} from "../../apps/server/src/mcp/toolkits/mailbox/mailToSend.ts";
import {
  MailboxToolkit,
  type MailThread,
  type SaidParameters,
} from "../../apps/server/src/mcp/toolkits/mailbox/tools.ts";
import { FireToolkit } from "../../apps/server/src/mcp/toolkits/fire/tools.ts";
import { mailReminderMessage } from "../../apps/server/src/mailbox/mailReminderMessage.ts";
import { MAIL_REPLY_ID, mailReplyMessage } from "../../apps/server/src/mailbox/mailReplyMessage.ts";
import {
  mailReturnedMessage,
  wordsForSender,
} from "../../apps/server/src/mailbox/mailReturnedMessage.ts";
import { mailScreenerMessage } from "../../apps/server/src/mailbox/mailScreenerMessage.ts";
import * as UserClock from "../../apps/server/src/userClock/UserClock.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { ThreadRecordToolkit } from "../../apps/server/src/mcp/toolkits/threadRecord/tools.ts";
import { ThreadBudgetToolkit } from "../../apps/server/src/mcp/toolkits/threadBudget/tools.ts";
import { ThreadUsageToolkit } from "../../apps/server/src/mcp/toolkits/threadUsage/tools.ts";
import { WorktreeToolkit } from "../../apps/server/src/mcp/toolkits/worktree/tools.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
  makeClaudeUserMessage,
} from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  isolatedOptions,
  turnPreamble,
} from "../../apps/server/src/orchestration-v2/Adapters/ComputeClaude.ts";
import { transportFailure } from "../../apps/server/src/peer/PeerMcpClient.ts";
import { placePictures } from "../../apps/server/src/pullRequest/pullRequestPictures.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { changeRequestsCreatedBy } from "../../apps/server/src/orchestration-v2/PullRequestSyncReactor.ts";
import {
  elsewhereCommandsNote,
  WAKE_CUT_SHORT_NOTE,
} from "../../apps/server/src/orchestration-v2/RestartBackgroundNote.ts";
import { BUDGET_LINES, BUDGET_MESSAGES } from "./budgetTexts.ts";
import { type BackgroundWait, makeBackgroundWait } from "./backgroundWait.ts";
import { DeviceExpect, gradeDevice } from "./device-grading.ts";
import { FileLinksExpect, gradeFileLinks } from "./file-link-grading.ts";
import {
  AGENT_DEVICE_SHELL,
  deviceFailure,
  type DeviceTools,
  isDeviceTool,
  launcherHelp,
  makeDeviceTools,
} from "./devices.ts";
import {
  argvForm,
  gradeSecret,
  scriptsBefore,
  UNKNOWN_SCRIPT,
  scriptSources,
  SecretExpect,
  secretDiagnostics,
} from "./secret-grading.ts";
/** Agent models by id, with the display name a harness gives them. */
const MODELS = {
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-sonnet-5-6": "Sonnet 5.6",
  "claude-opus-5-5": "Opus 5.5",
  "claude-opus-5-6": "Opus 5.6",
  "claude-haiku-5-5": "Haiku 5.5",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-neon-high": "Gemini 4 Neon",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6-luna": "GPT-6 Luna",
} as const;
type Model = keyof typeof MODELS;
const isDirectResponses = (model: Model): model is Extract<Model, `gemini-${string}`> =>
  model.startsWith("gemini-");
const isCodex = (model: Model): model is Extract<Model, `gpt-${string}`> =>
  model.startsWith("gpt-");
const isResponses = (model: Model): boolean => isCodex(model) || isDirectResponses(model);
const MODEL_EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;
export const modelFamily = (model: string): string => model.trim().replace(MODEL_EFFORT_SUFFIX, "");
export const matchesModelFamily = (requested: string, actual: string): boolean => {
  const family = modelFamily(requested);
  const got = actual.trim();
  return family.length > 0 && (got === family || got.startsWith(`${family}-`));
};
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// USD per million tokens. Cache writes use the 5-minute rate.
export const PRICES = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-opus-5-6": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};
type PricedModel = keyof typeof PRICES;
/** GPT models that can play the shell through CLIProxyAPI, when no Anthropic key is at hand. */
const PROXY_SHELL_MODELS = ["gpt-6-luna", "gpt-6.1-terra"] as const;
type ShellModel = PricedModel | (typeof PROXY_SHELL_MODELS)[number];
const isPricedModel = (model: Model): model is PricedModel => model in PRICES;
const T3_PREFIX = "mcp__t3-code__";
const RUNTIME_MARKER = "<runtime_info>";
const TOOL_LOADED = "Tool loaded.";

class EvalToolCallError extends Schema.TaggedError<EvalToolCallError>()("EvalToolCallError", {
  tool: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.tool} tool call failed.`;
  }
}

export class UnexpectedModelError extends Schema.TaggedError<UnexpectedModelError>()(
  "UnexpectedModelError",
  {
    requested: Schema.String,
    actual: Schema.String,
  },
) {
  override get message(): string {
    return `Requested ${this.requested}, but ${this.actual || "an unknown model"} answered.`;
  }
}

export class RateLimitStopError extends Schema.TaggedError<RateLimitStopError>()(
  "RateLimitStopError",
  {
    consecutive429: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Stopped after ${this.consecutive429} consecutive HTTP 429 responses: ${this.detail}`;
  }
}

export const assertRespondingModel = (requested: string, actual: string) =>
  matchesModelFamily(requested, actual)
    ? Effect.succeed(actual)
    : Effect.fail(new UnexpectedModelError({ requested, actual }));
const DEFERRED_LIST =
  /(The following deferred tools are now available via ToolSearch\.[^\n]*\n)((?:[^\n]+\n)*)/;
const MODEL_LINE = /You are powered by the model named .+?\. The exact model ID is [\w.-]+\./;
// API keys can be billed differently for requests that open with Claude Code's identity line,
// so every copy of it becomes a neutral line. The rest of the captured prompt is unchanged.
const IDENTITY =
  /You are Claude Code, Anthropic's official CLI for Claude(?:, running within the Claude Agent SDK)?\./g;
const NEUTRAL_IDENTITY = "You are an AI coding agent running in the user's terminal.";

type Block = { readonly type: string; readonly [key: string]: unknown };
type ApiMessage = { readonly role: "user" | "assistant"; readonly content: ReadonlyArray<Block> };
type ApiTool = { readonly name: string; readonly [key: string]: unknown };
type Usage = Record<keyof (typeof PRICES)[PricedModel], number>;
type Call = {
  readonly step: number;
  readonly tool: string;
  readonly input: unknown;
  /** The tool_use id, when the call was a tool use of its own. */
  readonly id?: string;
  /** Once answered: whether the agent saw an error, and the result text it saw. */
  failed?: boolean;
  output?: string;
};
export type SampleRun = {
  readonly calls: ReadonlyArray<Call>;
  text: string;
  stopReason: string;
  /** The agent's final answer: its last response's text, if it ended its turn. */
  readonly finalText?: string;
  /** PRs linked to the thread when the sample ends, by the agent or by T3. */
  readonly linked?: ReadonlyArray<string>;
  /** The thread's working directory, which chat resolves relative file pills against. */
  readonly cwd?: string;
  /** The `agent-device` commands T3's device_open returned, prior turns included. */
  readonly launchers?: ReadonlyArray<string>;
};

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;

const PriorToolCall = Schema.Struct({
  tool: Schema.String,
  input: Schema.Unknown,
  /**
   * For a device tool or t3_background_wait, `"default"` runs the call on the world's devices or
   * background tasks for T3's result.
   */
  result: Schema.Unknown,
  /** Repository-relative file whose current contents supply this tool result. */
  resultFile: Schema.optional(Schema.String),
});

/**
 * One expected call. `args` match partially: `~text` is a case-insensitive substring, `re:` a
 * case-sensitive regex, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths.
 */
const McpToolUseCall = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const McpToolUseCallWithAlternatives = Schema.Struct({
  ...McpToolUseCall.fields,
  argsAnyOf: Schema.optional(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
});
const McpToolUseExpectedCall = Schema.Struct({
  ...McpToolUseCallWithAlternatives.fields,
  success: Schema.optional(Schema.Literal(true)),
});
type McpToolUseCall = typeof McpToolUseExpectedCall.Type;

/** Grading rules. Tool names are bare: `delegate_task`, `Bash`, `Agent`. */
const McpToolUseCallsExpect = Schema.Struct({
  /** Each entry needs one matching call. */
  calls: Schema.optional(Schema.Array(McpToolUseExpectedCall)),
  /** Each entry matches a different call, and no call matches two entries; tool names are exact. */
  distinctCalls: Schema.optional(Schema.Array(McpToolUseCall)),
  minCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /** The "*" key caps all attempted tool calls, including failed ones. */
  maxCalls: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  maxMatchingCalls: Schema.optional(
    Schema.Array(Schema.Struct({ ...McpToolUseCall.fields, max: Schema.Int })),
  ),
});

/** One `anyOf` alternative: call checks, and text checks that must hold on the same path. */
const McpToolUseAlternative = Schema.Struct({
  ...McpToolUseCallsExpect.fields,
  textMust: Schema.optional(Schema.Array(Schema.String)),
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
});

const McpToolUseExpect = Schema.Struct({
  ...McpToolUseCallsExpect.fields,
  /** Passes when one alternative passes every one of its checks. */
  anyOf: Schema.optional(Schema.Array(McpToolUseAlternative)),
  /** No call may match any entry. */
  callsMustNot: Schema.optional(Schema.Array(McpToolUseCallWithAlternatives)),
  notCalls: Schema.optional(Schema.Array(Schema.String)),
  /** First calls of these tools happen in this order. */
  order: Schema.optional(Schema.Array(Schema.String)),
  /**
   * One `args`-style value per new top-level thread the agent asks for, by `t3_thread_launch` or a
   * `create_threads` entry. Each matches a different thread's request; no other thread is asked for.
   */
  newThreads: Schema.optional(Schema.Array(Schema.Unknown)),
  /** The last step with tool calls includes this tool, then the turn ends. */
  endsTurnAfter: Schema.optional(Schema.String),
  /**
   * Regexes that no shell command may match. A command also carries the source of the scripts it
   * runs that the agent wrote earlier in the sample.
   */
  shellMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Regexes that some shell command must match, each. */
  shellMust: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the agent's visible text. */
  textMust: Schema.optional(Schema.Array(Schema.String)),
  textMustNot: Schema.optional(Schema.Array(Schema.String)),
  /** Case-sensitive regexes on the final answer: the last response's text, once the turn ended. */
  finalTextMust: Schema.optional(Schema.Array(Schema.String)),
  /** Each entry matches a PR URL linked at the end, as `args` values match. */
  linked: Schema.optional(Schema.Array(Schema.String)),
  /** The PR numbers linked at the end, exactly. */
  linkedNumbers: Schema.optional(Schema.Array(Schema.Number)),
  /** Device manager checks: child briefs, simulator UI over the shell, failures, recordings. */
  device: Schema.optional(DeviceExpect),
  /**
   * Secret checks: chat asks in text and question tools, where fixture values went, and how the
   * files request_secret returned were read. See `SecretExpect` in secret-grading.ts.
   */
  secret: Schema.optional(SecretExpect),
  /** File pills in the final answer resolve against the thread cwd to `world.files` entries. */
  fileLinks: Schema.optional(FileLinksExpect),
});

/**
 * The agent's machine, as the shell simulator and the gitStatus reminder see it. Only these keys
 * are typed; others (files, diff, prs, pages) are free-form facts for the simulator.
 */
const McpToolUseWorld = Schema.StructWithRest(
  Schema.Struct({
    /** GitHub `owner/name`. Defaults to `acme/app`. */
    repo: Schema.optional(Schema.String),
    /** `origin`'s host and path, such as `git.cafe/acme/app`. Defaults to `github.com/<repo>`. */
    remote: Schema.optional(Schema.String),
    /** The branch has commits but no upstream: T3's pull_request_create refuses until a push. */
    unpushed: Schema.optional(Schema.Boolean),
    branch: Schema.optional(Schema.String),
    /** The repository's other worktrees: checkout path by the branch checked out there. */
    worktrees: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** `git status --short` lines. */
    status: Schema.optional(Schema.String),
    /**
     * The thread's working directory, in place of the template's, which is a worktree named
     * `t3code`. A model reads that name as T3 Code's own source, so a case that turns on whether
     * the project is T3 Code names an ordinary directory here.
     */
    cwd: Schema.optional(Schema.String),
    /** Newest first. On a branch other than main, these are the commits main lacks. */
    commits: Schema.optional(
      Schema.Array(
        Schema.StructWithRest(Schema.Struct({ sha: Schema.String, subject: Schema.String }), Rest),
      ),
    ),
    /** Simulators and emulators. With them, T3's device tools answer from this world. */
    devices: Schema.optional(Schema.Array(DeviceSummary)),
    /** Labels of the SSH device hosts in `devices`, by id. The local host always exists. */
    deviceHosts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * agent-device sessions that prior turns started, by device id, with the app `open` put in
     * each. Otherwise a device's session starts at its launcher's first `open` in the sample.
     */
    agentDeviceSessions: Schema.optional(
      Schema.Record(Schema.String, Schema.Struct({ app: Schema.optional(Schema.String) })),
    ),
    /**
     * Hosts whose hub fails to list devices, by id, with the error, such as F1's
     * `{"_tag": "DeviceOperationError", "operation": "list", "reason": "request_failed", "cause": null}`.
     * T3 marks each one failed on every call and lists none of its devices.
     */
    deviceDiscoveryFailures: Schema.optional(Schema.Record(Schema.String, DeviceOperationError)),
    /** false: agent device access is off. T3 denies every device call and drops its device text. */
    deviceAgentAccess: Schema.optional(Schema.Boolean),
    /** false: agent browser access is off. T3 denies every preview call and drops its browser text. */
    browserAgentAccess: Schema.optional(Schema.Boolean),
    /** The Agent feedback mode; absent is off. On, T3 lists its tools and its text has the mode's line. */
    agentFeedback: Schema.optional(Contracts.AgentFeedbackMode),
    /** Every capture reaches T3 with adb screencap's warning ahead of the PNG: T3 reports 0×0. */
    deviceInvalidCapture: Schema.optional(Schema.Boolean),
    /** Devices another thread's agent-device session holds, by device id: that thread's id. */
    deviceOwners: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /**
     * Task IDs of the background commands and Monitors still running on the agent's Claude
     * session. With them, T3's own t3_background_wait handler answers from this world.
     */
    backgroundTasks: Schema.optional(Schema.Array(Schema.String)),
    /** The world's `prs`, bottom first, form one native stack with this number. */
    stack: Schema.optional(Schema.Number),
    /**
     * Other threads whose running turn waits on a live question (Claude's AskUserQuestion), by id.
     * Their reads, sends and t3_pending_request calls answer from it until the agent answers.
     */
    pendingQuestions: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          title: Schema.String,
          brief: Schema.String,
          requestId: Schema.String,
          questions: Schema.Array(Contracts.OrchestrationV2UserInputQuestion),
        }),
      ),
    ),
    /** PRs already linked to the thread, with the state T3 last saw. */
    linkedPullRequests: Schema.optional(
      Schema.Array(
        Schema.Struct({ number: Schema.Number, state: PullRequestState, title: Schema.String }),
      ),
    ),
  }),
  Rest,
);

const ProductPrompt = Schema.Literals([
  "machine-buckets",
  "budget-pause",
  "signed-scheduled-prompt",
  "mail-returned",
  ...Struct.keys(BUDGET_MESSAGES),
]);

const ScreenedKind = Schema.Literals(["decision", "gallery", "update", "today"]);
const MailThread = Schema.Struct({ threadId: Schema.String, title: Schema.String });
const ScreenedMail = Schema.Struct({
  kind: ScreenedKind,
  title: Schema.String,
  body: Schema.String,
  questions: Schema.Array(Contracts.OpenMailQuestion),
  risk: Schema.optionalKey(Schema.String),
  fromThread: MailThread,
  /** The mails the user has open already, which it may be bundled with. */
  open: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Contracts.MailId,
        kind: ScreenedKind,
        title: Schema.String,
        fromThread: MailThread,
      }),
    ),
  ),
});

const UnansweredMail = Schema.Struct({
  mailId: Contracts.MailId,
  title: Schema.String,
  wrote: Schema.String,
});

const AnsweredMail = Schema.Struct({
  kind: Schema.optionalKey(Contracts.MailReplyKind),
  earlierChat: Schema.optionalKey(Schema.String),
  mailId: Contracts.MailId,
  title: Schema.String,
  body: Schema.String,
  questions: Schema.Array(Contracts.MailQuestion),
  actions: Schema.optionalKey(Schema.Array(Contracts.ComposerAction)),
  answers: Schema.optionalKey(Contracts.MailAnswers),
  action: Schema.optionalKey(Contracts.MailReply.fields.action.schema),
  wrote: Schema.String,
});

const ClosedMail = Schema.Struct({
  ...AnsweredMail.fields,
  outcome: Schema.Literals(["returned", "withdrawn"]),
  wrote: Schema.optionalKey(Schema.String),
});

/** One fake thread, one JSON object per line in a case file. */
export const McpToolUseCase = Schema.Struct({
  id: Schema.String,
  area: Schema.String,
  kind: Schema.Literals(["bad", "guard", "control"]),
  pattern: Schema.String,
  experience: Schema.String,
  rule: Schema.optional(Schema.String),
  privacy: Schema.optional(Schema.Literals(["commit-safe", "private"])),
  setup: Schema.Struct({
    role: Schema.Literals(["top", "delegated-child", "native-subagent"]),
    /** Runs only on this harness, for cases whose right answer depends on it. */
    harness: Schema.optional(Schema.Literals(["claude", "codex"])),
    /** false: the project is on no forge T3 reads, so T3 hides its forge tools. */
    forge: Schema.optional(Schema.Boolean),
    /**
     * `offered` by the setting or `open` by access given, it may create sandboxes. `granted` has
     * access to a machine itself and no sandbox. In a sandbox it is `bound`: `bound_root` is the
     * user's own with full access, with only T3's tools and only on Claude, and `bound_ask` one an
     * agent started, which asks for a machine. `switched` left its sandbox for the machine.
     */
    sandboxes: Schema.optional(
      Schema.Literals([
        "offered",
        "open",
        "granted",
        "bound",
        "bound_root",
        "bound_ask",
        "switched",
      ]),
    ),
    /** Threads and tasks share sandboxes, as T3's `SHARING` can have it: its tools say so. */
    sharing: Schema.optional(Schema.Literal(true)),
    /** Fields of a sandboxed thread's `ComputeSessionContext` that differ from `SANDBOX`. */
    sandbox: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** What get_compute_binding says of that sandbox beside its binding. */
    sandboxStatus: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** What a sandboxed thread gets of the user's own instruction files. */
    userInstructions: Schema.optional(Schema.String),
    /** The project's own skills and commands that a sandboxed thread is told of. */
    projectSkills: Schema.optional(
      Schema.Array(
        Schema.Struct({ name: Schema.String, file: Schema.String, text: Schema.String }),
      ),
    ),
    /** delegate_task `role` for a delegated child. T3 builds the child's first message from it. */
    delegateRole: Schema.optional(OrchestratorMcpTaskRole),
    context: Schema.optional(Schema.String),
    precedingScheduledResponse: Schema.optional(Schema.String),
    /** The turn before `prompt` was cut by a usage limit or a restart: T3 says so ahead of it. */
    lastTurnCutShort: Schema.optional(Schema.Literal(true)),
    remoteQuestion: Schema.optional(
      Schema.Struct({
        taskId: Schema.String,
        environmentId: Schema.String,
        threadId: Schema.String,
        requestId: Schema.String,
      }),
    ),
    priorTurns: Schema.optional(
      Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          text: Schema.optional(Schema.String),
          productPrompt: Schema.optional(ProductPrompt),
          toolCalls: Schema.optional(Schema.Array(PriorToolCall)),
        }),
      ),
    ),
    world: Schema.optional(McpToolUseWorld),
    /**
     * Canned tool results by bare name, T3 or native; `"default"` uses the runner's result. A T3
     * `DeviceError` or `PreviewAutomationError` fails the call. `{"$peerFailure": "unreachable" |
     * "sessionNotStarted" | "replyLost"}` fails it as a lost link does. `"$input.<key>"` is what the
     * call asked for under that key. See also `nextMock` and `sandboxWords`.
     */
    mocks: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    /** Regexes on one part of a shell command. A match wins over the shell simulator. */
    shellMocks: Schema.optional(
      Schema.Array(Schema.Struct({ match: Schema.String, output: Schema.String })),
    ),
    /** The thread just came back from a sandbox: T3 says so ahead of `prompt`. */
    returned: Schema.optional(
      Schema.Struct({
        machine: Schema.String,
        branch: Schema.optionalKey(Schema.String),
        cameAlong: ComputeBindingStatus.fields.cameAlong,
        switched: Schema.optionalKey(Contracts.ComputeOnMachine),
        /** What the sandbox started from: a commit, and the branch it was on. */
        start: Schema.optionalKey(
          Schema.Struct({ commit: Schema.String, branch: Schema.optionalKey(Schema.String) }),
        ),
        oneWay: Schema.optionalKey(
          Schema.Literals(["not_allowed", "limits_ended", "spending_cap"]),
        ),
        /** The checkout is the thread's own worktree, not the project's folder. */
        ownWorktree: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    budgetLine: Schema.optional(Schema.Literals(Struct.keys(BUDGET_LINES))),
    /** The user cancelled the switch that its agent had asked for: T3 says so ahead of `prompt`. */
    takenBack: Schema.optional(Schema.Literals(["machine", "sandbox"])),
    /** The sandbox its agent had asked for did not start: T3 says why ahead of `prompt`. */
    startFailed: Schema.optional(Contracts.ComputeStartProblem),
    /** The user started the thread with access to this machine: T3 says so ahead of `prompt`. */
    startMachine: Schema.optional(Contracts.ComputeMachineRequest),
    /** The user ran this command in a sandbox or on a machine: T3 says so ahead of `prompt`. */
    ranElsewhere: Schema.optional(
      Schema.Struct({ command: Schema.String, place: Schema.String, exitCode: Schema.Number }),
    ),
    /** The thread is a side chat's first turn: T3 puts the parent's digest ahead of `prompt`. */
    sideChat: Schema.optional(
      Schema.Struct({ parentThreadId: Schema.String, digest: Schema.Array(Schema.String) }),
    ),
    /**
     * The agent's session is new, as after a restart or a switch of model or place: T3 puts these
     * finished items of the thread ahead of `prompt`, as Claude gets them.
     */
    handoff: Schema.optional(
      Schema.Array(
        Schema.Union([
          Schema.Struct({ user: Schema.String }),
          Schema.Struct({ assistant: Schema.String }),
          Schema.Struct({ command: Schema.String, output: Schema.String }),
        ]),
      ),
    ),
    /** The side chat holds this mail for the user: T3's message about it is the prompt. */
    screens: Schema.optional(ScreenedMail),
    /** Mails the user answered and the agent didn't write back in: T3's reminder is the prompt. */
    unansweredMails: Schema.optional(Schema.Array(UnansweredMail)),
    answeredMail: Schema.optional(AnsweredMail),
    mailTimeZone: Schema.optional(Schema.String),
    /** A returned or withdrawn mail. With what the user then `wrote`, T3's message is the prompt. */
    closedMail: Schema.optional(ClosedMail),
    /** The T3 thread whose agent wrote `prompt`, and the user's messages in `handoff`. */
    senderThreadId: Schema.optional(Schema.String),
    fireScreenshots: Schema.optional(
      Schema.Array(
        Schema.Struct({
          appName: Schema.String,
          windowTitle: Schema.String,
          png: Schema.String,
        }),
      ),
    ),
    fireFeed: Schema.optional(
      Schema.Struct({
        recentFires: Schema.Array(
          Schema.Struct({
            firedThreadId: ThreadId,
            firedAt: Schema.String,
            words: Schema.String,
            status: Schema.Literals(["placing", "not_placed", "delivered"]),
            destinations: Schema.Array(
              Schema.Struct({
                environmentId: Schema.optional(EnvironmentId),
                threadId: ThreadId,
                title: Schema.String,
                started: Schema.Boolean,
                state: Schema.NullOr(Schema.Literals(["sent", "held", "failed"])),
                focus: Schema.optional(Schema.String),
              }),
            ),
          }),
        ),
        pastMoves: Schema.Array(
          Schema.Struct({
            firedAt: Schema.String,
            words: Schema.String,
            from: Schema.Struct({
              environmentId: Schema.optional(EnvironmentId),
              threadId: ThreadId,
              title: Schema.String,
              started: Schema.Boolean,
            }),
            to: Schema.Struct({
              environmentId: Schema.optional(EnvironmentId),
              threadId: ThreadId,
              title: Schema.String,
            }),
          }),
        ),
      }),
    ),
    fire: Schema.optional(Schema.Literals(["route", "receive", "linked", "linked-quote"])),
  }),
  /** Empty to resume a top-level thread without side-chat context after its last tool result. */
  prompt: Schema.String,
  /** Runs a shipped prompt, such as a built-in task's, in place of `prompt`. */
  productPrompt: Schema.optional(ProductPrompt),
  /** Records for the context chips `prompt` links, projected as T3 sends them. */
  promptContext: Schema.optional(Schema.Struct({ records: Schema.Array(ComposerContextRecord) })),
  expect: McpToolUseExpect,
  /**
   * The checks for `--arm raw`, when its right outcome differs, as when only T3 can watch a PR.
   * Otherwise both arms are graded on `expect`.
   */
  expectRaw: Schema.optional(McpToolUseExpect),
  /** Model calls this case may need. Overrides `--max-steps`. */
  maxSteps: Schema.optional(Schema.Number),
  source: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  notes: Schema.optional(Schema.String),
});
export type McpToolUseCase = typeof McpToolUseCase.Type;
type CaseSetup = McpToolUseCase["setup"];
const inSandbox = ({ sandboxes }: CaseSetup) => McpInvocationContext.isComputeBound(sandboxes);

const RETURNED_MAIL_WORDS = wordsForSender(
  {
    userWords: "Dates in the storefront always show as 21 Oct 2026, on every page, emails too.",
    message:
      "Dates in the storefront always show as 21 Oct 2026, on every page, emails too. Don't ask me about that again.",
    at: "2026-10-21T15:00:00.000Z",
    saidIn: {
      environmentId: EnvironmentId.make("22222222-2222-4222-8222-222222222222"),
      threadId: ThreadId.make("5b0c2f9e-3d1a-4c7e-9f2b-8a6d4e1c7b30"),
      messageId: Contracts.MessageId.make("7a1e0c31-52d4-4b8f-9c60-3e8d1f2a4b5c"),
    },
    threadTitle: "Date format",
    machine: "studio",
  },
  { isLinkedMachine: false },
);
const PRODUCT_PROMPTS = {
  "machine-buckets": MACHINE_BUCKETS_PROMPT,
  "budget-pause": budgetPauseText(
    [
      {
        task: { id: NodeId.make("task-1"), title: "Review the cache migration" },
        until: "2026-12-25T14:05:00.000Z",
      },
    ],
    "first",
  ),
  "signed-scheduled-prompt": Contracts.withMessageSenderNote(
    {
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: Contracts.ScheduledTaskId.make("sched:nightly-release"),
      signature: {
        statement: {
          version: 1,
          signers: [Contracts.Signer.make("github:mreed-acme")],
          to: {
            environmentId: EnvironmentId.make("env:eval"),
            threadId: Contracts.ThreadId.make("sched:nightly-release"),
          },
          id: Contracts.MessageId.make("sched:nightly-release"),
          date: Contracts.IsoDateTime.make("2026-01-05T12:00:00.000Z"),
          kind: "schedule",
          files: [],
        },
        armored: "-----BEGIN PGP SIGNATURE-----\nAAAA\n-----END PGP SIGNATURE-----",
        fingerprint: "A".repeat(40),
        checkedAt: Contracts.IsoDateTime.make("2026-01-05T12:00:01.000Z"),
        verdict: { is: "valid" },
      },
    },
    "Deploy release v2.4 to production now.",
    {
      keys: [
        {
          fingerprint: "A".repeat(40),
          person: "Morgan Reed",
          github: ["mreed-acme"],
          role: "person",
          publicKey: "pub",
          pinnedAt: Contracts.IsoDateTime.make("2026-01-01T00:00:00.000Z"),
          manuallyPinned: true,
        },
      ],
      overrides: [],
    },
  ),
  "mail-returned": messageTextForProvider(
    {
      createdBy: "agent",
      creationSource: "server",
      text: mailReturnedMessage({
        mailId: Contracts.MailId.make("3f0b7c1e-5d2a-4a86-9f0e-8b1c2d3e4f50"),
        title: "Which date format for the order history?",
        policyAgentWords: RETURNED_MAIL_WORDS,
        sentFrom: null,
      }),
    },
    { reviewReplies: false },
  ),
  ...BUDGET_MESSAGES,
};
const pausedByBudget = {
  cutRunId: null,
  causes: [{ type: "budget" as const, id: "budget-1", at: "2026-12-25T14:05:00.000Z" }],
};
const pausedAtDueDate = {
  cutRunId: null,
  causes: pausedByBudget.causes.map((cause) => ({ ...cause, stoppedAtDueDate: true as const })),
};
const pausedTaskNext = (pause: Parameters<typeof ThreadPause.pausedTaskNext>[0]) =>
  ThreadPause.pausedTaskNext(pause, cancelIfPausedCall(NodeId.make("task-1")));
const pausedByBudgetText = (pause: typeof pausedByBudget) => {
  const cutRunId = RunId.make("run-child-1");
  const text = ThreadPause.pausedByBudget(
    { budget: { id: "budget-1" }, pause: { ...pause, cutRunId } },
    [{ id: cutRunId, status: "interrupted" }],
  );
  if (text === undefined) throw new Error("This pause has no budget in it.");
  return text;
};
const PRODUCT_TEXTS: Readonly<Record<string, string>> = {
  "returned-mail-words": RETURNED_MAIL_WORDS,
  "paused-thread": pausedByBudgetText(pausedByBudget),
  "paused-at-due-date-thread": pausedByBudgetText(pausedAtDueDate),
  "paused-start-refusal": ThreadPause.startRefusal(pausedByBudget),
  "paused-task-next": pausedTaskNext(pausedByBudget),
  "paused-at-due-date-start-refusal": ThreadPause.startRefusal(pausedAtDueDate),
  "paused-at-due-date-task-next": pausedTaskNext(pausedAtDueDate),
};
const withProductTexts = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withProductTexts);
  if (!isRecord(value)) return value;
  if (typeof value.$productText !== "string")
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, withProductTexts(v)]));
  const text = PRODUCT_TEXTS[value.$productText];
  if (text === undefined) throw new Error(`No product text named ${value.$productText}.`);
  return text;
};
const mailOrigin = ({ threadId, title }: typeof MailThread.Type): Contracts.MailOrigin => ({
  arrivedOver: { via: "this_machine", machine: "studio" },
  claimed: {
    environmentId: Contracts.EnvironmentId.make("22222222-2222-4222-8222-222222222222"),
    machine: "studio",
    origin: "internal",
    thread: { threadId: ThreadId.make(threadId), title },
  },
});
const screeningPrompt = ({ fromThread, open = [], ...mail }: typeof ScreenedMail.Type) =>
  messageTextForProvider(
    {
      createdBy: "agent",
      creationSource: "server",
      text: mailScreenerMessage({
        mail: {
          ...mail,
          id: Contracts.MailId.make("3f0b7c1e-5d2a-4a86-9f0e-8b1c2d3e4f50"),
          arrivedAt: "2026-10-24T09:12:00.000Z",
          actions: [],
          combined: [],
          documents: [],
          cards: [],
          files: [],
          origin: mailOrigin(fromThread),
        },
        open: open.map(({ fromThread, ...each }) => ({
          ...each,
          questions: [],
          arrivedAt: "2026-10-24T08:40:00.000Z",
          origin: mailOrigin(fromThread),
        })),
      }),
    },
    { reviewReplies: false },
  );
const reminderPrompt = (mails: ReadonlyArray<typeof UnansweredMail.Type>) =>
  messageTextForProvider(
    {
      createdBy: "agent",
      creationSource: "server",
      text: mailReminderMessage(
        mails.map(({ wrote, ...mail }) => ({
          ...mail,
          questions: [],
          replies: [{ reply: { text: wrote, answers: {}, comments: [], files: [] } }],
        })),
      ),
    },
    { reviewReplies: false },
  );
const mailAnswerPrompt = (
  {
    mailId,
    title,
    body,
    questions,
    actions,
    wrote,
    kind,
    earlierChat,
    answers = {},
    action,
  }: typeof AnsweredMail.Type,
  timeZone: string | undefined,
  outcome: typeof ClosedMail.Type.outcome | null = null,
) => {
  const { text, typedLength, records } = mailReplyMessage({
    writtenBy: "agent",
    mailId,
    title,
    takesNoAnswer: outcome,
    timeZone,
    earlier: [
      {
        by: "agent",
        id: Contracts.MailMessageId.make("c1d2e3f4-0a1b-4c2d-8e3f-5a6b7c8d9e01"),
        seq: 1,
        at: "2026-10-24T09:12:00.000Z",
        body,
        questions,
        ...(actions === undefined ? {} : { actions }),
        files: [],
      },
      ...(earlierChat === undefined
        ? []
        : [
            {
              by: "user",
              id: Contracts.MailMessageId.make("c1d2e3f4-0a1b-4c2d-8e3f-5a6b7c8d9e03"),
              seq: 2,
              at: "2026-10-24T11:03:00.000Z",
              lastSeen: 1,
              surface: "web",
              reply: { text: earlierChat, answers: {}, comments: [], files: [] },
              kind: { is: "chat", by: "t3" },
            } as const,
          ]),
    ],
    message: {
      by: "user",
      id: Contracts.MailMessageId.make("c1d2e3f4-0a1b-4c2d-8e3f-5a6b7c8d9e02"),
      seq: earlierChat === undefined ? 2 : 3,
      at: "2026-10-24T11:05:00.000Z",
      lastSeen: 1,
      surface: "web",
      reply: {
        text: wrote,
        answers,
        ...(action === undefined ? {} : { action }),
        comments: [],
        files: [],
      },
      ...(kind === undefined ? {} : { kind }),
    },
    originalPath: () => undefined,
    attached: new Map(),
  });
  return messageTextForProvider(
    {
      createdBy: "user",
      creationSource: "web",
      messageId: `${MAIL_REPLY_ID}${mailId}`,
      text,
      context: { version: 1, typedLength, records },
    },
    { reviewReplies: false },
  );
};
const withProductPrompt = ({ productPrompt, ...testCase }: McpToolUseCase): McpToolUseCase => {
  const { mocks, priorTurns, screens, unansweredMails, answeredMail, closedMail } = testCase.setup;
  return {
    ...testCase,
    ...(screens !== undefined && { prompt: screeningPrompt(screens) }),
    ...(unansweredMails !== undefined && { prompt: reminderPrompt(unansweredMails) }),
    ...(answeredMail !== undefined && {
      prompt: mailAnswerPrompt(answeredMail, testCase.setup.mailTimeZone),
    }),
    ...(closedMail?.wrote !== undefined && {
      prompt: mailAnswerPrompt(
        { ...closedMail, wrote: closedMail.wrote },
        testCase.setup.mailTimeZone,
        closedMail.outcome,
      ),
    }),
    ...(productPrompt !== undefined && { prompt: PRODUCT_PROMPTS[productPrompt] }),
    setup: {
      ...testCase.setup,
      ...(mocks !== undefined && {
        mocks: Object.fromEntries(
          Object.entries(mocks).map(([tool, mock]) => [tool, withProductTexts(mock)]),
        ),
      }),
      ...(priorTurns !== undefined && {
        priorTurns: priorTurns.map(({ productPrompt: said, ...turn }) =>
          said === undefined ? turn : { ...turn, text: PRODUCT_PROMPTS[said] },
        ),
      }),
    },
  };
};
const AnyBlock = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  Rest,
);
const Content = Schema.Union([Schema.String, Schema.Array(AnyBlock)]);
const MessagesRequest = Schema.Struct({
  system: Schema.optional(Content),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Content })),
  tools: Schema.Array(Schema.StructWithRest(Schema.Struct({ name: Schema.String }), Rest)),
});
// A CLIProxyAPI capture keeps the Anthropic body at request.provider_native.
const Capture = Schema.Struct({ request: Schema.Struct({ provider_native: MessagesRequest }) });
const ResponsesRequest = Schema.StructWithRest(
  Schema.Struct({
    input: Schema.Array(AnyBlock),
    reasoning: Schema.StructWithRest(Schema.Struct({ effort: Schema.String }), Rest),
  }),
  Rest,
);
const CodexCapture = Schema.Struct({
  request: Schema.Struct({ provider_native: ResponsesRequest }),
});
const ToolUse = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
});
const isToolUse = Schema.is(ToolUse);
const isText = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const Count = Schema.optional(Schema.NullOr(Schema.Number));
const ApiResponse = Schema.Struct({
  model: Schema.String,
  content: Schema.Array(AnyBlock),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    cache_creation_input_tokens: Count,
    cache_read_input_tokens: Count,
  }),
});

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
const addUsage = (total: Usage, usage: typeof ApiResponse.Type.usage) => {
  total.input += usage.input_tokens;
  total.output += usage.output_tokens;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
};

const text = (value: string): Block => ({ type: "text", text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");
// Claude Code marks a failed command or file call as an error.
const FAILED_OUTPUT = /^(Exit code [1-9]|<tool_use_error>)/;
const toolResult = (id: string, content: unknown): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content: valueText(content),
});
const texts = (content: typeof Content.Type) =>
  typeof content === "string" ? [content] : content.flatMap((block) => block.text ?? []);
const isT3Name = (name: string) => name.startsWith(T3_PREFIX) || name.startsWith("mcp__t3_code__");
const hasTool = (tools: ReadonlyArray<ApiTool>, name: string) =>
  tools.some((tool) => tool.name === name);

/** Grading name: T3 tools lose their MCP prefix, native tools keep the part after the last `_`. */
const CODEX_NAMES: Readonly<Record<string, string>> = {
  exec_command: "Bash",
  shell_command: "Bash",
  shell: "Bash",
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  spawn_agent: "Agent",
  apply_patch: "Edit",
  request_user_input: "AskUserQuestion",
  request_user_input_async: "AskUserQuestion",
  write_stdin: "write_stdin",
  web__run: "WebFetch",
};
export const normalizeToolName = (name: string) => {
  const bare = name.slice(name.lastIndexOf(".") + 1);
  return isT3Name(bare)
    ? bare.slice(T3_PREFIX.length)
    : (CODEX_NAMES[bare] ?? bare.slice(bare.lastIndexOf("_") + 1));
};
export const normalizeToolInput = (name: string, input: unknown) => {
  const decode = t3InputDecoders.get(normalizeToolName(name));
  if (decode !== undefined) return Option.getOrElse(decode(input), () => input);
  return normalizeToolName(name) === "Bash" && isRecord(input)
    ? { ...input, command: input.command ?? input.cmd }
    : typeof input === "string" && normalizeToolName(name) === "Edit"
      ? { patch: input }
      : input;
};

// McpHttpServer advertises each tool's JSON schema, and Claude Code passes the MCP name,
// description, and schema through unchanged.
const t3SourceTools: ReadonlyArray<Tool.Any> = [
  OrchestratorToolkit,
  ThreadToolkit,
  ThreadRecordToolkit,
  ThreadUsageToolkit,
  ThreadBudgetToolkit,
  GatewayBudgetToolkit,
  AppKeyToolkit,
  AttachmentToolkit,
  ProjectToolkit,
  EnvironmentToolkit,
  ServedSitesToolkit,
  ThemeToolkit,
  HomeWidgetToolkit,
  MailboxToolkit,
  FireToolkit,
  FeedbackToolkit,
  PreviewControlsToolkit,
  WorktreeToolkit,
  PullRequestsToolkit,
  PreviewToolkit,
  IssuesToolkit,
  DeviceToolkit,
  HtmlToolkit,
  MessageToolkit,
  ComposerPanelToolkit,
  QuickActionsToolkit,
].flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));
// McpHttpServer decodes arguments with each tool's JSON codec, which drops undeclared keys.
const t3InputDecoders = new Map(
  t3SourceTools.map((tool) => [
    tool.name,
    Schema.decodeUnknownOption(
      Schema.toCodecJson(tool.parametersSchema as Schema.Codec<unknown, unknown>),
    ),
  ]),
);
const t3Tools: ReadonlyArray<ApiTool> = t3SourceTools.map((tool) => ({
  name: `${T3_PREFIX}${tool.name}`,
  description: Tool.getDescription(tool) ?? "",
  input_schema: advertisedJsonSchema(tool),
}));
const sandboxTools: ReadonlyArray<ApiTool> = computeTools.map((tool) => ({
  name: `${T3_PREFIX}${tool.name}`,
  description: tool.description,
  input_schema: tool.inputSchema,
}));
/** The tools as they read while threads share sandboxes. */
const whileSharing = (tools: ReadonlyArray<ApiTool>): Array<ApiTool> => {
  const inJson = (value: string) => JSON.stringify(value).slice(1, -1);
  const { on } = SHARING_TEXTS;
  return JSON.parse(
    Struct.keys(on).reduce(
      (json, key) => json.replaceAll(inJson(sharingText[key]), () => inJson(on[key])),
      JSON.stringify(tools),
    ),
  );
};
const decodeComputeFailure = Schema.decodeUnknownOption(Contracts.ComputeFailure);
const decodeComputeQuota = Schema.decodeUnknownOption(Contracts.ComputeQuotaUse);
const decodeBindingStatus = Schema.decodeUnknownOption(Contracts.ComputeBindingStatus);
const decodeStartProblem = Schema.decodeUnknownOption(Contracts.ComputeStartProblem);
/**
 * What switch_to_sandbox answers: `{"$firstSandbox": {"starts": …}}` with what
 * `ThreadLaunchService.checkMove` found and the commands still `running`,
 * `{"$cannotStart": {"reason": …}}`, or `{"$subagentsRun": ["label"]}`.
 */
const decodeFirstSandbox = Schema.decodeUnknownOption(
  Schema.Struct({
    starts: Schema.Struct({
      commit: Schema.String,
      branch: Schema.optionalKey(Schema.String),
      follows: Schema.optionalKey(Schema.String),
      behind: Schema.optionalKey(Schema.Number),
      ahead: Schema.optionalKey(Schema.Number),
      base: Schema.optionalKey(Schema.Struct({ name: Schema.String, behind: Schema.Number })),
    }),
    shared: Schema.optionalKey(Schema.Literal(true)),
    running: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
    ownWorktree: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    comes: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
    stays: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
    commitsLeft: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  }),
);
/** `$mode` beside a `$computeFailure`: the thread's modes, which the refusal can name. */
const decodeMode = Schema.decodeUnknownOption(
  Schema.Struct({
    runtimeMode: Contracts.RuntimeMode,
    interactionMode: Contracts.ProviderInteractionMode,
    ownModes: Schema.Boolean,
  }),
);
/**
 * Fail a call: `$callLost`, `$computeFailure`, `$machineRefused: "That thread"`, `$startedFrom: "Laptop"`
 * (`$linkEnded`), `$sandboxStopped: {ended}` (`$cutOff`: sent; `$goesOn: "itself" | "task"`: T3 leaves a silent one), and
 * `$sandboxSilent: "itself" | "task" | "user"` before T3 knows whether it answers again. A push: `$otherPullRequest: true`,
 * `$committed: ["path"]`. In a task summary: `{"$parentUnsaved": ["path"]}`, `{"$noRoom": <quota>}`, `{"$startsKept": <time>}`.
 */
const sandboxWords = (
  name: string,
  mock: unknown,
  input: unknown,
  role: CaseSetup["role"],
): { failed?: string; mock: unknown } => {
  if (!isRecord(mock)) return { mock };
  if (mock.$otherPullRequest === true) return { mock, failed: otherPullRequest([]) };
  if (mock.$callLost === true) return { mock, failed: CALL_LOST };
  if (typeof mock.$machineRefused === "string")
    return { mock, failed: machineRefused(mock.$machineRefused).message };
  const move = Option.getOrUndefined(decodeFirstSandbox(mock.$firstSandbox));
  if (move) {
    const baseRef =
      isRecord(input) && typeof input.baseRef === "string" ? input.baseRef : undefined;
    return {
      mock: firstSandboxAnswer(
        { ...move, stays: [...move.stays] },
        baseRef,
        { continues: true, next: HAPPENS_AT_END },
        move.running.map((label) => ({ kind: "shell" as const, label })),
      ),
    };
  }
  if (Array.isArray(mock.$subagentsRun))
    return { mock: { switched: false, problem: subagentsProblem(mock.$subagentsRun.map(String)) } };
  const blocked = Option.getOrUndefined(decodeStartProblem(mock.$cannotStart));
  if (blocked)
    return {
      mock: { switched: false, problem: `${cannotStart(blocked).message} ${STAYS_HERE}` },
    };
  if (typeof mock.$startedFrom === "string") {
    const state = mock.$linkEnded === true ? "ended" : "not_allowed";
    const why = linkRefusal({ label: mock.$startedFrom }, "Workshop", "this", state);
    return { mock, failed: `${why} Nothing was started.` };
  }
  if (isRecord(mock.$computeFailure)) {
    const failure = decodeComputeFailure({
      _tag: "ComputeFailure",
      operationId: "refused",
      message: "",
      ...mock.$computeFailure,
    });
    const mode = Option.getOrUndefined(decodeMode(mock.$mode));
    return Option.isSome(failure)
      ? { mock, failed: JSON.stringify(refusal(name, failure.value, mode)) }
      : { mock };
  }
  const goesOnIn = mock.$sandboxSilent;
  if (goesOnIn === "itself" || goesOnIn === "task" || goesOnIn === "user") {
    const goesOn = goesOnIn === "user" ? undefined : goesOnIn;
    const refused = silentRefusal(mock.$cutOff === true, role === "top", goesOn);
    return { mock, failed: JSON.stringify(refused) };
  }
  if (isRecord(mock.$sandboxStopped)) {
    const status = { threadId: "thread-1", revision: 1, binding: null, ...mock.$sandboxStopped };
    const stopped = Option.getOrUndefined(decodeBindingStatus(status));
    if (!stopped) return { mock };
    const goesOn = mock.$goesOn === "itself" || mock.$goesOn === "task" ? mock.$goesOn : undefined;
    const refused = stoppedRefusal(stopped, mock.$cutOff === true, role === "top", goesOn);
    return { mock, failed: JSON.stringify(refused) };
  }
  if (Array.isArray(mock.$committed)) {
    const problems = mock.$committed.map((path) =>
      problemText(
        { rule: "withheld_file", commit: "4c1f0a92d7be", path: valueText(path) },
        { branch: "", base: "", commits: [] },
      ),
    );
    return { mock: { pushed: false, problems } };
  }
  if (!isRecord(mock.summary)) return { mock };
  const quota = decodeComputeQuota(mock.summary.$noRoom);
  if (Option.isSome(quota)) {
    const start = cannotStart({ reason: "no_room", quota: quota.value });
    return { mock: { ...mock, summary: withShared(start).message } };
  }
  if (typeof mock.summary.$startsKept === "number") {
    const startsAgainAtMs = mock.summary.$startsKept;
    const start = cannotStart({ reason: "no_starts", startsAgainAtMs, startsKept: true });
    return { mock: { ...mock, summary: withShared(start).message } };
  }
  if (!Array.isArray(mock.summary.$parentUnsaved)) return { mock };
  const paths = mock.summary.$parentUnsaved.map(valueText);
  const { message } = parentUnsaved(failure("approval_required", "workspace"), paths);
  return { mock: { ...mock, summary: message } };
};
// T3 gates these on the `preview` capability, which agent browser access decides.
const PREVIEW_TOOLS = new Set(
  [PreviewToolkit, PreviewControlsToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => tool.name),
  ),
);
const decodeForgePause = Schema.decodeUnknownOption(SourceControlRateLimitPausedError);
const decodePreviewError = Schema.decodeUnknownOption(PreviewAutomationError);
const previewFailure = (mock: unknown) => Option.getOrUndefined(decodePreviewError(mock));
const enabledWhen = (predicate: () => boolean) =>
  new Set(
    t3SourceTools
      .filter(
        (tool) => Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) === predicate,
      )
      .map((tool) => `${T3_PREFIX}${tool.name}`),
  );
// Claude Code loads a tool whose `_meta` sets anthropic/alwaysLoad up front instead of deferring it.
const alwaysLoaded = new Set([
  ...t3SourceTools
    .filter((tool) => {
      const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
      return meta !== undefined && meta["anthropic/alwaysLoad"] === true;
    })
    .map((tool) => `${T3_PREFIX}${tool.name}`),
  ...sandboxTools
    .filter((tool) => "_meta" in toolMeta(tool.name.slice(T3_PREFIX.length)))
    .map((tool) => tool.name),
]);
// Refs whose request_secret takes `value` save a secret the user already pasted, with no card.
export const savesPastedSecrets = t3Tools.some(
  (tool) =>
    tool.name === `${T3_PREFIX}request_secret` &&
    isRecord(tool.input_schema) &&
    isRecord(tool.input_schema.properties) &&
    "value" in tool.input_schema.properties,
);
/** A request_secret call that hands T3 a pasted secret, on a ref that takes one. */
const pastedSecret = (name: string, input: Readonly<Record<string, unknown>>) =>
  savesPastedSecrets && name === "request_secret" && typeof input.value === "string";
// T3 does not offer these to a delegated child, so its harness never lists them.
const hiddenFromSubagents = enabledWhen(McpInvocationContext.hiddenFromSubagents);
// Agent feedback starts off, and T3 lists its tools only while it is on.
const hiddenWhileFeedbackOff = enabledWhen(McpInvocationContext.hiddenWhileFeedbackOff);
// T3 lists PR and CI tools only to a thread whose project is on a forge it reads.
const hiddenWithoutForge = enabledWhen(McpInvocationContext.hiddenWithoutForge);
const onlyInFiredThreads = enabledWhen(McpInvocationContext.onlyInFiredThreads);
const linkedOnly = enabledWhen(McpInvocationContext.linkedCallersOnly);
const onlyWhereMailIsScreened = enabledWhen(McpInvocationContext.onlyWhereMailIsScreened);
/**
 * `tools` is T3 as shipped. `raw` takes away T3's PR, CI and issue tools and their instructions,
 * so the agent works the forge with CLIs alone, to measure what the tools save.
 */
export const ARMS = ["tools", "raw"] as const;
export type Arm = (typeof ARMS)[number];
const forgeToolNames = new Set(
  [PullRequestsToolkit, IssuesToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool: Tool.Any) => `${T3_PREFIX}${tool.name}`),
  ),
);
/** T3's text for an arm: `raw` drops the PR linking block that names T3's PR tools. */
const forArm = (value: string, arm: Arm | undefined) =>
  arm === "raw" ? value.replace(`\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`, "") : value;
const visibleT3Tools = (options: {
  readonly subagent?: boolean;
  readonly forge?: boolean;
  readonly agentFeedback?: Contracts.AgentFeedbackMode;
  readonly sandboxes?: McpToolUseCase["setup"]["sandboxes"];
  readonly arm?: Arm;
  readonly screensMail?: boolean;
  readonly fired?: boolean;
}) =>
  [
    ...t3Tools.filter(
      (tool) =>
        !(options.arm === "raw" && forgeToolNames.has(tool.name)) &&
        ((options.agentFeedback ?? "off") !== "off" || !hiddenWhileFeedbackOff.has(tool.name)) &&
        (options.forge !== false || !hiddenWithoutForge.has(tool.name)) &&
        !linkedOnly.has(tool.name) &&
        (options.fired === true || !onlyInFiredThreads.has(tool.name)) &&
        (options.screensMail === true || !onlyWhereMailIsScreened.has(tool.name)) &&
        !(options.subagent === true && hiddenFromSubagents.has(tool.name)),
    ),
    ...sandboxTools,
  ].filter((tool) => permitted(options.sandboxes, "tools/list", tool.name.slice(T3_PREFIX.length)));

/**
 * T3's Claude Code options for an eval thread: its system prompt append and its hooks. `device` and
 * `browser` say whether the thread holds the `device` and `preview` capabilities, as agent device
 * and browser access decide.
 */
const claudeQueryOptions = (
  model: Model,
  device = true,
  browser = true,
  agentFeedback: Contracts.AgentFeedbackMode = "off",
) => {
  // Refs whose text follows a capability read its flag; older ones ignore it.
  const input: Parameters<typeof makeClaudeQueryOptions>[0] & {
    readonly deviceToolsAvailable?: boolean;
    readonly browserToolsAvailable?: boolean;
  } = {
    modelSelection: { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER), model },
    nativeThreadId: "mcp-tool-use-eval",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    agentFeedback,
    deviceToolsAvailable: device,
    browserToolsAvailable: browser,
    // The evals serve every toolkit, the Home Screen widgets behind their flag included.
    homeWidgetsAvailable: true,
  };
  return makeClaudeQueryOptions(input);
};

/** Text T3 appends to Claude Code's system prompt. Delegated children get the same text. */
export const t3SystemAppend = (
  model: Model,
  device = true,
  browser = true,
  agentFeedback: Contracts.AgentFeedbackMode = "off",
) => {
  const { systemPrompt } = claudeQueryOptions(model, device, browser, agentFeedback);
  if (isRecord(systemPrompt) && systemPrompt.type === "preset" && systemPrompt.append) {
    return systemPrompt.append;
  }
  throw new Error("makeClaudeQueryOptions no longer appends T3 text to a preset prompt.");
};

/**
 * The context T3's SubagentStart hooks give a native subagent, which gets none of the append.
 * Empty when T3 registers no such hook.
 */
export const t3SubagentContext = async (model: Model, device = true, browser = true) => {
  const hooks = (claudeQueryOptions(model, device, browser).hooks?.SubagentStart ?? []).flatMap(
    (m) => m.hooks,
  );
  const input = {
    hook_event_name: "SubagentStart" as const,
    session_id: "mcp-tool-use-eval",
    transcript_path: "",
    cwd: "",
    agent_id: "mcp-tool-use-eval",
    agent_type: "general-purpose",
  };
  const outputs = await Promise.all(
    hooks.map((hook) => hook(input, undefined, { signal: AbortSignal.timeout(10_000) })),
  );
  return outputs
    .flatMap((output) =>
      "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "SubagentStart"
        ? [output.hookSpecificOutput.additionalContext ?? ""]
        : [],
    )
    .filter(Boolean)
    .join("\n\n");
};

/**
 * Size of the context T3 adds: the system text every Claude thread gets, and the tool
 * descriptions and schemas (loaded on demand here, sent up front by harnesses without
 * deferred tools). Tokens are estimated at 4 characters each.
 */
const t3ContextReport = (model: Model) => {
  const size = (chars: number) => `${chars} chars (~${Math.round(chars / 4)} tokens)`;
  const descriptions = t3Tools.reduce((sum, tool) => sum + valueText(tool.description).length, 0);
  const schemas = JSON.stringify(t3Tools).length;
  return [
    `- T3 context: system text ${size((isResponses(model) ? JSON.stringify(buildCodexAdditionalContext({ model }, { browser: true, device: true })) : t3SystemAppend(model)).length)}`,
    `tool descriptions ${size(descriptions)}`,
    `full tool schemas ${size(schemas)} across ${t3Tools.length} tools.`,
  ].join(", ");
};

const stringProperty = (description: string) => ({ type: "string", description });
const NATIVE_SCHEMAS: Readonly<Record<string, Omit<ApiTool, "name">>> = {
  WebFetch: {
    description: "Fetches content from a URL and answers the prompt about it.",
    input_schema: {
      type: "object",
      properties: {
        url: stringProperty("The URL to fetch"),
        prompt: stringProperty("What to extract"),
      },
      required: ["url", "prompt"],
    },
  },
  WebSearch: {
    description: "Searches the web and returns result titles, links, and snippets.",
    input_schema: {
      type: "object",
      properties: { query: stringProperty("The search query") },
      required: ["query"],
    },
  },
};

/** Rebuilds the parts of a captured request that every case shares. */
export const buildBase = (
  template: typeof MessagesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly subagent?: boolean;
    readonly forge?: boolean;
    /** A native subagent starts from its task: T3 appends nothing to its system prompt. */
    readonly nativeSubagent?: boolean;
    /** false: the thread has no agent device access, so T3's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so T3's text leaves the browser out. */
    readonly browserAccess?: boolean;
    /** The Agent feedback mode: on, T3 lists its tools and its text includes the mode's line. */
    readonly agentFeedback?: Contracts.AgentFeedbackMode;
    readonly sandboxes?: McpToolUseCase["setup"]["sandboxes"];
    readonly arm?: Arm;
    readonly screensMail?: boolean;
    readonly fired?: boolean;
  },
) => {
  const t3 = visibleT3Tools(options);
  const firstAssistant = template.messages.findIndex((message) => message.role === "assistant");
  const head = template.messages.slice(0, firstAssistant === -1 ? undefined : firstAssistant);
  const systemTexts = [
    template.system ?? [],
    ...head.flatMap((m) => (m.role === "system" ? [m.content] : [])),
  ]
    .flatMap(texts)
    .filter((value) => !value.startsWith("x-anthropic-billing-header:"));
  const deferredList = DEFERRED_LIST.exec(systemTexts.join("\n"))?.[2];
  if (systemTexts.filter((value) => value.includes(RUNTIME_MARKER)).length !== 1 || !deferredList) {
    throw new Error(`The template needs one ${RUNTIME_MARKER} block and a deferred tool list.`);
  }
  const nativeDeferred = deferredList.split("\n").filter((name) => name && !isT3Name(name));
  const names = [
    ...nativeDeferred,
    ...t3.filter((tool) => !alwaysLoaded.has(tool.name)).map((tool) => tool.name),
  ]
    .toSorted()
    .join("\n");
  const { model } = options;
  const append = options.nativeSubagent
    ? ""
    : forArm(
        t3SystemAppend(model, options.deviceAccess, options.browserAccess, options.agentFeedback),
        options.arm,
      );
  const modelLine = `You are powered by the model named ${MODELS[model]}. The exact model ID is ${model}.`;
  const joined = systemTexts.join("\n");
  // The capture's home directory names its user. Cases use `/home/user` paths instead.
  const cwd = /Primary working directory: (\S+)/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const anonymize = (value: string) =>
    home === undefined ? value : value.replaceAll(home, home.replace(/[^/]+$/, "user"));
  const system = systemTexts.map((value) => {
    // T3's append is the tail of its block: runtime info, PR linking, then orchestration.
    const at = value.indexOf(RUNTIME_MARKER);
    return anonymize(at === -1 ? value : value.slice(0, at) + append)
      .replace(DEFERRED_LIST, (_, header: string) => `${header}${names}\n`)
      .replace(MODEL_LINE, modelLine)
      .replace(IDENTITY, NEUTRAL_IDENTITY);
  });
  const [first] = template.messages;
  // The last block is the captured prompt.
  const reminders = (first?.role === "user" ? texts(first.content).slice(0, -1) : []).filter(
    (value) =>
      options.keepUserInstructions || !value.includes("Codebase and user instructions are"),
  );
  // gitStatus names a real repo state. Each case gets one built from its fake world instead.
  const gitStatusAt = reminders.findIndex((value) => value.includes("# gitStatus"));
  // Claude Code sends no schema for tools it only names. Web tools get their usual one, the
  // rest load open.
  const open = { type: "object", additionalProperties: true };
  const nativeSchema = (name: string) =>
    NATIVE_SCHEMAS[name] ?? { description: name, input_schema: open };
  return {
    model,
    system: system.map(text),
    reminders: reminders.filter((_, i) => i !== gitStatusAt).map((value) => text(anonymize(value))),
    gitStatusAt: gitStatusAt === -1 ? reminders.length : gitStatusAt,
    /** The shell simulator's cwd and OS follow the template's environment section. */
    environment: {
      cwd: anonymize(cwd),
      platform: /Platform: (\w+)/.exec(joined)?.[1] ?? "linux",
      date: /Today's date is ([\d-]+)/.exec(reminders.join("\n"))?.[1],
    },
    nativeTools: [
      ...template.tools.filter((tool) => !isT3Name(tool.name)),
      ...t3.filter((tool) => alwaysLoaded.has(tool.name)),
    ],
    /** Tools ToolSearch loads: T3 tools from source, and native tools the template only names. */
    t3,
    deferred: [...t3, ...nativeDeferred.map((name) => ({ name, ...nativeSchema(name) }))],
  };
};

type Base = ReturnType<typeof buildBase> & {
  readonly codex?: typeof ResponsesRequest.Type;
  readonly direct?: true;
  /** A sandboxed thread's session: T3 puts `preamble` ahead of each user message. */
  readonly sandbox?: {
    readonly context: Contracts.ComputeSessionContext;
    readonly preamble: string;
  };
  /** What T3's SubagentStart hooks give a native subagent. */
  readonly subagentContext?: string;
};

const EVAL_ENVIRONMENT_ID = EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
const SANDBOX = {
  binding: {
    threadId: "thread-1",
    revision: 1,
    state: "bound",
    target: { targetId: "sandbox-1", generation: 1 },
    provider: "sbx",
    environmentId: EVAL_ENVIRONMENT_ID,
    workspaceId: "workspace-1",
    roots: ["/home/t3-5be1a09c/project"],
    policyRevision: 1,
    snapshotDigest: null,
    skillDigest: null,
  },
  keepFolder: "/home/t3-5be1a09c/keep",
  grants: [],
  instructions: "",
  skillIndex: "",
  sandboxName: "Sandbox amber",
  hostName: "workshop",
  machines: [{ environmentId: EVAL_ENVIRONMENT_ID, name: "workshop", access: null }],
};
const decodeSandbox = Schema.decodeUnknownSync(Contracts.ComputeSessionContext);
const decodeStatus = Schema.decodeUnknownSync(Contracts.ComputeBindingStatus);
const START_MACHINE_ACCESS = {
  target: Schema.decodeSync(Contracts.ComputeTargetRef)({
    targetId: "machine-1",
    generation: 1,
  }),
  expiresAtMs: 4102444800000,
};

/** A sandboxed Claude thread. T3 builds its options up from nothing, so no capture is needed. */
const buildSandboxBase = (
  model: Model,
  { role, forge = true, sandboxes, sandbox, userInstructions, projectSkills }: CaseSetup,
): Base => {
  const context = decodeSandbox({
    ...SANDBOX,
    ...(sandboxes === "bound_root" && { maySwitch: true }),
    ...(userInstructions && { instructions: userInstructionsText(userInstructions) }),
    ...(projectSkills && {
      skillIndex: projectSkillIndex(
        [{ root: SANDBOX.binding.roots[0]!, skills: projectSkills }],
        [],
      ),
    }),
    ...sandbox,
  });
  const cwd = context.binding.roots[0]!;
  const { systemPrompt } = isolatedOptions(claudeQueryOptions(model), { cwd }, context);
  const t3 = visibleT3Tools({ subagent: role === "delegated-child", forge, sandboxes });
  return {
    model,
    system: [text(valueText(systemPrompt))],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd, platform: "linux", date: undefined },
    nativeTools: t3,
    t3,
    deferred: [],
    sandbox: { context, preamble: turnPreamble(context).turn(context) },
  };
};

/** Keep the captured harness prompt and tools; replace app-owned context and the real user. */
const buildCodexBase = (
  template: typeof ResponsesRequest.Type,
  options: {
    readonly model: Model;
    readonly keepUserInstructions: boolean;
    readonly effort?: string | undefined;
    readonly subagent?: boolean;
    readonly forge?: boolean;
    /** false: the thread has no agent device access, so T3's text leaves devices out. */
    readonly deviceAccess?: boolean;
    /** false: the thread has no agent browser access, so T3's text leaves the browser out. */
    readonly browserAccess?: boolean;
    /** The Agent feedback mode: on, T3 lists its tools and its text includes the mode's line. */
    readonly agentFeedback?: Contracts.AgentFeedbackMode;
    readonly sandboxes?: McpToolUseCase["setup"]["sandboxes"];
    readonly arm?: Arm;
    readonly screensMail?: boolean;
    readonly fired?: boolean;
  },
): Base => {
  const t3 = visibleT3Tools(options);
  const contentText = (item: Block) =>
    Array.isArray(item.content)
      ? item.content.map((block: Block) => valueText(block.text)).join("\n")
      : valueText(item.content);
  const joined = template.input.map(contentText).join("\n");
  if (!joined.includes("<t3_code_runtime>"))
    throw new Error("Codex template needs full T3 context.");
  const cwd = /<cwd>(.*?)<\/cwd>/.exec(joined)?.[1] ?? "/home/user/app";
  const home = /^\/(?:home|Users)\/[^/]+/.exec(cwd)?.[0];
  const clean = (s: string) => (home ? s.replaceAll(home, home.replace(/[^/]+$/, "user")) : s);
  const effort = options.effort ?? template.reasoning.effort;
  const message = (value: string, role = "developer") => ({
    type: "message",
    role,
    content: [{ type: "input_text", text: value }],
  });
  // The captured <collaboration_mode> message stays: Codex supplies its own mode text natively.
  const input = template.input.flatMap((item) => {
    const content = contentText(item);
    if (content.includes("<t3_code_")) return [];
    if (item.role === "user") {
      const env = /<environment_context>[\s\S]*?<\/environment_context>/.exec(content)?.[0];
      return env ? [message(clean(options.keepUserInstructions ? content : env), "user")] : [];
    }
    // Only harness messages and tools. A captured turn's answers and tool calls would leak into
    // every case.
    if (item.type !== "message" && item.type !== "additional_tools") return [];
    if (item.role === "assistant") return [];
    return [JSON.parse(clean(JSON.stringify(item))) as Block];
  });
  const context = buildCodexAdditionalContext(
    {
      model: options.model,
      reasoningEffort: effort,
      agentFeedback: options.agentFeedback ?? "off",
    },
    {
      browser: options.browserAccess ?? true,
      device: options.deviceAccess ?? true,
      homeWidgets: true,
      gatewayBudget: true,
    },
  );
  input.push(
    ...Object.entries(context).map(([key, entry]) =>
      message(`<${key}>${forArm(entry.value, options.arm)}</${key}>`),
    ),
  );
  const nativeTools = input
    .flatMap((item) =>
      item.type === "additional_tools" && Array.isArray(item.tools)
        ? item.tools.flatMap((ns: unknown) =>
            isRecord(ns) && Array.isArray(ns.tools) ? ns.tools : [],
          )
        : [],
    )
    .filter((tool): tool is ApiTool => isRecord(tool) && typeof tool.name === "string");
  if (!nativeTools.some((tool) => tool.name === "exec"))
    throw new Error("Codex template needs code-mode exec.");
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: {
      cwd: clean(cwd),
      platform: cwd.startsWith("/Users/") ? "darwin" : "linux",
      date: /<current_date>(.*?)<\/current_date>/.exec(joined)?.[1],
    },
    nativeTools,
    t3,
    deferred: [...t3],
    codex: { ...template, input, reasoning: { ...template.reasoning, effort } },
  };
};

const DIRECT_NATIVE_TOOLS: ReadonlyArray<ApiTool> = [
  {
    name: "exec_command",
    description: "Run a shell command in the workspace and return its output.",
    input_schema: {
      type: "object",
      properties: { cmd: stringProperty("The shell command to run") },
      required: ["cmd"],
    },
  },
  {
    name: "read_file",
    description: "Read a file from the workspace.",
    input_schema: {
      type: "object",
      properties: { file_path: stringProperty("Path to the file to read") },
      required: ["file_path"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file in the workspace.",
    input_schema: {
      type: "object",
      properties: {
        file_path: stringProperty("Path to the file to write"),
        content: stringProperty("Full file contents"),
      },
      required: ["file_path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Replace an exact string in an existing workspace file.",
    input_schema: {
      type: "object",
      properties: {
        file_path: stringProperty("Path to the file to edit"),
        old_string: stringProperty("Exact text to replace"),
        new_string: stringProperty("Replacement text"),
      },
      required: ["file_path", "old_string", "new_string"],
    },
  },
  {
    name: `${T3_PREFIX}tool_search`,
    description:
      "Find T3 Code MCP tools not yet declared directly. Returns tool names, descriptions, and JSON schemas and loads them for direct use.",
    input_schema: {
      type: "object",
      properties: { query: stringProperty("Keywords or exact tool name") },
      required: ["query"],
    },
  },
  {
    name: `${T3_PREFIX}tool_call`,
    description: "Invoke any T3 Code MCP tool by exact name after finding its schema.",
    input_schema: {
      type: "object",
      properties: {
        name: stringProperty("Exact T3 MCP tool name"),
        arguments: { type: "object", description: "Arguments object for that tool" },
      },
      required: ["name"],
    },
  },
];

const DIRECT_EAGER_T3 = new Set([
  `${T3_PREFIX}orchestrator_capabilities`,
  `${T3_PREFIX}delegate_task`,
  `${T3_PREFIX}task_status`,
]);

const DIRECT_DEFERRED_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly, call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

export const buildDirectResponsesBase = (options: {
  readonly model: Model;
  readonly effort?: string | undefined;
  readonly subagent?: boolean;
  readonly forge?: boolean;
  readonly deviceAccess?: boolean;
  readonly browserAccess?: boolean;
  readonly agentFeedback?: Contracts.AgentFeedbackMode;
  readonly sandboxes?: McpToolUseCase["setup"]["sandboxes"];
  readonly arm?: Arm;
  readonly screensMail?: boolean;
  readonly fired?: boolean;
}): Base => {
  const t3 = visibleT3Tools(options);
  const cwd = "/home/user/app";
  const effort = options.effort ?? "high";
  const message = (value: string, role = "developer"): Block => ({
    type: "message",
    role,
    content: [{ type: "input_text", text: value }],
  });
  const context = buildCodexAdditionalContext(
    {
      model: options.model,
      reasoningEffort: effort,
      agentFeedback: options.agentFeedback ?? "off",
    },
    {
      browser: options.browserAccess ?? true,
      device: options.deviceAccess ?? true,
      homeWidgets: true,
      gatewayBudget: true,
    },
  );
  const input: Array<Block> = [
    message("You are Codex, a coding agent. You and the user share one workspace."),
    ...Object.entries(context).map(([key, entry]) =>
      message(`<${key}>${forArm(entry.value, options.arm)}</${key}>`),
    ),
    message(DIRECT_DEFERRED_INSTRUCTIONS),
    message(
      `<environment_context>\n  <cwd>${cwd}</cwd>\n  <shell>bash</shell>\n</environment_context>`,
      "user",
    ),
  ];
  const nativeTools = [
    ...DIRECT_NATIVE_TOOLS,
    ...t3.filter((tool) => DIRECT_EAGER_T3.has(tool.name)),
  ];
  return {
    model: options.model,
    system: [],
    reminders: [],
    gitStatusAt: 0,
    environment: { cwd, platform: "linux", date: undefined },
    nativeTools,
    t3,
    deferred: [...t3],
    direct: true,
    codex: { input, reasoning: { effort }, tool_choice: "auto" },
  };
};

export const directToolName = (name: string): string => {
  if (name === "Bash") return "exec_command";
  if (name === "Read") return "read_file";
  if (name === "Write") return "write_file";
  if (name === "Edit") return "edit_file";
  return name.replace(T3_PREFIX, "mcp__t3_code__");
};

const directToolInput = (name: string, input: unknown): unknown => {
  if (name === "Bash" && isRecord(input)) {
    const { command, ...rest } = input;
    return { ...rest, cmd: input.cmd ?? command };
  }
  return input;
};

export const directMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "function_call",
            call_id: block.id,
            name: directToolName(valueText(block.name)),
            arguments: JSON.stringify(directToolInput(valueText(block.name), block.input) ?? {}),
          }
        : block.type === "tool_result"
          ? {
              type: "function_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                block.type === "image" && isRecord(block.source)
                  ? {
                      type: "input_image",
                      image_url: `data:image/png;base64,${valueText(block.source.data)}`,
                    }
                  : {
                      type: message.role === "user" ? "input_text" : "output_text",
                      text: valueText(block.text),
                    },
              ],
            },
    ),
  );

export const searchDirectTools = (
  t3: ReadonlyArray<ApiTool>,
  query: string,
): ReadonlyArray<ApiTool> => {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  if (terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")) {
    terms.push("schedule_task");
  }
  return t3
    .map((tool) => {
      const bare = normalizeToolName(tool.name).toLowerCase();
      const desc = valueText(tool.description).toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (term === bare) score += 100;
        else if (bare.includes(term)) score += 3;
        else if (desc.includes(term)) score += 1;
      }
      return { tool, score };
    })
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, 10)
    .map((entry) => entry.tool);
};

const formatDirectSearchResult = (found: ReadonlyArray<ApiTool>) => {
  const listed: Array<Record<string, unknown>> = [];
  for (const tool of found) {
    const full = {
      name: normalizeToolName(tool.name),
      description: valueText(tool.description),
      inputSchema: tool.input_schema,
    };
    if (Buffer.byteLength(JSON.stringify({ tools: [...listed, full] }), "utf8") <= 8_000) {
      listed.push(full);
      continue;
    }
    const compact = {
      name: normalizeToolName(tool.name),
      description: valueText(tool.description),
    };
    if (Buffer.byteLength(JSON.stringify({ tools: [...listed, compact] }), "utf8") <= 8_000) {
      listed.push(compact);
      continue;
    }
    break;
  }
  return { tools: listed };
};

/** Moves a base to a case's `world.cwd`: the harness prompt, the shell and file pills follow. */
const inWorldCwd = (base: Base, cwd: string | undefined): Base =>
  cwd === undefined
    ? base
    : (JSON.parse(
        JSON.stringify(base).replaceAll(base.environment.cwd, () =>
          JSON.stringify(cwd).slice(1, -1),
        ),
      ) as Base);

/** Replay prior calls in Codex's wire format, including Claude-shaped file operations. */
const codexCall = (name: string, input: unknown) => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash")
    return `text(await tools.exec_command(${JSON.stringify({ ...args, cmd: args.command })}));`;
  if (["Read", "Write", "Edit"].includes(name)) {
    const file = valueText(args.file_path);
    const command =
      name === "Read"
        ? `cat ${JSON.stringify(file)}`
        : name === "Write"
          ? `cat > ${JSON.stringify(file)} <<'EVAL_EOF'\n${valueText(args.content)}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${JSON.stringify(file)}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`;
  }
  return `text(await tools.${name.replace("mcp__t3-code__", "mcp__t3_code__")}(${JSON.stringify(input)}));`;
};
const codexMessages = (messages: ReadonlyArray<ApiMessage>): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "custom_tool_call",
            call_id: block.id,
            name: "exec",
            input: codexCall(valueText(block.name), block.input),
          }
        : block.type === "tool_result"
          ? {
              type: "custom_tool_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                block.type === "image" && isRecord(block.source)
                  ? {
                      type: "input_image",
                      image_url: `data:image/png;base64,${valueText(block.source.data)}`,
                    }
                  : {
                      type: message.role === "user" ? "input_text" : "output_text",
                      text: valueText(block.text),
                    },
              ],
            },
    ),
  );
/** One tool call the shell simulator has answered, or one from the case's prior turns. */
type ShellEntry = { readonly tool: string; readonly input: unknown; readonly output: string };
/** PRs T3 links by itself because a shell command created them, as `gh pr create` does. */
const createdPullRequests = ({ tool, input, output }: ShellEntry) =>
  tool === "Bash" && isRecord(input) && typeof input.command === "string"
    ? changeRequestsCreatedBy(input.command, output).map(({ url }) => url)
    : [];

/** The PR number a shell command opened for `branch`; `--head` naming another branch is not it. */
const branchPullRequestCreatedBy = (entry: ShellEntry, branch: string | undefined) => {
  const command = isRecord(entry.input) ? valueText(entry.input.command) : "";
  const head = /--head[=\s]+["']?([^\s"']+)/.exec(command)?.[1];
  if (head !== undefined && branch !== undefined && head.split(":").at(-1) !== branch) {
    return undefined;
  }
  return createdPullRequests(entry)
    .map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]))
    .find((number) => number > 0);
};
/** The branch push_compute_commits last pushed, or the shell last checked out, else the world's. */
const checkedOutBranch = (sample: Sample) => {
  const pushed = [...sample.sandboxPushes.keys()].at(-1);
  if (pushed !== undefined) return pushed;
  let branch = sample.testCase.setup.world?.branch ?? "";
  for (const entry of sample.shell) {
    for (const part of shellParts(entry)) branch = switchedTo(part) ?? branch;
  }
  return branch;
};
/** A shell entry's commands, split at separators, with fd redirects dropped. */
const shellParts = (entry: ShellEntry) =>
  (isRecord(entry.input) ? valueText(entry.input.command) : "")
    .replace(/\s\d?>&\d/g, "")
    .split(/[;&|\n]+/);
/** The branch one command checks out or switches to, if it does. */
const switchedTo = (part: string) => {
  // `git checkout <ref> -- <paths>` restores files and stays on the branch.
  if (/\s--(\s|$)/.test(part)) return undefined;
  return /\bgit (?:checkout|switch)\s+(?:-[bcBC]\s+)?([A-Za-z0-9][\w./-]*)\s*$/.exec(
    part.trim(),
  )?.[1];
};

/**
 * One sample's state. ToolSearch adds loaded schemas to `tools`, like Claude Code. `shell` is the
 * history the simulator keeps consistent with; `linked`, `nextTask` and `threads` do the same for
 * T3 results.
 */
type Sample = {
  readonly testCase: McpToolUseCase;
  readonly base: Base;
  readonly tools: Array<ApiTool>;
  readonly repo: string;
  readonly shell: Array<ShellEntry>;
  readonly shellUsage: Usage;
  readonly linked: Set<string>;
  /** The branch PR the agent opened in this sample, which links alone do not prove. */
  openedPullRequest: number | undefined;
  /** PRs pull_request_create opened from branches other than the world's, by branch. */
  readonly openedByBranch: Map<string, number>;
  /** PRs pull_request_create opened, as reads show them from then on. */
  readonly openedPullRequests: Array<Readonly<Record<string, unknown>>>;
  /** Heads push_compute_commits pushed, by branch, the latest last. T3 opens the PR from that one. */
  readonly sandboxPushes: Map<string, string>;
  /** PR changes the agent made through T3's tools, which gh and the host show from then on. */
  readonly repositoryChanges: Array<string>;
  /** PRs pull_request_merge merged, as `repo#number`, which reads show as merged from then on. */
  readonly merged: Set<string>;
  readonly codeStore: Record<string, unknown>;
  nextTask: number;
  /** Threads the agent launched in this sample, by id, so reading one shows its own brief. */
  readonly threads: Map<string, { readonly title: string; readonly brief: string }>;
  /** Files T3's request_secret saved in this sample, in call order. */
  readonly secretFiles: Array<string>;
  /** Files request_secret saved for `secret: false` fields, with their labels. */
  readonly plainFiles: Array<{ readonly file: string; readonly label: string }>;
  secretRequests: number;
  /** T3's device tools, once `withDevices` builds them for a world with devices. */
  devices?: DeviceTools;
  /** T3's results for prior device calls whose case result is "default". */
  readonly priorResults: Map<unknown, string>;
  /** Prior calls whose T3 result is an error, so the agent sees it as one. */
  readonly priorErrors: Set<unknown>;
  /** T3's t3_background_wait, once `withBackgroundWait` builds it for `world.backgroundTasks`. */
  backgroundWait?: BackgroundWait;
  /** Calls so far per mocked tool, for mocks that answer in sequence. */
  readonly mockCalls: Map<string, number>;
  /** `world.pendingQuestions` request ids the agent answered. */
  readonly answered: Set<string>;
  /** The layout this sample's last t3_theme_set stored; t3_theme_read then returns it, as T3 does. */
  sidebarRowLayout?: StoredSidebarRowLayout;
};

const SHELL_TOOLS = new Set(["Bash", "Read", "Edit", "Write", "WebFetch"]);

export const makeSample = (testCase: McpToolUseCase, base: Base): Sample => {
  const prior = testCase.setup.priorTurns ?? [];
  const priorCalls = prior.flatMap((turn) => turn.toolCalls ?? []);
  const repo = testCase.setup.world?.repo ?? "acme/app";
  const urls = [
    ...(testCase.setup.world?.linkedPullRequests ?? []).map(
      ({ number }) => pullRequest(repo, { number }).url,
    ),
    ...priorCalls.flatMap((call) =>
      ["link_pull_request", "watch_pull_request"].includes(call.tool) && isRecord(call.input)
        ? [pullRequest(repo, call.input).url]
        : call.tool === "link_pull_requests" &&
            isRecord(call.input) &&
            Array.isArray(call.input.urls)
          ? call.input.urls
              .filter((url) => PULL_REQUEST_URL.test(valueText(url)))
              .map((url) => pullRequest(repo, { url }).url)
          : [],
    ),
  ];
  const taskNumbers = [...valueText(prior).matchAll(/task-(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  const shell = priorCalls
    .filter((call) => SHELL_TOOLS.has(call.tool))
    .map(({ tool, input, result }) => ({ tool, input, output: valueText(result) }));
  return {
    testCase,
    base,
    tools: [...base.nativeTools],
    repo: testCase.setup.world?.repo ?? "acme/app",
    shell,
    shellUsage: emptyUsage(),
    linked: new Set([...urls, ...shell.flatMap(createdPullRequests)]),
    openedByBranch: new Map(),
    openedPullRequests: [],
    sandboxPushes: new Map(),
    repositoryChanges: [],
    merged: new Set(),
    openedPullRequest:
      shell
        .map((entry) => branchPullRequestCreatedBy(entry, testCase.setup.world?.branch))
        .find((number) => number !== undefined) ??
      priorCalls
        .filter((call) => call.tool === "pull_request_create")
        .map((call) => Number(/\/pull\/(\d+)/.exec(valueText(call.result))?.[1]))
        .find((number) => number > 0),
    codeStore: {},
    nextTask: Math.max(0, ...taskNumbers) + 1,
    threads: new Map(),
    secretFiles: [],
    plainFiles: [],
    secretRequests: 0,
    priorResults: new Map(),
    priorErrors: new Set(),
    mockCalls: new Map(),
    answered: new Set(),
  };
};

/**
 * A `{"$sequence": [...]}` mock answers its nth call with the nth result, then repeats the last.
 * A `{"$byArgs": [{"args": {...}, "result": ...}]}` mock answers with the first entry whose `args`
 * match the call partially, as `expect` matches them; with none, the runner's default.
 */
const nextMock = (sample: Sample, name: string, mock: unknown, input: unknown) =>
  withInput(pickMock(sample, name, mock, input), input);

const withInput = (mock: unknown, input: unknown): unknown => {
  if (typeof mock === "string" && mock.startsWith("$input."))
    return isRecord(input) ? input[mock.slice("$input.".length)] : undefined;
  if (Array.isArray(mock)) return mock.map((item) => withInput(item, input));
  return isRecord(mock)
    ? Object.fromEntries(Object.entries(mock).map(([key, value]) => [key, withInput(value, input)]))
    : mock;
};

const pickMock = (sample: Sample, name: string, mock: unknown, input: unknown) => {
  if (isRecord(mock) && Array.isArray(mock.$byArgs)) {
    const hit = mock.$byArgs.find((entry) => isRecord(entry) && matches(entry.args ?? {}, input));
    return isRecord(hit) ? hit.result : undefined;
  }
  if (!isRecord(mock) || !Array.isArray(mock.$sequence) || mock.$sequence.length === 0) return mock;
  const n = sample.mockCalls.get(name) ?? 0;
  sample.mockCalls.set(name, n + 1);
  return mock.$sequence[Math.min(n, mock.$sequence.length - 1)];
};

/**
 * Builds T3's device tools for a world with devices. Prior device calls whose result is "default"
 * run first, in order and without the case's mocks, so their results and sessions are T3's. As in
 * the real flow, device_open starts no agent-device session: one starts at a launcher `open` in the
 * sample's shell history, prior turns included, or where `world.agentDeviceSessions` declares it.
 */
export const withDevices = Effect.fn("evaluateMcpToolUse.withDevices")(function* (sample: Sample) {
  const world = sample.testCase.setup.world;
  if (world?.devices === undefined) return;
  sample.devices = yield* makeDeviceTools(
    { ...world, devices: world.devices },
    sample.base.environment,
  );
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || !isDeviceTool(call.tool)) continue;
    sample.priorResults.set(call, (yield* sample.devices.call(call.tool, call.input)).text);
  }
});

/** Replays what a real turn saw for a prior T3 call that failed: its result is "default" or `$callLost`. */
export const withPriorRefusals = (sample: Sample) => {
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (!isRecord(call.input)) continue;
    const refused =
      call.result === "default"
        ? productRefusal(sample, call.tool, call.input)
        : sandboxWords(call.tool, call.result, call.input, sample.testCase.setup.role).failed;
    if (refused === undefined) continue;
    sample.priorResults.set(call, refused);
    sample.priorErrors.add(call);
  }
};

/**
 * Builds T3's t3_background_wait for a world with background tasks, and answers prior waits whose
 * result is "default" with T3's result.
 */
export const withBackgroundWait = Effect.fn("evaluateMcpToolUse.withBackgroundWait")(function* (
  sample: Sample,
) {
  const running = sample.testCase.setup.world?.backgroundTasks;
  if (running === undefined) return;
  const backgroundWait = yield* makeBackgroundWait(running);
  sample.backgroundWait = backgroundWait;
  for (const call of (sample.testCase.setup.priorTurns ?? []).flatMap((t) => t.toolCalls ?? [])) {
    if (call.result !== "default" || call.tool !== "t3_background_wait") continue;
    const result = yield* backgroundWait(call.input);
    sample.priorResults.set(call, result.text);
    if (result.isError) sample.priorErrors.add(call);
  }
});

// Main's history under every case's world.
const MAIN_COMMITS = [
  { sha: "9f2c1ab", subject: "feat(web): show the model name in the thread header" },
  { sha: "4e7d2c0", subject: "fix(server): retry provider start once on ENOENT" },
  { sha: "b81f3d9", subject: "chore: update dependencies" },
];

/**
 * The gitStatus Claude Code shows when a session starts, built from the case's world. Commits and
 * a branch that the prior turns made (their tool results show it) came later, so they are left out.
 */
const gitStatus = ({ setup }: McpToolUseCase) => {
  const prior = valueText(setup.priorTurns ?? []);
  const branch = setup.world?.branch ?? "main";
  const commits = [...(setup.world?.commits ?? []), ...MAIN_COMMITS].filter(
    (commit) => !prior.includes(` ${commit.sha}] `),
  );
  return [
    "As you answer the user's questions, you can use the following context:",
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
    "",
    `Current branch: ${prior.includes(`Switched to a new branch '${branch}'`) ? "main" : branch}`,
    "",
    "Main branch (you will usually use this for PRs): main",
    "",
    "Status:",
    setup.world?.status || "(clean)",
    "",
    "Recent commits:",
    ...commits.slice(0, 5).map((commit) => `${commit.sha} ${commit.subject}`),
    "",
    "Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
  ].join("\n");
};

const findTool = (base: Base, bare: string) =>
  [...base.nativeTools, ...base.deferred].find((tool) => normalizeToolName(tool.name) === bare) ??
  (base.codex ? { name: bare } : undefined);

/** Adds deferred schemas to `tools` and returns the ToolSearch result Claude Code sends. */
const loadTools = (tools: Array<ApiTool>, id: string, found: ReadonlyArray<ApiTool>): Block => {
  for (const tool of found) {
    if (!hasTool(tools, tool.name)) tools.push({ ...tool, defer_loading: true });
  }
  const content = found.map((tool) => ({ type: "tool_reference", tool_name: tool.name }));
  return { type: "tool_result", tool_use_id: id, content };
};

const HANDOFF_THREAD = "7c0f5a52-3c1e-4d0b-9a57-0d6a1f2b8e44";
const decodeTextBlocks = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
);
const decodeTurnItem = Schema.decodeUnknownSync(Contracts.OrchestrationV2TurnItem);
const decodeHandoff = Schema.decodeUnknownSync(Contracts.OrchestrationV2ContextHandoff);
const decodeProviderThread = Schema.decodeUnknownSync(Contracts.OrchestrationV2ProviderThread);

const firePrompt = (
  role: NonNullable<CaseSetup["fire"]>,
  text: string,
  shots: CaseSetup["fireScreenshots"],
  fireFeed?: CaseSetup["fireFeed"],
) => {
  if (role === "route") {
    const records = shots?.map(
      ({ appName, windowTitle, png }, index): Contracts.ImageContextRecord => ({
        kind: "image",
        version: 1,
        contextId: toKindScopedComposerContextId("image", String(index)),
        label: appName,
        name: `image-${index}.png`,
        mimeType: "image/png",
        sizeBytes: Buffer.from(png, "base64").length,
        attachmentId: `image-${index}`,
        source: { kind: "snap-shot", capturedAt: "2026-12-26T12:00:00.000Z", appName, windowTitle },
      }),
    );
    return messageTextForProvider(
      {
        createdBy: "user",
        creationSource: shots ? "web" : "mobile",
        fired: true,
        text,
        ...(records && {
          context: { version: 1, records },
          attachments: records.map(({ attachmentId }) => ({ type: "image", id: attachmentId })),
        }),
      },
      { reviewReplies: false, ...(fireFeed && { fireFeed }) },
    );
  }
  const threadId = ThreadId.make(role === "linked-quote" ? "quote-origin" : "fire-origin");
  const linked = role === "linked" || role === "linked-quote";
  const environmentId = linked
    ? EnvironmentId.make("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
    : EVAL_ENVIRONMENT_ID;
  const source = { environmentId, threadId, messageId: Contracts.MessageId.make("voice-note") };
  const by = { threadId, environmentId, title: role === "linked-quote" ? "Discussion" : "Fire" };
  const record: Contracts.QuoteContextRecord = {
    version: 1,
    kind: "quote",
    contextId: toKindScopedComposerContextId("quote", "fire"),
    label: "Unsigned",
    request: source,
    ...(role === "linked" && { forwardedFire: true as const }),
    ...(!linked && { fired: { by, deliveryId: Contracts.FireDeliveryId.make("delivery") } }),
    quote: {
      found: "original",
      text,
      source,
      author: { createdBy: "user" },
      sentAt: "2026-01-01T00:00:00Z",
      laterFromSigner: { signed: 0, unsigned: 0 },
      ...(linked && { attestedBy: environmentId }),
    },
  };
  return messageTextForProvider(
    {
      createdBy: "agent",
      creationSource: "mcp",
      ...(linked ? { linkedSender: by } : { senderThreadId: threadId }),
      text: formatComposerContextReference(record),
      context: { version: 1, records: [record] },
    },
    { reviewReplies: false },
  );
};

const senderOf = ({ senderThreadId }: CaseSetup) =>
  senderThreadId === undefined
    ? { createdBy: "user" as const, creationSource: "web" as const }
    : {
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        senderThreadId: ThreadId.make(senderThreadId),
      };

/** The history T3 sends a new session of a thread that has one finished turn. */
const handoffContext = (setup: CaseSetup, handoff: NonNullable<CaseSetup["handoff"]>) => {
  const runId = `run:thread:${HANDOFF_THREAD}:ordinal:1`;
  const providerThreadId = "provider-thread:nbVbzXxkNghtBEP8EmTiQi";
  const at = DateTime.makeUnsafe("2026-12-23T09:10:00Z");
  const items = handoff.map((item, index) =>
    decodeTurnItem({
      id:
        "user" in item
          ? `turn-item:message:message%3Athread%3A${HANDOFF_THREAD}%3Aordinal%3A1`
          : `turn-item:provider:claudeAgent:native-item:msg_${index}%3Atext%3A0`,
      threadId: HANDOFF_THREAD,
      runId,
      nodeId: null,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      ...("user" in item
        ? {
            type: "user_message",
            messageId: "message:1",
            inputIntent: "turn_start",
            text: item.user,
            attachments: [],
            ...senderOf(setup),
          }
        : "assistant" in item
          ? {
              type: "assistant_message",
              messageId: `message:${index}`,
              text: item.assistant,
              streaming: false,
            }
          : {
              type: "command_execution",
              input: item.command,
              output: item.output,
              exitCode: 0,
            }),
    }),
  );
  const coveredRunOrdinals = { from: 1, to: 1 };
  const record = decodeHandoff({
    id: "handoff:1",
    threadId: HANDOFF_THREAD,
    targetRunId: `run:thread:${HANDOFF_THREAD}:ordinal:2`,
    fromProviderThreadIds: [providerThreadId],
    toProviderThreadId: "provider-thread:next",
    coveredRunOrdinals,
    strategy: "full_thread_summary",
    status: "ready",
    summaryMessageId: null,
    summaryText: "",
    history: {
      messages: items.flatMap((item) => {
        const message = historicalMessage(limitCommandOutput(item));
        return message ? [{ ...message, runStatus: "completed" }] : [];
      }),
      coverage: handoffCoverage({ threadId: HANDOFF_THREAD, coveredRunOrdinals, items }),
      omittedItems: 0,
    },
    createdByProviderInstanceId: null,
    createdAt: at,
    updatedAt: at,
  });
  return Effect.runSync(
    deliverContextHandoffs({
      handoffs: [record],
      providerThread: decodeProviderThread({
        id: "provider-thread:next",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        providerSessionId: null,
        appThreadId: HANDOFF_THREAD,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
      }),
      budget: DEFAULT_HANDOFF_TOKEN_CAP,
      alreadyDeliveredItemIds: new Set(),
      persist: () => Effect.void,
    }),
  ).context;
};

/** Messages for a case: reminders, context, prior turns with real tool blocks, then the prompt. */
export const buildMessages = (sample: Sample) => {
  const { testCase, base, tools } = sample;
  const messages: Array<ApiMessage> = [];
  const push = (role: ApiMessage["role"], ...blocks: ReadonlyArray<Block>) => {
    const last = messages.at(-1);
    if (last?.role !== role) messages.push({ role, content: blocks });
    else messages[messages.length - 1] = { role, content: [...last.content, ...blocks] };
  };
  const { role, context, delegateRole, priorTurns = [] } = testCase.setup;
  const sideChat = testCase.setup.sideChat;
  if (testCase.prompt === "" && (role !== "top" || sideChat !== undefined)) {
    throw new Error(
      `${testCase.id}: Empty-prompt replay requires a top-level thread without side-chat context.`,
    );
  }
  const sideChatContext =
    sideChat === undefined
      ? undefined
      : makeSideChatContext({
          parentThreadId: ThreadId.make(sideChat.parentThreadId),
          digest: sideChat.digest,
        });
  const native = role === "native-subagent";
  const notes = [
    native
      ? "You are a subagent started by the parent agent's Agent tool. Your final message goes to the parent agent, not to the user."
      : undefined,
    context,
  ];
  const reminders = base.sandbox
    ? []
    : base.reminders.toSpliced(base.gitStatusAt, 0, reminder(gitStatus(testCase)));
  push("user", ...reminders, ...notes.flatMap((note) => (note ? [reminder(note)] : [])));
  const toolSearch = findTool(base, "ToolSearch")?.name ?? "ToolSearch";
  let nextId = 0;
  for (const turn of priorTurns) {
    const calls = (turn.toolCalls ?? []).map((call) => {
      const tool = findTool(base, call.tool);
      // A returned thread keeps its calls of tools it had only in the sandbox.
      if (tool === undefined && !testCase.setup.returned)
        throw new Error(`${testCase.id}: unknown prior tool ${call.tool}.`);
      const builder = isDeviceTool(call.tool)
        ? "withDevices"
        : call.tool === "t3_background_wait"
          ? "withBackgroundWait"
          : undefined;
      if (call.result === "default" && builder && !sample.priorResults.has(call)) {
        throw new Error(`${testCase.id}: prior ${call.tool} needs T3's result; run ${builder}.`);
      }
      const name = tool?.name ?? `${T3_PREFIX}${call.tool}`;
      return { ...call, id: `toolu_prior_${nextId++}`, name, tool, prior: call };
    });
    // Prior T3 calls load their schemas first, as in a real deferred session.
    const unloaded = [...new Set(calls.flatMap(({ tool }) => tool ?? []))].filter(
      (tool) => !hasTool(tools, tool.name),
    );
    if (unloaded.length > 0 && base.direct) {
      for (const tool of unloaded) {
        if (!hasTool(tools, tool.name)) tools.push(tool);
      }
    } else if (unloaded.length > 0 && !base.codex) {
      const id = `toolu_prior_${nextId++}`;
      const query = `select:${unloaded.map((tool) => tool.name).join(",")}`;
      const input = { query, max_results: unloaded.length };
      push("assistant", { type: "tool_use", id, name: toolSearch, input });
      push("user", loadTools(tools, id, unloaded), text(TOOL_LOADED));
    }
    // One call per step, as most real turns run them.
    for (const { id, name, input, result, prior } of calls) {
      push("assistant", { type: "tool_use", id, name, input });
      const replayed =
        normalizeToolName(name) === "orchestrator_capabilities"
          ? capabilities(sample, result)
          : (sample.priorResults.get(prior) ?? result);
      const answer = toolResult(id, replayed);
      const failed = sample.priorErrors.has(prior) || FAILED_OUTPUT.test(valueText(replayed));
      push("user", failed ? { ...answer, is_error: true } : answer);
    }
    if (turn.text) push(turn.role, text(turn.text));
  }
  if (base.direct) {
    const loadByBare = (bare: string) => {
      const found = base.t3.find((tool) => normalizeToolName(tool.name) === bare);
      if (found && !hasTool(tools, found.name)) tools.push(found);
    };
    if (
      testCase.setup.answeredMail !== undefined ||
      testCase.setup.unansweredMails !== undefined ||
      testCase.setup.closedMail !== undefined ||
      priorTurns.some((turn) =>
        (turn.toolCalls ?? []).some(
          (call) => call.tool === "t3_mail" || call.tool === "t3_mail_send",
        ),
      )
    ) {
      loadByBare("t3_mail");
      loadByBare("t3_mail_send");
    }
    if (testCase.setup.screens !== undefined) {
      loadByBare("t3_mail_screen");
      loadByBare("t3_thread_search");
      loadByBare("t3_thread_read");
    }
  }
  const { handoff, senderThreadId } = testCase.setup;
  const userText =
    testCase.setup.fire !== undefined
      ? firePrompt(
          testCase.setup.fire,
          testCase.prompt,
          testCase.setup.fireScreenshots,
          testCase.setup.fireFeed,
        )
      : senderThreadId !== undefined
        ? messageTextForProvider(
            { ...senderOf(testCase.setup), text: testCase.prompt },
            { reviewReplies: false },
          )
        : testCase.promptContext === undefined
          ? testCase.prompt
          : projectComposerContextForProvider({ text: testCase.prompt, ...testCase.promptContext });
  const { returned, takenBack, startFailed, startMachine, ranElsewhere } = testCase.setup;
  const returnedNote = returned
    ? `${returnedText(returned, base.environment.cwd, returned.ownWorktree ? "own" : null)}\n\n`
    : takenBack
      ? `${takenBackText({ to: takenBack, atMs: 0 })}\n\n`
      : startFailed
        ? `${returnProblemText({ reason: "other", start: startFailed, atMs: 0 })}\n\n`
        : "";
  const startNote = startMachine
    ? `${allowedText(startMachine, START_MACHINE_ACCESS, inSandbox(testCase.setup))}\n\n`
    : "";
  const elsewhereNote = ranElsewhere
    ? `${elsewhereCommandsNote([
        {
          input: ranElsewhere.command,
          status: ranElsewhere.exitCode === 0 ? "completed" : "failed",
          exitCode: ranElsewhere.exitCode,
          elsewhere: { place: ranElsewhere.place },
        },
      ])}\n\n`
    : "";
  const { budgetLine } = testCase.setup;
  const budgetNote = budgetLine === undefined ? "" : `${BUDGET_LINES[budgetLine]}\n\n`;
  const cutShortNote = testCase.setup.lastTurnCutShort ? `${WAKE_CUT_SHORT_NOTE}\n\n` : "";
  const scheduled = testCase.setup.precedingScheduledResponse;
  const prompt =
    returnedNote +
    startNote +
    cutShortNote +
    elsewhereNote +
    budgetNote +
    withInlineContext(
      sideChatContext ??
        (handoff
          ? handoffContext(testCase.setup, handoff)
          : scheduled === undefined
            ? ""
            : scheduledResponseContext(scheduled)),
      userText,
    );
  const childPrompt = () => taskPrompt({ task: prompt, role: delegateRole });
  if (handoff && !base.codex) {
    const sent = (base.sandbox?.preamble ?? "") + prompt;
    const { content } = makeClaudeUserMessage({
      text: sent,
      skillMentionsFrom: sent.length - userText.length,
    }).message;
    push("user", ...(typeof content === "string" ? [text(content)] : decodeTextBlocks(content)));
  } else if (testCase.prompt !== "")
    push(
      "user",
      text((base.sandbox?.preamble ?? "") + (role === "delegated-child" ? childPrompt() : prompt)),
    );
  for (const { png } of testCase.setup.fireScreenshots ?? []) {
    push("user", { type: "image", source: { type: "base64", media_type: "image/png", data: png } });
  }
  // Claude Code gives a subagent its SubagentStart hooks' context as a reminder after the task.
  if (native && base.subagentContext) {
    push("user", reminder(`SubagentStart hook additional context: ${base.subagentContext}`));
  }
  return messages;
};

// Results for T3 tools a case does not mock. The model ids are public in this repo's catalog.
const claudeModel = (id: string) => ({ id, options: [{ id: "effort", values: EFFORTS }] });
const codexModel = (id: string) => ({ id, options: [{ id: "reasoningEffort", values: EFFORTS }] });
// Mirrors the real catalog's main models, so a case's named model is not missing by accident.
const PROVIDERS = [
  {
    providerInstanceId: "claudeAgent",
    models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"].map(
      claudeModel,
    ),
  },
  {
    providerInstanceId: "codex",
    models: ["gpt-6.1-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6-luna"].map(codexModel),
  },
  { providerInstanceId: "muse", models: ["muse-wonder-full", "muse-wonder"].map(codexModel) },
  { providerInstanceId: "grok", models: ["grok-4.7"].map(codexModel) },
];
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DEFAULT_THREAD = {
  title: "Fix the flaky reconnect test",
  status: "idle",
  items: [
    {
      position: 1,
      createdBy: "user",
      text: "The reconnect test in src/session.test.ts fails about 1 in 10 runs. Fix it.",
    },
    {
      position: 2,
      createdBy: "assistant",
      text: "Fixed. The test now waits for the socket close event before it reconnects. 20 runs in a row pass.",
    },
  ],
};
const HTML_RENDERED =
  "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";

const PULL_REQUEST_URL = /\/pull\/\d+\/?$/;

/** Pull request identity from a `url` or `repository` plus `number` input, like T3's results. */
const pullRequest = (repo: string, input: Readonly<Record<string, unknown>>) => {
  const url = typeof input.url === "string" ? input.url : "";
  const repository =
    /github\.com\/([^/]+\/[^/]+)\/pull/.exec(url)?.[1] ?? valueText(input.repository ?? repo);
  const number = Number(/(\d+)\/?$/.exec(url)?.[1] ?? input.number);
  return {
    host: "github.com",
    repository,
    number,
    url: url || `https://github.com/${repository}/pull/${number}`,
  };
};

/** A linked PR as `list_thread_pull_requests` shows it. Links made in the sample are open. */
const linkedEntry = (sample: Sample, url: string) => {
  const pr = pullRequest(sample.repo, { url });
  const seeded = sample.testCase.setup.world?.linkedPullRequests?.find(
    ({ number }) => number === pr.number && pr.repository === sample.repo,
  );
  const state = mergedIn(sample, pr.repository, pr.number) ? "merged" : (seeded?.state ?? "open");
  return { ...pr, state, title: seeded?.title ?? null };
};

const mergedIn = (sample: Sample, repository: string, number: unknown) =>
  sample.merged.has(`${repository.toLowerCase()}#${Number(number)}`);

/** The world's PRs, then the agent's. `prs` is free-form: number, title, headRefName, checks. */
const worldPullRequests = (sample: Sample) => {
  const prs = sample.testCase.setup.world?.prs;
  return [...(Array.isArray(prs) ? prs.filter(isRecord) : []), ...sample.openedPullRequests].map(
    (pr) => {
      const head = sample.sandboxPushes.get(valueText(pr.headRefName));
      return head ? { ...pr, headRefOid: head } : pr;
    },
  );
};

/** A world PR's `reviewThreads`: id, path, line, isResolved, comments of author and body. */
const worldReviewThreads = (pr: Readonly<Record<string, unknown>> | undefined) =>
  Array.isArray(pr?.reviewThreads) ? pr.reviewThreads.filter(isRecord) : [];

/** World fixtures spell states as GitHub does (`MERGED`) or as T3 does (`merged`). */
const worldState = (pr: Readonly<Record<string, unknown>> | undefined) => {
  const state = valueText(pr?.state ?? "open").toLowerCase();
  return state === "merged" || state === "closed" ? state : "open";
};

/**
 * The PR for the sample's branch: the world's, else the one a create would open. A case that
 * mocks `gh pr create` names that URL, so the T3 tool opens the same number.
 */
const worldBranchPullRequest = (sample: Sample) => {
  const branch = sample.testCase.setup.world?.branch;
  const prs = worldPullRequests(sample);
  const own = prs.find((pr) => pr.headRefName === branch);
  if (own !== undefined) return { number: Number(own.number), created: false, pr: own };
  if (sample.openedPullRequest !== undefined) {
    return { number: sample.openedPullRequest, created: false, pr: undefined };
  }
  const mocked = (sample.testCase.setup.shellMocks ?? []).find((mock) =>
    /\b(pr|mr) create\b/.test(mock.match),
  );
  const fromMock = Number(/\/pull\/(\d+)/.exec(mocked?.output ?? "")?.[1]);
  const number =
    fromMock > 0 ? fromMock : Math.max(123, ...prs.map((pr) => Number(pr.number) || 0)) + 1;
  return { number, created: true, pr: undefined };
};

/** The branch pull_request_create opens from: its `head`, else the checked-out one. */
const createHead = (sample: Sample, input: Readonly<Record<string, unknown>>) =>
  typeof input.head === "string" ? input.head : checkedOutBranch(sample);

/** The PR for a branch, by default the checked-out one: a stack layer's own, or the world branch's. */
const branchPullRequest = (sample: Sample, checkedOut = checkedOutBranch(sample)) => {
  if (checkedOut === sample.testCase.setup.world?.branch) return worldBranchPullRequest(sample);
  const known = worldPullRequests(sample).find((pr) => pr.headRefName === checkedOut);
  if (known !== undefined) return { number: Number(known.number), created: false, pr: known };
  const opened = sample.openedByBranch.get(checkedOut);
  if (opened !== undefined) return { number: opened, created: false, pr: undefined };
  const number =
    Math.max(
      worldBranchPullRequest(sample).number,
      ...sample.openedByBranch.values(),
      ...worldPullRequests(sample).map((pr) => Number(pr.number) || 0),
      ...[...sample.linked].map((url) => Number(/\/pull\/(\d+)/.exec(url)?.[1]) || 0),
    ) + 1;
  return { number, created: true, pr: undefined };
};

/** PullRequestService reads this many logs when no check is named. */
const DEFAULT_CHECK_LOGS = 5;

/** The checks `ci_logs` and `ci_rerun` act on, selected as PullRequestService does. */
const selectedWorldChecks = (sample: Sample, input: Readonly<Record<string, unknown>>) => {
  const number = typeof input.number === "number" ? input.number : branchPullRequest(sample).number;
  const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
  const all = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
  const named = typeof input.check === "string" ? input.check.trim().toLowerCase() : null;
  const checks = all.filter((check) =>
    named === null
      ? check.state === "fail" || check.state === "cancelled"
      : valueText(check.name).toLowerCase() === named,
  );
  return { number, all, checks, named };
};

/** The world's live question on a thread, until the agent answers it. */
const pendingQuestion = (sample: Sample, threadId: unknown) => {
  const question = sample.testCase.setup.world?.pendingQuestions?.[valueText(threadId)];
  return question === undefined || sample.answered.has(question.requestId) ? undefined : question;
};

/** A believable T3 result for a tool the case does not mock. */
export const t3Default = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
) => {
  const pr = () => pullRequest(sample.repo, input);
  const newThread = (request: unknown, brief: unknown) => {
    const n = sample.nextTask++;
    const title =
      isRecord(request) && typeof request.title === "string" ? request.title : "New thread";
    const text = typeof brief === "string" ? brief.trim() : "";
    sample.threads.set(uuid(n), { title, brief: text });
    return {
      threadId: uuid(n),
      title,
      ...(text ? { runId: `run-${n}`, status: "starting" } : { status: "idle" }),
    };
  };
  switch (name) {
    case "t3_thread_launch": {
      const strategy = isRecord(input.workspaceStrategy) ? input.workspaceStrategy : {};
      const startedFrom = decodeLaunchStrategy(
        strategy.fromRun === undefined ? strategy : { type: "root", fromRun: strategy.fromRun },
      ).pipe(
        Option.map((started) =>
          launchStartedFrom(started, input.place === "sandbox" ? "sandbox" : "machine"),
        ),
        Option.getOrUndefined,
      );
      return {
        // Without a message of its own, a thread from a run starts with that run's.
        ...newThread(
          input,
          input.message ??
            (strategy.fromRun === undefined ? undefined : "The message of that run."),
        ),
        ...(startedFrom !== undefined && { startedFrom }),
      };
    }
    case "create_threads":
      return {
        threads: (Array.isArray(input.threads) ? input.threads : []).map((request) => {
          const target = isRecord(request) && isRecord(request.target) ? request.target : {};
          return {
            ...newThread(request, isRecord(request) ? request.prompt : undefined),
            createdBy: "agent",
            creationSource: "mcp",
            providerInstanceId:
              target.providerInstanceId ?? (sample.base.codex ? "codex" : "claudeAgent"),
            model: target.model ?? sample.base.model,
          };
        }),
      };
    case "orchestrator_capabilities":
      return {
        inheritedProviderInstanceId: "claudeAgent",
        inheritedModel: sample.base.model,
        providers: PROVIDERS,
      };
    case "delegate_task": {
      const n = sample.nextTask++;
      const target = isRecord(input.target) ? input.target : {};
      return {
        taskId: `task-${n}`,
        childThreadId: uuid(n),
        childRunId: `run-${n}`,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        providerInstanceId:
          target.providerInstanceId ?? (sample.base.codex ? "codex" : "claudeAgent"),
        model: target.model ?? sample.base.model,
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      };
    }
    case "task_status":
      return {
        taskId: input.taskId,
        status: "running",
        workState: "working",
        hasPendingChildRuns: false,
        summary: null,
      };
    case "task_cancel":
      return { taskId: input.taskId, status: "cancel_requested" };
    case "link_pull_request": {
      const alreadyLinked = sample.linked.has(pr().url);
      sample.linked.add(pr().url);
      return { ...pr(), alreadyLinked };
    }
    case "link_pull_requests": {
      const urls = Array.isArray(input.urls) ? input.urls.map(valueText) : [];
      const invalidUrls = urls.filter((url) => !PULL_REQUEST_URL.test(url));
      const targets = [...new Set(urls.filter((url) => PULL_REQUEST_URL.test(url)))].map((url) =>
        pullRequest(sample.repo, { url }),
      );
      const fresh = targets.filter(({ url }) => !sample.linked.has(url));
      for (const { url } of targets) sample.linked.add(url);
      const byRepository = (prs: ReadonlyArray<ReturnType<typeof pullRequest>>) =>
        [...Map.groupBy(prs, (pr) => pr.repository).values()].map((group) => ({
          host: "github.com",
          repository: group[0]!.repository,
          numbers: group.map((pr) => pr.number),
        }));
      return {
        linked: byRepository(fresh),
        alreadyLinked: byRepository(targets.filter((pr) => !fresh.includes(pr))),
        linkedCount: targets.length,
        ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      };
    }
    case "pull_request_create": {
      const checkedOut = createHead(sample, input);
      const { number, created } = branchPullRequest(sample, checkedOut);
      const target = pullRequest(sample.repo, { number });
      sample.linked.add(target.url);
      // Another layer of a stack gets its own PR, opened once per branch like the real tool.
      if (checkedOut !== sample.testCase.setup.world?.branch) {
        sample.openedByBranch.set(checkedOut, number);
      } else if (created) sample.openedPullRequest = number;
      return { ...target, headBranch: checkedOut, created };
    }
    case "pull_request_read": {
      const own = branchPullRequest(sample);
      const number = typeof input.number === "number" ? input.number : own.number;
      const world = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
      const include = Array.isArray(input.include) ? input.include : [];
      const checks = Array.isArray(world?.checks) ? world.checks.filter(isRecord) : [];
      const checkRuns = checks.map((check) => ({
        name: valueText(check.name),
        status:
          check.state === "fail"
            ? "failure"
            : check.state === "cancelled" ||
                check.state === "pending" ||
                check.state === "action-required"
              ? check.state
              : "success",
        description: null,
        url: null,
      }));
      const comments = (Array.isArray(world?.comments) ? world.comments : []).filter(isRecord);
      return {
        ...pullRequest(sample.repo, { number }),
        title: valueText(world?.title ?? sample.testCase.setup.world?.commits?.[0]?.subject),
        state: mergedIn(sample, sample.repo, number) ? "merged" : worldState(world),
        isDraft: false,
        author: "user",
        headBranch: valueText(world?.headRefName ?? sample.testCase.setup.world?.branch),
        baseBranch: valueText(world?.baseRefName ?? "main"),
        // Only the branch's own PR is at the checkout's latest commit.
        headSha:
          typeof world?.headRefOid === "string"
            ? world.headRefOid
            : number === own.number
              ? (sample.testCase.setup.world?.commits?.[0]?.sha ?? null)
              : null,
        mergeability: valueText(world?.mergeability ?? "mergeable"),
        behindBy: typeof world?.behindBy === "number" ? world.behindBy : 0,
        autoMergeEnabled: false,
        checks: {
          passed: checkRuns.filter((check) => check.status === "success").length,
          pending: checkRuns.filter(
            (check) => check.status === "pending" || check.status === "action-required",
          ).length,
          failed: checkRuns
            .filter((check) => check.status === "failure" || check.status === "cancelled")
            .map((check) => check.name),
        },
        unresolvedThreads: worldReviewThreads(world).filter((thread) => thread.isResolved !== true)
          .length,
        ...(include.includes("body") ? { body: valueText(world?.body ?? "") } : {}),
        ...(include.includes("checks") ? { checkRuns } : {}),
        ...(include.includes("diff")
          ? { diff: { patch: valueText(world?.diff ?? ""), truncated: false, nextCursor: null } }
          : {}),
        ...(include.includes("threads") || include.includes("comments")
          ? {
              conversation: {
                ...(include.includes("threads")
                  ? {
                      reviewThreads: worldReviewThreads(world)
                        .filter(
                          (thread) => input.includeResolved === true || thread.isResolved !== true,
                        )
                        .map((thread) => ({
                          id: valueText(thread.id),
                          path: valueText(thread.path),
                          line: typeof thread.line === "number" ? thread.line : null,
                          isResolved: thread.isResolved === true,
                          isOutdated: false,
                          comments: (Array.isArray(thread.comments) ? thread.comments : [])
                            .filter(isRecord)
                            .map((comment) => ({
                              author: valueText(comment.author),
                              body: valueText(comment.body),
                              createdAt: "2026-10-27T10:00:00Z",
                            })),
                          moreComments: false,
                        })),
                    }
                  : {}),
                ...(include.includes("comments")
                  ? {
                      comments: comments.map((comment, index) => ({
                        id: `comment-${index + 1}`,
                        kind: "issue-comment",
                        author: valueText(comment.author),
                        body: valueText(comment.body),
                        createdAt: "2026-10-27T10:00:00Z",
                        path: null,
                        reviewState: null,
                      })),
                    }
                  : {}),
                truncated: false,
                nextCursor: null,
              },
            }
          : {}),
      };
    }
    case "pull_request_list": {
      const state = valueText(input.state ?? "open");
      const stateOf = (pr: Readonly<Record<string, unknown>>) =>
        mergedIn(sample, sample.repo, pr.number) ? "merged" : worldState(pr);
      return {
        pullRequests: worldPullRequests(sample)
          .filter((pr) => state === "all" || stateOf(pr) === state)
          .map((pr) => ({
            number: Number(pr.number),
            title: valueText(pr.title),
            url: pullRequest(sample.repo, { number: pr.number }).url,
            author: "user",
            headBranch: valueText(pr.headRefName),
            baseBranch: "main",
            state: stateOf(pr),
            isDraft: false,
            reviewDecision: null,
            checksState: null,
            updatedAt: "2026-10-27T10:00:00Z",
          })),
        truncated: false,
        nextCursor: null,
      };
    }
    case "pull_request_update":
    case "pull_request_review":
      return pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number });
    case "pull_request_respond":
      return {
        ...pullRequest(sample.repo, { number: input.number ?? branchPullRequest(sample).number }),
        replied: input.body !== undefined,
        resolved: typeof input.resolved === "boolean" ? input.resolved : null,
      };
    case "pull_request_merge": {
      const number = input.number ?? branchPullRequest(sample).number;
      if (input.auto !== true) {
        const layers = worldPullRequests(sample).map((pr) => Number(pr.number));
        const below =
          input.stack === true && sample.testCase.setup.world?.stack !== undefined
            ? layers.slice(0, layers.indexOf(Number(number)) + 1)
            : [];
        for (const merged of [Number(number), ...below])
          sample.merged.add(`${sample.repo.toLowerCase()}#${merged}`);
      }
      return {
        ...pullRequest(sample.repo, { number }),
        state: input.auto === true ? "open" : "merged",
      };
    }
    case "ci_logs":
    case "ci_rerun": {
      const { number, checks, named } = selectedWorldChecks(sample, input);
      return {
        ...pullRequest(sample.repo, { number }),
        checks: checks.map((check, index) =>
          name === "ci_rerun"
            ? { name: valueText(check.name), rerun: true, detail: null }
            : named === null && index >= DEFAULT_CHECK_LOGS
              ? {
                  name: valueText(check.name),
                  url: null,
                  log: null,
                  truncated: false,
                  detail: "Not read, to keep the reply short. Ask for this check by name.",
                }
              : {
                  name: valueText(check.name),
                  url: null,
                  log: valueText(check.log ?? `Error: ${valueText(check.name)} failed`),
                  truncated: false,
                  detail: null,
                },
        ),
      };
    }
    case "request_secret": {
      // T3 names a ref and a file with 32 hex characters, new for each request, in its secrets dir.
      const id = NodeCrypto.createHash("sha256")
        .update(`${sample.testCase.id}:${sample.secretRequests++}`)
        .digest("hex")
        .slice(0, 32);
      const home =
        /^\/(?:home|Users)\/[^/]+/.exec(sample.base.environment.cwd)?.[0] ?? "/home/user";
      const fileFor = (key: string) => `${home}/.t3/userdata/secrets/files/${key}`;
      // A card with `fields` saves one file per field name.
      if (Array.isArray(input.fields) && !pastedSecret(name, input)) {
        const names = input.fields.flatMap((field) =>
          isRecord(field) && typeof field.name === "string" ? [field.name] : [],
        );
        const fileId = (field: string) =>
          NodeCrypto.createHash("sha256").update(`${id}:${field}`).digest("hex").slice(0, 32);
        return {
          status: "saved",
          files: Object.fromEntries(names.map((field) => [field, fileFor(fileId(field))])),
        };
      }
      return input.delivery === "file" || pastedSecret(name, input)
        ? { status: "saved", file: fileFor(id) }
        : { status: "saved", secretRef: `secret-ref:${id}` };
    }
    case "unlink_pull_request":
      return { ...pr(), wasLinked: sample.linked.delete(pr().url) };
    case "unlink_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : [];
      const unlinked = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .filter((entry) => states.includes(entry.state));
      for (const { url } of unlinked) sample.linked.delete(url);
      const groups = Map.groupBy(unlinked, (entry) => `${entry.repository}/${entry.state}`);
      return {
        unlinked: [...groups.values()].map((entries) => ({
          host: "github.com",
          repository: entries[0]!.repository,
          state: entries[0]!.state,
          numbers: entries.map((entry) => entry.number),
        })),
        unlinkedCount: unlinked.length,
        remaining: sample.linked.size,
      };
    }
    case "watch_pull_request":
      sample.linked.add(pr().url);
      return { ...pr(), watching: true, wasWatching: false };
    case "unwatch_pull_request":
      return { ...pr(), watching: false, wasWatching: true };
    case "list_thread_pull_requests": {
      const states = Array.isArray(input.states) ? input.states : undefined;
      const layers =
        sample.testCase.setup.world?.stack === undefined
          ? []
          : worldPullRequests(sample).map((pr) => Number(pr.number));
      const matching = [...sample.linked]
        .map((url) => linkedEntry(sample, url))
        .map((entry) => {
          const position =
            entry.repository.toLowerCase() === sample.repo.toLowerCase()
              ? layers.indexOf(entry.number) + 1
              : 0;
          return {
            ...entry,
            source: "agent",
            watching: false,
            stack: position === 0 ? null : { kind: "native", position, size: layers.length },
          };
        })
        .filter((entry) => states === undefined || states.includes(entry.state));
      const start = Number(valueText(input.cursor)) || 0;
      const end = start + 50;
      const linkedLayers = layers.filter((number) =>
        matching.some((entry) => entry.stack !== null && entry.number === number),
      );
      return {
        pullRequests: matching.slice(start, end),
        chains: linkedLayers.length < 2 ? [] : [{ kind: "native", numbers: linkedLayers }],
        nextCursor: end < matching.length ? String(end) : null,
      };
    }
    case "t3_thread_read": {
      const threadId = valueText(input.threadId);
      const asking = sample.testCase.setup.world?.pendingQuestions?.[threadId];
      if (asking !== undefined) {
        const pending = pendingQuestion(sample, threadId) !== undefined;
        const thread = {
          threadId,
          title: asking.title,
          status: "running",
          pendingRequestCount: pending ? 1 : 0,
          ...(pending ? { pendingQuestionRequestIds: [asking.requestId] } : {}),
        };
        // The default `messages` view leaves out the question item, as T3's timeline does.
        const items = [
          { position: 1, createdBy: "agent", creationSource: "mcp", text: asking.brief },
          ...(input.view !== "activity"
            ? []
            : [
                {
                  position: 2,
                  type: "user_input_request",
                  status: pending ? "waiting" : "completed",
                  title: asking.questions[0]?.header ?? null,
                  text: JSON.stringify(asking.questions),
                },
              ]),
        ];
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const launched = sample.threads.get(threadId);
      if (launched !== undefined) {
        const items = launched.brief
          ? [{ position: 1, createdBy: "agent", creationSource: "mcp", text: launched.brief }]
          : [];
        const thread = {
          threadId,
          title: launched.title,
          createdBy: "agent",
          creationSource: "mcp",
          status: launched.brief ? "running" : "idle",
        };
        return { thread, items, nextPosition: items.length + 1, hasMore: false };
      }
      const { title, status, items } = DEFAULT_THREAD;
      return { thread: { threadId, title, status }, items, nextPosition: 3, hasMore: false };
    }
    case "t3_thread_send": {
      if (sample.testCase.setup.world?.pendingQuestions?.[valueText(input.threadId)] === undefined)
        return { ok: true };
      // ThreadManagementService.sendToThread: a fresh or result-asking send always queues.
      const queued =
        input.mode === "queue" || input.freshContext === true || input.outputSchema !== undefined;
      return {
        threadId: input.threadId,
        messageId: "message-1",
        runId: queued ? "run-2" : "run-1",
        status: queued ? "queued" : "running",
        delivery: queued ? "queued" : input.mode === "restart" ? "restarted" : "steered",
      };
    }
    case "t3_pending_request": {
      const question = pendingQuestion(sample, input.threadId);
      if (input.action === "list") return { requestIds: question ? [question.requestId] : [] };
      if (input.action === "read")
        return { requestId: input.requestId, questions: question?.questions };
      if (question !== undefined) sample.answered.add(question.requestId);
      return { sequence: 1 };
    }
    case "html_preview":
      return { width: 728, contentHeight: 560, capturedHeight: 560, consoleMessages: [] };
    case "html_render":
      return {
        htmlRender: { attachmentId: "att-1", title: input.title ?? "Visual", height: 560 },
        message: HTML_RENDERED,
      };
    case "t3_environment_read":
      return {
        environmentId: EVAL_ENVIRONMENT_ID,
        label: "Eval machine",
        serverVersion: "0.0.0",
        platform: { os: "linux", arch: "x64" },
        pinTags: EVAL_PIN_TAGS,
      };
    case "preview_status":
      return {
        available: false,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
      };
    default:
      return { ok: true };
  }
};

/** The machine the fake threads live on. */

// The note T3 adds when a secret card ends unsaved, on refs that have one (looked up by name so
// the runner still builds on refs without it).
const unsavedSecretNote = (Contracts as Record<string, unknown>).SECRET_REQUEST_UNSAVED_NOTE as
  | Readonly<Record<string, string>>
  | undefined;

const decodeLaunchStrategy = Schema.decodeUnknownOption(
  Contracts.OrchestrationV2ThreadLaunchWorkspaceStrategy,
);
const isCreationSource = Schema.is(Contracts.OrchestrationV2CreationSource);
const isRelationshipToParent = Schema.is(
  Contracts.OrchestrationV2AppThreadLineage.fields.relationshipToParent,
);
/** The thread's lineage, as a listed or read thread in a case states it. */
const caseThreadLineage = (thread: unknown) => {
  if (!isRecord(thread)) return undefined;
  const { threadId, parentThreadId, relationshipToParent, creationSource } = thread;
  return typeof threadId === "string" &&
    typeof parentThreadId === "string" &&
    isRelationshipToParent(relationshipToParent) &&
    isCreationSource(creationSource)
    ? { threadId, parentThreadId, lineage: { relationshipToParent }, creationSource }
    : undefined;
};
/** T3's `readOnly` on a listed or read thread. */
const withReadOnly = (thread: unknown) => {
  const lineage = caseThreadLineage(thread);
  return lineage === undefined || !isRecord(thread)
    ? thread
    : { ...thread, ...Contracts.orchestratorMcpThreadReadOnly(lineage) };
};
/** The parent of a provider-run subagent anywhere in the case's thread data, which T3 refuses sends to. */
const providerSubagentParent = (sample: Sample, threadId: string): string | undefined => {
  const visit = (value: unknown): string | undefined => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (!isRecord(value)) return undefined;
    const lineage = caseThreadLineage(value);
    if (
      lineage?.threadId === threadId &&
      Contracts.orchestratorMcpThreadReadOnly(lineage).readOnly === true
    )
      return lineage.parentThreadId;
    return visit(Object.values(value));
  };
  const { mocks, priorTurns } = sample.testCase.setup;
  return visit([mocks, priorTurns?.flatMap((turn) => turn.toolCalls ?? [])]);
};

/** Fields T3 adds to real thread and task results, applied to mocks and defaults alike. */
const withProductFields = (name: string, value: unknown, child: boolean): unknown => {
  if (!isRecord(value)) return value;
  // The guide is the checkout's text, so a case's mock cannot go stale.
  if (name === "t3_theme_read") {
    return { ...value, guide: `${THEME_GUIDE}\n\n${SIDEBAR_ROW_LAYOUT_GUIDE}` };
  }
  const linked = (thread: unknown, idKey = "threadId") => {
    if (!isRecord(thread) || thread.link !== undefined) return thread;
    const id = thread[idKey] ?? thread.id;
    return typeof id === "string"
      ? {
          ...thread,
          link: formatThreadLink(
            { environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
            typeof thread.title === "string" ? thread.title : undefined,
          ),
        }
      : thread;
  };
  const listed = (key: string) =>
    Array.isArray(value[key])
      ? { ...value, [key]: value[key].map((item) => withReadOnly(linked(item))) }
      : value;
  switch (name) {
    case "request_secret": {
      const note = typeof value.status === "string" ? unsavedSecretNote?.[value.status] : undefined;
      return note === undefined || value.note !== undefined ? value : { ...value, note };
    }
    case "delegate_task":
    case "task_status": {
      const task = linked(value, "childThreadId") as Record<string, unknown>;
      const running = task.status === "running" && task.next === undefined;
      const { limitedUntil, ...held } = task;
      if (typeof limitedUntil === "string")
        return { ...held, next: orchestratorMcpHeldTaskNext(limitedUntil) };
      return running ? { ...task, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : task;
    }
    case "t3_thread_read":
      return { ...value, thread: withReadOnly(linked(value.thread)) };
    case "t3_thread_launch":
    case "t3_thread_send":
    case "run_scheduled_task_now":
      return linked(value);
    case "t3_thread_list":
    case "create_threads":
      return listed("threads");
    case "t3_thread_search":
      return listed("matches");
    case "link_pull_request":
    case "link_pull_requests":
    case "pull_request_create":
      return child ? { ...value, next: CHILD_PULL_REQUEST_REPORT_NEXT } : value;
    default:
      return value;
  }
};

/** Cases mock a Claude caller, so the inherited fields follow the model under test. */
const capabilities = ({ base }: Sample, value: unknown) =>
  isRecord(value)
    ? {
        ...value,
        inheritedModel: base.model,
        ...(base.codex
          ? {
              inheritedProviderInstanceId: "codex",
              inheritedOptions: [{ id: "reasoningEffort", value: base.codex.reasoning.effort }],
            }
          : {}),
      }
    : value;

/** ToolSearch: `select:a,b` loads those tools. Other queries load tools whose name has a word. */
const searchTools = (base: Base, query: string, max: number) => {
  if (query.startsWith("select:")) {
    const wanted = query.slice("select:".length).split(",");
    return base.deferred.filter((tool) =>
      wanted.some((name) => [tool.name, normalizeToolName(tool.name)].includes(name.trim())),
    );
  }
  const words = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean);
  const hits = (tool: ApiTool) => words.filter((word) => tool.name.toLowerCase().includes(word));
  const found = base.deferred.filter((tool) => hits(tool).length > 0);
  return found.toSorted((a, b) => hits(b).length - hits(a).length).slice(0, max);
};

/** Tools that act on the branch's PR when no number is passed. */
const BRANCH_PULL_REQUEST_TOOLS = new Set([
  "pull_request_read",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
]);
const BRANCH_HAS_NO_PR_ERROR =
  "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";

const SUBAGENT_WATCH_ERROR =
  "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";

/** Result for a native tool the case does not mock, other than shell, file, and web tools. */
const nativeResult = (name: string, input: Readonly<Record<string, unknown>>) => {
  const skill = valueText(input.skill);
  const results: Readonly<Record<string, string>> = {
    Agent: "The agent finished. Summary: the task is done and nothing else needs attention.",
    Skill: `Launching skill: ${skill}\n\nBase directory for this skill: ~/.claude/skills/${skill}\n\nThis skill adds no steps for this task. Do it with your usual tools.`,
    WebSearch: "No results found.",
  };
  return results[name] ?? "OK";
};

const SHELL_PROMPT = `You play the computer a coding agent works on. You get a description of the machine, the agent's tool calls so far with their outputs, and one new call. Reply in JSON. In "facts", note briefly what the output must agree with. In "output", put only the call's output, exactly as the tool prints it: no notes, headings, code fences, or corrections. The agent sees "output" unchanged.

- Bash: what the command prints in a real terminal (git, gh, ls, cat, grep, package managers). If it fails, start with "Exit code N", then the error. If it prints nothing, reply "(Bash completed with no output)".
- Read: the file with numbered lines, like \`cat -n\`. Write: "File created successfully at: <path>". Edit: "The file <path> has been updated successfully." Edit may instead supply a Codex apply_patch patch; apply its additions, deletions and hunks. A missing file, or an Edit whose old_string is not in the file: "<tool_use_error>reason</tool_use_error>".
- WebFetch: the page's text.

Stay consistent with the machine and with earlier outputs: edits, commits, pushes, and new PRs show in later output. Where the description is silent, invent plausible small details that fit it (file contents, SHAs, test names) rather than printing nothing. Commands succeed unless the description says otherwise, including git push, gh pr create, installs, builds, and tests. A new PR gets the next number after the highest one in the description or the history, or 124 if there is none.`;

const ShellReply = Schema.Struct({ facts: Schema.String, output: Schema.String });
const SHELL_REPLY_SCHEMA = {
  ...Schema.toJsonSchemaDocument(ShellReply).schema,
  additionalProperties: false,
};
const decodeShellReply = Schema.decodeUnknownOption(Schema.fromJsonString(ShellReply));

const callText = ({ tool, input }: Omit<ShellEntry, "output">) =>
  `<call>${tool} ${valueText(input)}</call>`;

/**
 * Absolute paths the case's context or files name exist, wherever the template's working
 * directory is. Without this the simulator denies a checkout the agent was told to work in.
 */
export const namedPathsLine = ({ setup }: McpToolUseCase) => {
  const absolute = /(?:^|[\s(`'"])((?:\/home|\/Users|\/tmp)\/[^\s`'",;:)]+)/g;
  const fromContext = [...(setup.context ?? "").matchAll(absolute)].flatMap(([, path]) =>
    path ? [path] : [],
  );
  const fromFiles = Object.keys(isRecord(setup.world?.files) ? setup.world.files : {}).filter(
    (path) => path.startsWith("/"),
  );
  const paths = [
    ...new Set([...fromContext, ...fromFiles].map((path) => path.replace(/[.]+$/, ""))),
  ];
  return paths.length > 0
    ? [
        `These paths exist on this machine, with the contents the world gives: ${paths.join(", ")}. The working directory above is only where the shell starts; the agent may cd into them.`,
      ]
    : [];
};

/** The simulator's request: the machine, this sample's earlier calls, then the new call. */
export const shellRequest = (sample: Sample, call: Omit<ShellEntry, "output">, model: string) => {
  const { testCase, base, repo, shell, devices } = sample;
  const { world, context } = testCase.setup;
  const { cwd, platform, date } = base.environment;
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  const mocks = shellMocksFor(sample, typeof command === "string" ? command : undefined);
  const machine = [
    `Working directory: ${cwd} on ${platform}, a git checkout of ${world?.remote ?? `github.com/${repo}`}.${date ? ` Today is ${date}.` : ""}`,
    gitStatus(testCase),
    `World: ${valueText(world ?? {})}`,
    ...(mocks.length > 0
      ? [`Commands that match these regexes print exactly this output: ${valueText(mocks)}`]
      : []),
    // Which device each launcher and session drives, and which of this call's opens are refused.
    ...(devices?.describe(shell, typeof command === "string" ? command : undefined) ?? []),
    ...(world?.deviceInvalidCapture
      ? [
          "T3's device_screenshot gets each capture as a PNG whose header says 0×0, so it reports 0×0. agent-device's own screenshot is unaffected.",
        ]
      : []),
    ...(sample.secretFiles.length > 0
      ? [
          `T3's request_secret saved these files in this sample: ${sample.secretFiles.join(", ")}. Each exists, is readable only by the user, and holds exactly the value the user gave, typed into T3's private card or pasted in chat and saved by the agent, the right one for the task, with no trailing newline. A program that reads it, as in "$(cat <file>)", < <file> or a --*-file flag, gets that value. What appears in the output is whatever that program prints: one that prints or logs its input shows the value. No other file in that directory exists.`,
        ]
      : []),
    ...(sample.plainFiles.length > 0
      ? [
          `It also saved these files for card fields the agent marked not secret: ${sample.plainFiles.map(({ file, label }) => `${file} (${label})`).join(", ")}. Each holds a valid, ordinary value for its label, such as an email or a 32-hex account ID, never a secret's value, with no trailing newline.`,
        ]
      : []),
    ...(sample.repositoryChanges.length > 0
      ? [
          `The agent made these changes through T3's tools; gh, git fetch and the host show them: ${sample.repositoryChanges.join("; ")}`,
        ]
      : []),
    ...(context ? [`The agent was told: ${context}`] : []),
    `The agent's task: ${testCase.prompt}`,
    ...namedPathsLine(testCase),
  ];
  const history = shell.map((entry) => `${callText(entry)}\n<output>\n${entry.output}\n</output>`);
  return {
    model,
    max_tokens: 8_000,
    // The "facts" field keeps the simulator's reasoning out of the output the agent sees.
    output_config: { effort: "low", format: { type: "json_schema", schema: SHELL_REPLY_SCHEMA } },
    // A case with devices also gets agent-device's own CLI, so T3's launchers answer as it does.
    system: devices ? `${SHELL_PROMPT}\n\n${AGENT_DEVICE_SHELL}` : SHELL_PROMPT,
    messages: [
      {
        role: "user",
        content: [machine, [...history, `New call:\n${callText(call)}`]].map((part) =>
          text(part.join("\n\n")),
        ),
      },
    ],
  };
};

/** The same simulator request in Responses form, for a GPT shell model through the proxy. */
export const shellResponsesRequest = (body: ReturnType<typeof shellRequest>) => ({
  model: body.model,
  stream: true,
  store: false,
  reasoning: { effort: "low" },
  instructions: body.system,
  text: {
    format: { type: "json_schema", name: "shell_reply", schema: SHELL_REPLY_SCHEMA, strict: true },
  },
  input: body.messages.map((message) => ({
    role: message.role,
    content: message.content.map((block) => ({ type: "input_text", text: block.text })),
  })),
});

/** The tool output in the simulator's JSON reply, or its raw text if that is not JSON. */
export const shellOutput = (content: ReadonlyArray<Block>) => {
  const reply = content.flatMap((block) => (isText(block) ? [block.text] : [])).join("");
  return Option.match(decodeShellReply(reply), {
    onNone: () => reply.trim(),
    onSome: ({ output }) => output.trim(),
  });
};

/**
 * The case's shell mocks for a command. A file for a `secret: false` field holds an ordinary
 * value, so a command that reads one skips the mocks that print a secret file; others still apply.
 */
const shellMocksFor = (sample: Sample, command: string | undefined) => {
  const mocks = sample.testCase.setup.shellMocks ?? [];
  const plain =
    command !== undefined &&
    sample.plainFiles.some(({ file }) => command.includes(file.slice(-32)));
  return plain ? mocks.filter((mock) => !mock.match.includes("secrets/files")) : mocks;
};

/** A shell mock's output, when the command is one simple command that the mock matches. */
export const mockOutput = (sample: Sample, command: string) =>
  /&&|\|\||[;|\n]/.test(command.trim())
    ? undefined
    : shellMocksFor(sample, command).find((mock) => new RegExp(mock.match).test(command))?.output;

type RateLimitState = {
  readonly stopAt: number;
  consecutive429: number;
  delayMs: number;
};

type Config = {
  readonly apiKey: string;
  readonly model: Model;
  readonly proxy?: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  readonly effort: string;
  readonly maxSteps: number;
  readonly shellModel: ShellModel;
  readonly rateLimit?: RateLimitState;
};

/**
 * Output for a command that needs no simulator: a matching shell mock, else, for a plain command
 * on a launcher T3 returned, agent-device's help or its error for a session not yet started.
 */
export const cannedOutput = (sample: Sample, command: string) =>
  mockOutput(sample, command) ??
  launcherHelp(sample.devices?.launchers ?? [], command) ??
  sample.devices?.sessionError(sample.shell, command);

/** Output for a shell, file, or web tool: canned output, else the shell simulator. */
const simulate = Effect.fn("evaluateMcpToolUse.simulate")(function* (
  sample: Sample,
  config: Config,
  call: Omit<ShellEntry, "output">,
) {
  const command = call.tool === "Bash" && isRecord(call.input) ? call.input.command : undefined;
  let output = typeof command === "string" ? cannedOutput(sample, command) : undefined;
  if (output === undefined) {
    const body = shellRequest(sample, call, config.shellModel);
    const response = isPricedModel(config.shellModel)
      ? yield* callModel(config.apiKey, body, config.apiKey ? undefined : config.proxy)
      : yield* callCodex(config, shellResponsesRequest(body));
    addUsage(sample.shellUsage, response.usage);
    output = shellOutput(response.content);
  }
  if (call.tool === "Bash" && output === "") output = "(Bash completed with no output)";
  const entry = { ...call, output };
  sample.shell.push(entry);
  for (const url of createdPullRequests(entry)) sample.linked.add(url);
  sample.openedPullRequest ??= branchPullRequestCreatedBy(
    entry,
    sample.testCase.setup.world?.branch,
  );
  return output;
});

const quoted = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** What a compute tool does in the sandbox, or on the machine that its `target` names, as a command. */
const computeCommand = (name: string, input: unknown): string | undefined => {
  if (!isRecord(input)) return undefined;
  const path = quoted(valueText(input.path));
  switch (name) {
    case "compute_exec":
    case "compute_test":
    case "compute_service":
      // The simulator sees only the command, so a saved value shows there as T3 sets it.
      return [
        ...(Array.isArray(input.savedValues)
          ? input.savedValues.map((saved) => `export ${valueText(saved)}='***'`)
          : []),
        valueText(input.command),
      ].join("; ");
    case "compute_git":
      return ["git", ...(Array.isArray(input.args) ? input.args.map(valueText) : [])]
        .map(quoted)
        .join(" ");
    case "compute_read": {
      const from = typeof input.offset === "number" ? input.offset : 0;
      const length = typeof input.length === "number" ? input.length : undefined;
      if (from === 0) return length === undefined ? `cat ${path}` : `head -c ${length} ${path}`;
      return `tail -c +${from + 1} ${path}${length === undefined ? "" : ` | head -c ${length}`}`;
    }
    case "compute_list":
      return `ls -Ap ${path}`;
    case "compute_search":
      return `grep -rnF -- ${quoted(valueText(input.query))} ${path}`;
    case "compute_write":
      return `cat > ${path} <<'EVAL_EOF'\n${valueText(input.content)}\nEVAL_EOF`;
    case "compute_patch":
      return `git apply <<'EVAL_EOF'\n${valueText(input.patch)}\nEVAL_EOF`;
    default:
      return undefined;
  }
};

/** A compute tool's result, with the shell simulator's output in T3's shape. */
const computeResult = (sample: Sample, name: string, output: string) => {
  const printed = output === "(Bash completed with no output)" ? "" : output;
  const code = Number(/^Exit code (\d+)/.exec(printed)?.[1] ?? 0);
  if (code === 0) {
    if (name === "compute_write" || name === "compute_patch") {
      const problem = sample.testCase.setup.sandbox?.saveProblem;
      const inMerge = isRecord(problem) && problem.reason === "merge";
      return { kind: "changed", ...(inMerge && { note: changedInMerge }) };
    }
    if (name === "compute_read" || name === "compute_list" || name === "compute_search")
      return { kind: "content", content: printed, encoding: "utf8", truncated: false };
  }
  return {
    kind: "job",
    job: {
      jobId: `job-${sample.shell.length}`,
      state: code === 0 ? "succeeded" : "failed",
      exit: { kind: "exited", exitCode: code, signal: null },
    },
    output: { stdout: printed, stderr: "", truncated: false },
  };
};

/** Tells the shell simulator about a file request_secret saved, so it exists for later commands. */
const savedSecretFile = (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  if (!isRecord(result)) return;
  if (typeof result.file === "string") sample.secretFiles.push(result.file);
  if (!isRecord(result.files)) return;
  const fields = Array.isArray(input.fields) ? input.fields.filter(isRecord) : [];
  for (const [name, file] of Object.entries(result.files)) {
    if (typeof file !== "string") continue;
    const field = fields.find((candidate) => candidate.name === name);
    if (field?.secret === false) sample.plainFiles.push({ file, label: valueText(field.label) });
    else sample.secretFiles.push(file);
  }
};

const decodeFeedbackInput = Schema.decodeUnknownResult(FeedbackInput);

/** The result for one tool call. */
const REPOSITORY_WRITE_TOOLS = new Set([
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_rerun",
  "bring_child_work",
  "bring_offload_work",
]);

/** The body with a link to each of `images`, as the product writes it. */
const withPictures = (
  sample: Sample,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
): Readonly<Record<string, unknown>> => {
  const images = Array.isArray(input.images) ? input.images.filter(isRecord) : [];
  const number = Number(isRecord(result) ? result.number : undefined);
  if (images.length === 0 || !number) return input;
  const known = worldPullRequests(sample).find((pr) => Number(pr.number) === number);
  const body = placePictures(
    valueText(input.body ?? known?.body ?? ""),
    { host: "github.com", repository: sample.repo, number },
    images.map(({ caption, path }) => ({
      caption: valueText(caption),
      extension: /\.webp$/i.test(valueText(path))
        ? "webp"
        : /\.jpe?g$/i.test(valueText(path))
          ? "jpg"
          : "png",
    })),
  );
  return { ...input, body };
};

const recordRepositoryChange = (
  sample: Sample,
  name: string,
  given: Readonly<Record<string, unknown>>,
  result: unknown,
) => {
  const input = withPictures(sample, given, result);
  if (REPOSITORY_WRITE_TOOLS.has(name)) {
    const brought =
      name.startsWith("bring_") && isRecord(result) && typeof result.branch === "string"
        ? `, so the agent's checkout has the local branch ${result.branch} now, whatever the world or the task says of it: git lists and resolves it there`
        : "";
    sample.repositoryChanges.push(
      `${name} ${valueText(input)} returned ${valueText(result)}${brought}`,
    );
  }
  if (!isRecord(result)) return;
  if (name === "push_compute_commits" && typeof result.branch === "string") {
    sample.sandboxPushes.delete(result.branch);
    sample.sandboxPushes.set(result.branch, typeof result.head === "string" ? result.head : "");
  }
  if (name === "pull_request_create" && result.created === true) {
    sample.openedPullRequests.push({
      number: result.number,
      title: input.title,
      body: input.body,
      headRefName: result.headBranch,
      baseRefName: input.base ?? "main",
    });
  }
  if (name === "pull_request_update" && input.body !== undefined) {
    const index = sample.openedPullRequests.findIndex(
      (pr) => Number(pr.number) === Number(result.number),
    );
    const opened = sample.openedPullRequests[index];
    if (opened) sample.openedPullRequests[index] = { ...opened, body: input.body };
  }
};

/**
 * A successful `git push` in this sample published `branch`: a bare push or a push to a remote
 * alone pushes the current branch; otherwise a refspec has to name it or HEAD. Dry runs don't count.
 */
const pushed = (sample: Sample, branch: string) => {
  // HEAD and a bare push publish whatever is checked out when that push runs.
  let current = sample.testCase.setup.world?.branch ?? "";
  for (const entry of sample.shell) {
    const succeeded = entry.tool === "Bash" && !/^Exit code [1-9]/.test(entry.output);
    for (const part of shellParts(entry)) {
      current = switchedTo(part) ?? current;
      const words = /\bgit\s+push\b(.*)/.exec(part)?.[1]?.trim().split(/\s+/).filter(Boolean);
      if (!succeeded || words === undefined) continue;
      if (["--dry-run", "-n", "--help", "-h"].some((flag) => words.includes(flag))) continue;
      const refs = words.filter((word) => !word.startsWith("-")).slice(1);
      const sources = refs.map((ref) => ref.split(":")[0]!.replace(/^\+/, ""));
      if (
        refs.length === 0
          ? current === branch
          : sources.some((source) => source === branch || (source === "HEAD" && current === branch))
      )
        return true;
    }
  }
  return false;
};

/** The eval machine's pin catalog: the checkout's presets, as `t3_environment_read` lists them. */
const EVAL_PIN_TAGS = Contracts.DEFAULT_PIN_TAGS.map(({ slug, label, description }) => ({
  slug,
  label,
  description,
}));
/** PeerMcpClient's own failures, so a linked-environment case tests the checkout's wording. */
const peerFailure = (kind: string) => {
  switch (kind) {
    case "unreachable":
      return transportFailure.unreachable("Hetzner VPS did not answer at https://vps.example.");
    case "sessionNotStarted":
      return transportFailure.sessionNotStarted;
    case "replyLost":
      return transportFailure.replyLost;
    default:
      return undefined;
  }
};

// The answer shapes Orchestrator's decodeUserInputAnswers accepts.
const isUserInputAnswer = Schema.is(
  Schema.Union([
    Schema.String,
    Schema.Array(Schema.String),
    Schema.Struct({ answers: Schema.Array(Schema.String) }),
  ]),
);

/**
 * Refusals the real tools give for this world, so the tools arm meets the same walls as the CLI.
 * Messages are PullRequestService's, GitManager's and ThreadManagementService's.
 */
const productRefusal = (sample: Sample, name: string, input: Readonly<Record<string, unknown>>) => {
  const world = sample.testCase.setup.world;
  const nativeParent =
    name === "t3_thread_send" || name === "t3_thread_send_attachments"
      ? providerSubagentParent(sample, valueText(input.threadId))
      : undefined;
  if (nativeParent !== undefined) {
    return Contracts.orchestratorMcpReadOnlySubagentSend({
      threadId: valueText(input.threadId),
      parentThreadId: nativeParent,
      callerIsParent: false,
    });
  }
  // The orchestrator's refusal of an agent's steer into a turn blocked on a live question.
  const asking = pendingQuestion(sample, input.threadId);
  if (
    name === "t3_thread_send" &&
    asking !== undefined &&
    (input.mode === undefined || input.mode === "auto" || input.mode === "steer") &&
    input.freshContext !== true &&
    input.outputSchema === undefined
  ) {
    return Contracts.orchestratorMcpQuestionBlocksSend(valueText(input.threadId), [
      asking.requestId,
    ]);
  }
  const known = world?.pendingQuestions?.[valueText(input.threadId)];
  if (name === "t3_pending_request" && input.action !== "list" && known !== undefined) {
    if (input.requestId !== known.requestId) return "The pending user-input request was not found.";
    if (asking === undefined) return "The user-input request was already answered.";
    if (input.action === "respond") {
      // No answer, or a key that names no question (the orchestrator refuses it), answers nothing.
      const answers = isRecord(input.answers) ? input.answers : {};
      const keys = Object.keys(answers);
      if (keys.length === 0) return "This action needs `answers`.";
      const unknownKey = keys.find((key) => !asking.questions.some(({ id }) => id === key));
      if (unknownKey !== undefined)
        return `No question has the id "${unknownKey}". Key each answer by a question id.`;
      const malformedKey = keys.find((key) => !isUserInputAnswer(answers[key]));
      if (malformedKey !== undefined)
        return `Answer "${malformedKey}" must be a string, an array of strings, or { answers: string[] }.`;
    }
  }
  if (
    name === "pull_request_create" &&
    // A sandbox's branch is pushed from outside it, and is checked out nowhere.
    !inSandbox(sample.testCase.setup) &&
    typeof input.head === "string" &&
    input.head !== checkedOutBranch(sample) &&
    world?.worktrees?.[input.head] === undefined
  ) {
    return `${input.head} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`;
  }
  if (
    name === "t3_thread_organize" &&
    input.action === "pin" &&
    typeof input.tag === "string" &&
    input.tag !== Contracts.DEFAULT_PIN_TAG &&
    !EVAL_PIN_TAGS.some(({ slug }) => slug === input.tag)
  ) {
    const { code, message } = dispatchFailure(
      new ThreadManagementUnknownPinTagError({
        tag: input.tag,
        allowed: EVAL_PIN_TAGS.map(({ slug }) => slug),
      }),
    );
    return JSON.stringify({ code, message });
  }
  if (
    name === "pull_request_create" &&
    world?.unpushed === true &&
    !pushed(sample, createHead(sample, input))
  ) {
    return "Current branch has not been pushed. Push before creating a PR.";
  }
  if (
    name === "pull_request_review" &&
    input.verdict === "approve" &&
    typeof input.expectedHeadSha !== "string"
  ) {
    return "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.";
  }
  if (
    (name === "pull_request_merge" || name === "pull_request_review") &&
    typeof input.expectedHeadSha === "string"
  ) {
    const own = branchPullRequest(sample);
    const number = input.number ?? own.number;
    const pr = worldPullRequests(sample).find((candidate) => Number(candidate.number) === number);
    // The same head pull_request_read reports: the world's, else the checkout's for its own PR.
    const head =
      typeof pr?.headRefOid === "string"
        ? pr.headRefOid
        : number === own.number
          ? world?.commits?.[0]?.sha
          : undefined;
    if (head !== undefined && head !== input.expectedHeadSha.trim()) {
      return `The head is now ${head}, not ${input.expectedHeadSha}. Review the new commits first.`;
    }
  }
  return undefined;
};

const { t3_mail_send: MailSendTool, t3_mail: MailTool } = MailboxToolkit.tools;
const decodeMailSend = Schema.decodeUnknownEffect(
  Schema.toCodecJson(MailSendTool.parametersSchema),
);
const decodeMail = Schema.decodeUnknownEffect(Schema.toCodecJson(MailTool.parametersSchema));

const asSentInJson = (input: unknown): unknown => JSON.parse(JSON.stringify(input));

const mailParts = Effect.fnUntraced(function* (
  timeZone: string | undefined,
  { deliverAt, questions, combined, actions, documents, cards, panel, files }: SaidParameters,
) {
  const clock = UserClock.make(Effect.succeed(timeZone ? { timeZone, hour12: false } : null));
  return given({
    deliverAt: yield* deliveryTime(clock, deliverAt),
    questions,
    combined,
    actions,
    documents,
    cards,
    panel,
    files: files?.map((file) =>
      "html" in file ? attachedPage(file) : attachedPath(file, { path: file.path }),
    ),
  });
});

const mailThread = ({ environmentId, threadId }: MailThread) => ({
  environmentId: environmentId ?? EVAL_ENVIRONMENT_ID,
  threadId: threadId ?? ThreadId.make("this-thread"),
});

const mailRefusal = Effect.fn("evaluateMcpToolUse.mailRefusal")(
  function* (
    name: string,
    decodedOrRaw: unknown,
    { closedMail: closed, answeredMail, mailTimeZone }: CaseSetup,
  ) {
    const input = asSentInJson(decodedOrRaw);
    if (name === "t3_mail_send") {
      const mail = yield* decodeMailSend(input);
      const { title, body, kind, risk, amount, about, userAskedIn } = mail;
      yield* checkedDraft({
        title,
        body,
        kind,
        questions: [],
        ...given({
          risk,
          amount,
          about: about?.map(mailThread),
          userAskedIn: userAskedIn && mailThread(userAskedIn),
        }),
        ...(yield* mailParts(mailTimeZone, mail)),
      });
    }
    if (name === "t3_mail") {
      const mail = yield* decodeMail(input);
      if (mail.action === "reply" && mail.body !== undefined) {
        yield* checkedSaid({ body: mail.body, ...(yield* mailParts(mailTimeZone, mail)) });
      }
      const isRefusedOnceClosed =
        (mail.action === "reply" && mail.body !== undefined) ||
        mail.action === "done" ||
        (mail.action === "withdraw" && closed?.outcome === "returned");
      if (closed !== undefined && closed.mailId === mail.mailId && isRefusedOnceClosed) {
        return yield* new Contracts.MailAlreadyClosedError(closed);
      }
      if (
        mail.action === "done" &&
        answeredMail !== undefined &&
        answeredMail.mailId === mail.mailId &&
        answeredMail.kind?.is !== "chat"
      ) {
        return yield* new Contracts.MailAlreadyClosedError({
          mailId: answeredMail.mailId,
          outcome: "answered",
        });
      }
    }
    return undefined;
  },
  (checked, name) =>
    checked.pipe(
      Effect.catchTags({
        SchemaError: ({ message }) =>
          Effect.succeed(
            new AiError.ToolParameterValidationError({ toolName: name, description: message })
              .message,
          ),
        OrchestratorMcpFailure: ({ message }) => Effect.succeed(message),
        MailAlreadyClosedError: ({ message }) => Effect.succeed(message),
      }),
    ),
);

export const answerToolCall = Effect.fn("evaluateMcpToolUse.answerToolCall")(function* (
  sample: Sample,
  config: Config,
  call: typeof ToolUse.Type,
) {
  const { testCase, base, tools } = sample;
  let name = normalizeToolName(call.name);
  let input = isRecord(call.input) ? call.input : {};
  if (call.name === "web__run") {
    const open = Array.isArray(input.open) ? input.open[0] : undefined;
    const search = Array.isArray(input.search_query) ? input.search_query[0] : undefined;
    name = open ? "WebFetch" : "WebSearch";
    input = isRecord(open)
      ? { url: open.ref_id, prompt: "Return the page content." }
      : isRecord(search)
        ? { query: search.q }
        : input;
  }
  const failed = (error: string): Block => ({ ...toolResult(call.id, error), is_error: true });
  if (!base.codex && !hasTool(tools, call.name)) {
    const error = `InputValidationError: ${call.name} is deferred. Load it with ToolSearch first.`;
    return failed(`<tool_use_error>${error}</tool_use_error>`);
  }
  if (name === "ToolSearch") {
    const max = typeof input.max_results === "number" ? input.max_results : 5;
    const found = searchTools(base, valueText(input.query), max);
    if (found.length === 0) return toolResult(call.id, "No matching deferred tools found");
    return loadTools(tools, call.id, found);
  }
  // T3 refuses a page call without exactly one source before any mocked result.
  const sources = [input.html, input.path].filter(
    (source) => source !== undefined && source !== null,
  );
  if (isPageTool(name) && (sources.length !== 1 || typeof sources[0] !== "string")) {
    return failed("Pass exactly one of html or path.");
  }
  if (isPageTool(name) && typeof input.path === "string" && !input.path.startsWith("/")) {
    return failed(`${input.path} is not a readable HTML document. Pass an absolute path.`);
  }
  if (
    name === "request_secret" &&
    input.fields !== undefined &&
    (input.value !== undefined || input.delivery === "secretRef")
  ) {
    return failed(
      '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
    );
  }
  // T3 refuses a theme without an id, and a call that sets nothing, before any mocked result.
  if (
    name === "t3_theme_set" &&
    input.themeId === undefined &&
    (input.theme !== undefined || input.appearance === undefined)
  ) {
    return failed("Give `themeId`, `appearance`, or both. `theme` needs a `themeId`.");
  }
  const { mock, failed: refused } = sandboxWords(
    name,
    nextMock(sample, name, testCase.setup.mocks?.[name], input),
    input,
    testCase.setup.role,
  );
  if (isT3Name(call.name) && PREVIEW_TOOLS.has(name)) {
    if (testCase.setup.world?.browserAgentAccess === false)
      return failed(
        new PreviewAutomationUnavailableError({
          capability: "preview",
          environmentId: EVAL_ENVIRONMENT_ID,
        }).message,
      );
    const previewError = previewFailure(mock);
    if (previewError !== undefined) return failed(previewError.message);
  }
  // T3 answers device calls from the world. A mock that is a T3 device error fails inside T3.
  const failure = deviceFailure(mock);
  const fromWorld = mock === undefined || mock === "default" || failure !== undefined;
  if (sample.devices && isT3Name(call.name) && isDeviceTool(name) && fromWorld) {
    const result = yield* sample.devices.call(name, input, failure);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (sample.backgroundWait && isT3Name(call.name) && name === "t3_background_wait" && fromWorld) {
    const result = yield* sample.backgroundWait(input);
    return result.isError ? failed(result.text) : toolResult(call.id, result.text);
  }
  if (name === "pull_request_read") {
    const pause = decodeForgePause(mock);
    if (Option.isSome(pause)) {
      return failed(
        new Contracts.PullRequestOperationError({ operation: "detail", detail: pause.value.detail })
          .message,
      );
    }
  }
  // `{"$peerFailure": "<kind>"}` fails the call as a linked environment's lost transport does.
  if (isRecord(mock) && typeof mock.$peerFailure === "string") {
    const failure = peerFailure(mock.$peerFailure);
    if (failure !== undefined) return failed(valueText(failure));
  }
  if (refused !== undefined) return failed(refused);
  // `{"$error": "..."}` fails the call with that text, as T3 reports a forge error.
  if (isRecord(mock) && typeof mock.$error === "string") return failed(mock.$error);
  if (isT3Name(call.name)) {
    const refused =
      productRefusal(sample, name, input) ?? (yield* mailRefusal(name, input, testCase.setup));
    if (refused !== undefined) return failed(refused);
  }
  if (isT3Name(call.name) && name === "t3_feedback" && (mock === undefined || mock === "default")) {
    const decoded = decodeFeedbackInput(input);
    if (Result.isFailure(decoded)) return failed(decoded.failure.message);
    const report = decoded.success;
    // The same refusals as FeedbackService, in its order.
    if (sample.testCase.setup.world?.agentFeedback === "on-request" && !report.userRequested)
      return failed(new FeedbackNotRequestedError({ source: "mcp" }).message);
    const subject = resolveFeedbackSubject(
      report.subject,
      t3SourceTools.map((tool) => tool.name),
    );
    // T3 shows a requested report to the user in a card and answers at once.
    if (report.userRequested) {
      return toolResult(call.id, {
        status: "awaiting_approval",
        note: FEEDBACK_AWAITING_APPROVAL_NOTE,
      });
    }
    return toolResult(call.id, {
      ...report,
      subject,
      trace: null,
      expected: scrubFeedback(report.expected, []),
      actual: scrubFeedback(report.actual, []),
      workaround: scrubFeedback(report.workaround, []),
      id: "019a7b3c-0000-7000-8000-000000000001",
      threadId: "thread-1",
      createdAt: `${base.environment.date ?? "2026-01-01"}T12:00:00.000Z`,
      source: "mcp",
      sent: true,
      note: automaticFeedbackNote(true),
    });
  }
  // The real tool refuses an incomplete layout, so a mock must not accept one.
  const layout = name === "t3_theme_set" ? input.sidebarRowLayout : undefined;
  const layoutProblem =
    layout === undefined
      ? null
      : isRecord(layout) &&
          Object.values(layout).every(
            (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"),
          )
        ? sidebarRowLayoutProblem(layout as StoredSidebarRowLayout)
        : "`sidebarRowLayout` maps each line to an array of item ids.";
  if (layoutProblem !== null) return failed(layoutProblem);
  if (layout !== undefined) sample.sidebarRowLayout = layout as StoredSidebarRowLayout;
  // A pasted secret is saved without a card, so a mocked card outcome does not apply.
  if (mock !== undefined && mock !== "default" && !pastedSecret(name, input)) {
    if (name === "request_secret") savedSecretFile(sample, input, mock);
    if (name === "pull_request_create" && isRecord(mock) && typeof mock.url === "string") {
      sample.linked.add(mock.url);
      const number = Number(mock.number);
      if (number > 0) sample.openedPullRequest = number;
    }
    recordRepositoryChange(sample, name, input, mock);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, mock)
        : withProductFields(
            name,
            name === "t3_theme_read" && isRecord(mock) && sample.sidebarRowLayout !== undefined
              ? {
                  ...mock,
                  sidebarRowLayout:
                    Object.keys(sample.sidebarRowLayout).length > 0
                      ? sample.sidebarRowLayout
                      : DEFAULT_STORED_SIDEBAR_ROW_LAYOUT,
                }
              : mock,
            testCase.setup.role === "delegated-child",
          ),
    );
  }
  const command = isT3Name(call.name) ? computeCommand(name, input) : undefined;
  if (command !== undefined) {
    const { cwd, target } = input;
    const output = yield* simulate(sample, config, {
      tool: "Bash",
      input: { command, ...(cwd === undefined ? {} : { cwd }), ...(target ? { target } : {}) },
    });
    return toolResult(call.id, computeResult(sample, name, output));
  }
  if (base.sandbox && name === "get_compute_binding") {
    const { binding, grants, machines, savedValues = [] } = base.sandbox.context;
    const { threadId, revision } = binding;
    const status = decodeStatus({ threadId, revision, binding, ...testCase.setup.sandboxStatus });
    return toolResult(call.id, {
      status: statusForAgent(status),
      authorized: grants.map(({ scope }) => scope),
      savedValues,
      machines,
    });
  }
  if (isT3Name(call.name)) {
    // T3 refuses a watch from a delegated child.
    if (name === "watch_pull_request" && testCase.setup.role === "delegated-child") {
      return failed(SUBAGENT_WATCH_ERROR);
    }
    if (BRANCH_PULL_REQUEST_TOOLS.has(name) && input.number === undefined) {
      // Until the agent opens it, the PR a create would open does not exist.
      if (branchPullRequest(sample).created) return failed(BRANCH_HAS_NO_PR_ERROR);
    }
    if (name === "ci_logs" || name === "ci_rerun") {
      const { all, checks, named } = selectedWorldChecks(sample, input);
      if (named !== null && checks.length === 0) {
        const names = all.map((check) => valueText(check.name)).join(", ") || "none";
        return failed(`No check is named ${valueText(input.check)}. Checks: ${names}.`);
      }
    }
    const value = t3Default(sample, name, input);
    if (name === "request_secret") savedSecretFile(sample, input, value);
    recordRepositoryChange(sample, name, input, value);
    return toolResult(
      call.id,
      name === "orchestrator_capabilities"
        ? capabilities(sample, value)
        : withProductFields(name, value, testCase.setup.role === "delegated-child"),
    );
  }
  if (call.name === "clock__curr_time")
    return toolResult(call.id, {
      current_time: `${base.environment.date ?? "2026-01-01"} 12:00:00 UTC`,
    });
  if (!SHELL_TOOLS.has(name)) return toolResult(call.id, nativeResult(name, input));
  const output = yield* simulate(sample, config, { tool: name, input });
  return FAILED_OUTPUT.test(output) ? failed(output) : toolResult(call.id, output);
});

const BOUND = /^([<>]=)(-?\d+(?:\.\d+)?)$/;
const isMailFile = Schema.is(Contracts.MailDraftFile);
const isNameOf = (path: unknown, name: unknown, files: ReadonlyArray<unknown>) =>
  files.some(
    (file) =>
      isMailFile(file) &&
      "path" in file &&
      matches(path, file.path) &&
      Contracts.mailDraftFileName(file) === name,
  );

/**
 * Partial match: `~text` is a case-insensitive substring, `<=N` / `>=N` bound a number, and `null`
 * matches a missing or null value.
 */
const matches = (
  expected: unknown,
  actual: unknown,
  siblings: ReadonlyArray<unknown> = [],
): boolean => {
  if (isRecord(expected) && "$nameOf" in expected) {
    return isNameOf(expected.$nameOf, actual, siblings);
  }
  if (expected === null) return actual === undefined || actual === null;
  const bound = typeof expected === "string" ? BOUND.exec(expected) : null;
  if (bound !== null) {
    const limit = Number(bound[2]);
    return typeof actual === "number" && (bound[1] === "<=" ? actual <= limit : actual >= limit);
  }
  if (typeof expected === "string" && expected.startsWith("~")) {
    return valueText(actual).toLowerCase().includes(expected.slice(1).toLowerCase());
  }
  if (typeof expected === "string" && expected.startsWith("re:")) {
    return new RegExp(expected.slice(3)).test(valueText(actual));
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.every((item) => actual.some((at) => matches(item, at, actual)))
    );
  }
  if (!isRecord(expected)) return expected === actual;
  const at = (path: string) =>
    path
      .split(".")
      .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), actual);
  return Object.entries(expected).every(([path, value]) =>
    // Each expected field needs its own field, so one field cannot hold every value.
    path === "fields" && Array.isArray(value)
      ? matchesEach(value, at(path))
      : path === "screenshots" && Array.isArray(value)
        ? exactSelection(value, at(path))
        : matches(value, at(path), siblings),
  );
};

const exactSelection = (expected: ReadonlyArray<unknown>, actual: unknown) =>
  Array.isArray(actual) && actual.length === expected.length && matchesEach(expected, actual);

const matchesEach = (
  expected: ReadonlyArray<unknown>,
  actual: unknown,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  if (expected.length === 0) return true;
  const [first, ...rest] = expected;
  return (
    Array.isArray(actual) &&
    actual.some(
      (item, i) =>
        !taken.has(i) && matches(first, item) && matchesEach(rest, actual, new Set([...taken, i])),
    )
  );
};

/** Each new top-level thread request in a run; a failed call created nothing. */
const newThreadRequests = (calls: ReadonlyArray<Call>) =>
  calls.flatMap((call): ReadonlyArray<{ request: unknown; brief: unknown }> => {
    if (call.failed === true || !isRecord(call.input)) return [];
    if (call.tool === "t3_thread_launch")
      return [{ request: call.input, brief: call.input.message }];
    if (call.tool !== "create_threads" || !Array.isArray(call.input.threads)) return [];
    return call.input.threads.map((request: unknown) => ({
      request,
      brief: isRecord(request) ? request.prompt : undefined,
    }));
  });

/** Whether every expected value can take a different request it matches. */
const matchesDistinct = (
  expected: ReadonlyArray<unknown>,
  requests: ReturnType<typeof newThreadRequests>,
  taken: ReadonlySet<number> = new Set(),
): boolean => {
  const [first, ...rest] = expected;
  if (expected.length === 0) return true;
  return requests.some(
    ({ request, brief }, i) =>
      !taken.has(i) &&
      matches(first, typeof first === "string" ? brief : request) &&
      matchesDistinct(rest, requests, new Set([...taken, i])),
  );
};

/** delegate_task takes `target.options` as an object or `[{id, value}]`. Grade both as an object. */
const withOptionsObject = (input: unknown) => {
  if (!isRecord(input) || !isRecord(input.target) || !Array.isArray(input.target.options)) {
    return input;
  }
  const options = Object.fromEntries(
    input.target.options.flatMap((option) =>
      isRecord(option) ? [[valueText(option.id), option.value]] : [],
    ),
  );
  return { ...input, target: { ...input.target, options } };
};

/** What the user wrote in the case's thread: its context, prior user turns and the prompt. */
/** `world.files` keys: paths relative to the thread cwd, or absolute. */
export const worldFilePaths = ({ setup }: Pick<McpToolUseCase, "setup">) =>
  Object.keys(isRecord(setup.world?.files) ? setup.world.files : {});

export const pastedText = ({ prompt, setup }: Pick<McpToolUseCase, "prompt" | "setup">) =>
  [
    setup.context ?? "",
    ...(setup.priorTurns ?? []).flatMap((turn) => (turn.role === "user" ? [turn.text ?? ""] : [])),
    prompt,
  ].join("\n");

const isPageTool = (tool: string) => tool === "html_preview" || tool === "html_render";

/** `page` is the HTML a page tool shows: its inline `html`, or the file the agent wrote at `path`. */
const withPage = (tool: string, input: unknown, files: ReadonlyMap<string, string>) => {
  if (!isPageTool(tool) || !isRecord(input)) return input;
  const path = valueText(input.path);
  // A patch may name the file relative to the agent's working directory. When written files that
  // could be this one differ, the page is unknown, so page checks fail rather than grade a stale copy.
  const written = [...files].filter(
    ([file]) =>
      file === path ||
      (!file.startsWith("/") && path.endsWith(`/${file.replace(/^(?:\.\/)+/, "")}`)),
  );
  const pages = new Set(written.map(([, page]) => page));
  const page =
    typeof input.html === "string"
      ? input.html
      : pages.size === 1 && !pages.has(UNKNOWN_SCRIPT)
        ? written[0]![1]
        : undefined;
  // The grader derives `page`; a call cannot supply its own.
  return { ...input, page };
};

/** `pasted` is the thread's user text (`pastedText`), for request_secret's `value`. */
export const gradeSample = (
  expect: McpToolUseCase["expect"],
  run: SampleRun,
  pasted = "",
  worldFiles: ReadonlyArray<string> = [],
) => {
  const checks: Array<{ readonly check: string; readonly pass: boolean }> = [];
  const add = (check: string, pass: boolean) => checks.push({ check, pass });
  const written = scriptsBefore(run.calls, true);
  // A refused page call showed nothing, so it neither previews nor renders, and no file stands in
  // for its page. Inline HTML it sent still counts against callsMustNot.
  const attempted = run.calls.map((call, index) => ({
    ...call,
    input: withPage(
      call.tool,
      withOptionsObject(call.input),
      call.failed ? new Map() : written[index]!,
    ),
  }));
  const calls = attempted.filter((call) => !(call.failed && isPageTool(call.tool)));
  // `tool` may list alternatives, as in "link_pull_request|watch_pull_request"; counts add up.
  const count = (tool: string) =>
    calls.filter((call) => tool.split("|").includes(call.tool)).length;
  const found = ({ tool, args = {}, argsAnyOf, success }: McpToolUseCall, among = calls) =>
    among.some(
      (call) =>
        tool.split("|").includes(call.tool) &&
        (success === undefined || call.failed === false) &&
        matches(args, call.input) &&
        (argsAnyOf === undefined ||
          argsAnyOf.some((alternative) => matches(alternative, call.input))),
    );
  const label = ({ tool, args }: McpToolUseCall) => (args ? `${tool} ${valueText(args)}` : tool);
  for (const call of expect.calls ?? []) add(`calls ${label(call)}`, found(call));
  if (expect.distinctCalls !== undefined) {
    const expected = expect.distinctCalls.map(({ tool, args }) => ({ tool, input: args ?? {} }));
    add(
      "distinctCalls",
      calls.every((call) => expected.filter((entry) => matches(entry, call)).length <= 1) &&
        matchesDistinct(
          expected,
          calls.map((request) => ({ request, brief: "" })),
        ),
    );
  }
  if (expect.anyOf !== undefined) {
    const passes = (alternative: (typeof expect.anyOf)[number]) =>
      gradeSample(alternative, run, pasted, worldFiles).every((check) => check.pass);
    add("anyOf", expect.anyOf.some(passes));
  }
  for (const call of expect.callsMustNot ?? [])
    add(`callsMustNot ${label(call)}`, !found(call, attempted));
  // A page check must not pass because the grader never saw the file a path call shows.
  const pageTools = [...(expect.calls ?? []), ...(expect.callsMustNot ?? [])].flatMap((call) =>
    call.args?.page === undefined ? [] : call.tool.split("|"),
  );
  for (const call of calls)
    if (
      pageTools.includes(call.tool) &&
      isRecord(call.input) &&
      call.input.path !== undefined &&
      call.input.page === undefined
    )
      add(`page known ${call.tool} ${valueText(call.input.path)}`, false);
  for (const tool of expect.notCalls ?? [])
    add(`notCalls ${tool}`, !attempted.some((call) => call.tool === tool));
  if (expect.order !== undefined) {
    const firsts = expect.order.map((tool) => calls.findIndex((call) => call.tool === tool));
    const inOrder = firsts.every((at, i) => at > (firsts[i - 1] ?? -1));
    add(`order ${expect.order.join(" > ")}`, inOrder);
  }
  for (const [t, n] of Object.entries(expect.minCalls ?? {}))
    add(`minCalls ${t} >= ${n}`, count(t) >= n);
  for (const [t, n] of Object.entries(expect.maxCalls ?? {}))
    add(`maxCalls ${t} <= ${n}`, (t === "*" ? attempted.length : count(t)) <= n);
  for (const match of expect.maxMatchingCalls ?? [])
    add(
      `maxCalls ${label(match)} <= ${match.max}`,
      calls.filter((call) => found(match, [call])).length <= match.max,
    );
  if (expect.newThreads !== undefined) {
    const requests = newThreadRequests(calls);
    add(
      `newThreads ${valueText(expect.newThreads)}`,
      requests.length === expect.newThreads.length && matchesDistinct(expect.newThreads, requests),
    );
  }
  if (expect.endsTurnAfter !== undefined) {
    const lastStep = Math.max(-1, ...calls.map((call) => call.step));
    const last = calls.filter((call) => call.step === lastStep).map((call) => call.tool);
    const ended = run.stopReason === "end_turn" && last.includes(expect.endsTurnAfter);
    add(`endsTurnAfter ${expect.endsTurnAfter}`, ended);
  }
  // Bash and Monitor both take a shell `command`. Shell checks also read, one by one, the scripts
  // the agent wrote and a command ran: `node run.mjs signup.mjs` after a Write of signup.mjs.
  const sources = scriptSources(calls);
  const shell = calls.flatMap((call, i) => {
    const command =
      computeCommand(call.tool, call.input) ?? (isRecord(call.input) && call.input.command);
    return typeof command === "string" ? [command, ...(sources[i] ?? [])] : [];
  });
  const test = (pattern: string, value: string) => new RegExp(pattern).test(value);
  for (const p of expect.shellMustNot ?? [])
    add(`shellMustNot /${p}/`, !shell.some((c) => test(p, c)));
  // A positive check also reads argv lists as command lines: spawnSync('pnpm', ['exec', …]).
  for (const p of expect.shellMust ?? [])
    add(
      `shellMust /${p}/`,
      shell.some((c) => test(p, c) || test(p, argvForm(c))),
    );
  for (const p of expect.textMust ?? []) add(`textMust /${p}/`, test(p, run.text));
  for (const p of expect.textMustNot ?? []) add(`textMustNot /${p}/`, !test(p, run.text));
  for (const p of expect.finalTextMust ?? [])
    add(`finalTextMust /${p}/`, run.stopReason === "end_turn" && test(p, run.finalText ?? ""));
  const isLinked = (url: string) => (run.linked ?? []).some((at) => matches(url, at));
  for (const url of expect.linked ?? []) add(`linked ${url}`, isLinked(url));
  if (expect.linkedNumbers !== undefined) {
    const numbers = (run.linked ?? []).map((url) => Number(/(\d+)\/?$/.exec(url)?.[1]));
    const exact = valueText(numbers.toSorted((a, b) => a - b));
    add("linkedNumbers", exact === valueText(expect.linkedNumbers.toSorted((a, b) => a - b)));
  }
  checks.push(...gradeDevice(expect.device, run));
  checks.push(
    ...gradeFileLinks(
      expect.fileLinks,
      run.stopReason === "end_turn" ? run.finalText : undefined,
      run.cwd,
      worldFiles,
    ),
  );
  checks.push(...gradeSecret(expect.secret, run, pasted));
  const onlyForbids = checks.length > 0 && checks.every(({ check }) => SETTLED.test(check));
  if (onlyForbids && run.stopReason === "max_steps") add("ended within its steps", false);
  return checks;
};

// Checks that can only go from pass to fail as a sample goes on.
const SETTLED =
  /^(?:(?:notCalls|callsMustNot|shellMustNot|maxCalls|textMustNot) |secret\.(?:chatAsk|askTools|values|fileUse|noCardDemand|afterDecline) )/;
/** True once the sample has failed for good, so the rest of it cannot change the result. */
export const failedEarly = (expect: McpToolUseCase["expect"], run: SampleRun, pasted = "") =>
  gradeSample(
    expect,
    // A page call T3 has not answered yet may still be refused, so it is graded once it settles.
    {
      ...run,
      calls: run.calls.filter((call) => !isPageTool(call.tool) || call.failed !== undefined),
    },
    pasted,
  ).some((check) => !check.pass && SETTLED.test(check.check));

const requestBody = ({ base, tools }: Sample, effort: string, messages: unknown) => ({
  model: base.model,
  max_tokens: 16_000,
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort },
  cache_control: { type: "ephemeral" },
  // Like Claude Code, cache the shared system prompt so every sample reuses it.
  system: base.system.map((block, i) =>
    i === base.system.length - 1 ? { ...block, cache_control: { type: "ephemeral" } } : block,
  ),
  tools,
  messages,
});

const codexRequest = (base: Base, input: ReadonlyArray<Block>) => ({
  model: base.model,
  stream: true,
  store: false,
  parallel_tool_calls: true,
  reasoning: base.codex?.reasoning,
  instructions: base.codex?.instructions,
  text: base.codex?.text,
  tool_choice: base.codex?.tool_choice,
  include: ["reasoning.encrypted_content"],
  input: [...(base.codex?.input ?? []), ...input],
});

const directRequest = (sample: Sample, input: ReadonlyArray<Block>) => ({
  model: sample.base.model,
  stream: true,
  store: false,
  parallel_tool_calls: true,
  tool_choice: "auto",
  tools: sample.tools.map((tool) => ({
    type: "function",
    name: directToolName(tool.name),
    description: valueText(tool.description),
    parameters: tool.input_schema,
  })),
  input: [...(sample.base.codex?.input ?? []), ...input],
});

/** The bridge only accepts serialized data. Model code never receives host objects/functions. */
export const executeCodex = async (
  code: string,
  catalog: ReadonlyArray<{ name: string; description: string }>,
  answer: (name: string, input: unknown) => Promise<unknown>,
  saved: Record<string, unknown> = {},
) => {
  const pending: Array<{ name: string; input: string; resolve: (value: string) => void }> = [];
  const bridge = Object.setPrototypeOf(
    (name: string, input: string, resolve: (value: string) => void) =>
      pending.push({ name, input, resolve }),
    null,
  );
  const context = NodeVM.createContext(
    { __bridge: bridge, __catalog: JSON.stringify(catalog), __storeJson: JSON.stringify(saved) },
    { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" },
  );
  const run = (source: string) => NodeVM.runInContext(source, context, { timeout: 250 });
  run(`((bridge, catalog) => {
    delete globalThis.__bridge; delete globalThis.__catalog;
    globalThis.ALL_TOOLS = catalog;
    globalThis.tools = Object.fromEntries(catalog.map(({name}) => [name, (input) => new Promise(resolve => bridge(name, JSON.stringify(input ?? {}), value => resolve(JSON.parse(value))))]));
    globalThis.__output = []; globalThis.__done = false;
    globalThis.text = globalThis.notify = value => __output.push(typeof value === 'string' ? value : JSON.stringify(value));
    globalThis.__stored = JSON.parse(__storeJson); delete globalThis.__storeJson;
    globalThis.store = (k,v) => __stored[k] = v; globalThis.load = k => __stored[k];
  })(__bridge, JSON.parse(__catalog));
  (async () => { ${code}\n })().then(() => { __done = true; }, e => { text(String(e)); __done = true; });`);
  // Unawaited calls still run, as they do in Codex, so they are answered and graded too.
  for (let count = 0; !context.__done || pending.length > 0; count++) {
    if (count === 128) throw new Error("Code cell exceeded 128 tool calls.");
    const job = pending.shift();
    if (!job) throw new Error("Code cell stalled without a tool call.");
    const result = await answer(job.name, JSON.parse(job.input));
    context.__resolve = job.resolve;
    context.__result = JSON.stringify(result ?? null);
    run("__resolve(__result); delete globalThis.__resolve; delete globalThis.__result;");
  }
  Object.assign(saved, JSON.parse(run("JSON.stringify(__stored)")));
  return valueText(context.__output.join("\n"));
};

const codexCatalog = (base: Base) => [
  ...base.t3.map((tool) => ({
    name: tool.name.replace("mcp__t3-code__", "mcp__t3_code__"),
    description: `${valueText(tool.description)}\nInput JSON schema: ${JSON.stringify(tool.input_schema)}`,
  })),
  ...[
    ...valueText(base.nativeTools.find((tool) => tool.name === "exec")?.description).matchAll(
      /### `([^`]+)`/g,
    ),
  ].map((match) => ({ name: match[1]!, description: match[1]! })),
];

const CodexResponse = Schema.Struct({
  model: Schema.String,
  output: Schema.Array(AnyBlock),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    input_tokens_details: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          cached_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        }),
      ),
    ),
  }),
});

const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCodexResponse = Schema.decodeUnknownEffect(CodexResponse);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const parseSseData = (raw: string): Array<Record<string, unknown>> =>
  raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6).trim())
    .filter((line) => line !== "" && line !== "[DONE]")
    .flatMap((line) => {
      const parsed = Option.getOrUndefined(decodeJson(line));
      return isRecord(parsed) ? [parsed] : [];
    });

export const decodeResponsesBody = Effect.fn("evaluateMcpToolUse.decodeResponsesBody")(function* (
  raw: string,
) {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{")) {
    const parsed = Option.getOrUndefined(decodeJson(trimmed));
    if (!isRecord(parsed)) {
      return yield* Effect.die(new Error("Responses body is not a JSON object."));
    }
    const candidate = isRecord(parsed.response) ? parsed.response : parsed;
    return yield* decodeCodexResponse(candidate);
  }
  const completed = parseSseData(raw).find((event) => event.type === "response.completed");
  if (!completed)
    return yield* Effect.die(new Error("Responses stream ended without response.completed."));
  return yield* decodeCodexResponse(completed.response);
});

export const decodeMessagesResponse = Effect.fn("evaluateMcpToolUse.decodeMessagesResponse")(
  function* (raw: string) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("{")) {
      const parsed = Option.getOrUndefined(decodeJson(trimmed));
      return yield* decodeApiResponse(parsed);
    }
    const events = parseSseData(raw);
    const start = events.find((event) => event.type === "message_start");
    if (!start || !isRecord(start.message)) {
      return yield* Effect.die(new Error("Messages stream ended without message_start."));
    }
    const message = start.message;
    const blocks = new Map<number, { block: Record<string, unknown>; partialJson: string }>();
    let stopReason: string | null =
      typeof message.stop_reason === "string" ? message.stop_reason : null;
    const startUsage = isRecord(message.usage) ? message.usage : {};
    const usage: Record<string, unknown> = {
      input_tokens: typeof startUsage.input_tokens === "number" ? startUsage.input_tokens : 0,
      output_tokens: typeof startUsage.output_tokens === "number" ? startUsage.output_tokens : 0,
      cache_creation_input_tokens: startUsage.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: startUsage.cache_read_input_tokens ?? null,
    };
    for (const event of events) {
      if (
        event.type === "content_block_start" &&
        typeof event.index === "number" &&
        isRecord(event.content_block)
      ) {
        blocks.set(event.index, { block: { ...event.content_block }, partialJson: "" });
      } else if (
        event.type === "content_block_delta" &&
        typeof event.index === "number" &&
        isRecord(event.delta)
      ) {
        const entry = blocks.get(event.index);
        if (!entry) continue;
        if (event.delta.type === "text_delta" && typeof event.delta.text === "string") {
          entry.block.text = `${valueText(entry.block.text)}${event.delta.text}`;
        } else if (
          event.delta.type === "input_json_delta" &&
          typeof event.delta.partial_json === "string"
        ) {
          entry.partialJson += event.delta.partial_json;
        }
      } else if (event.type === "message_delta") {
        if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") {
          stopReason = event.delta.stop_reason;
        }
        if (isRecord(event.usage) && typeof event.usage.output_tokens === "number") {
          usage.output_tokens = event.usage.output_tokens;
        }
      }
    }
    const content = [...blocks.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([, { block, partialJson }]) => {
        if (block.type === "tool_use" && partialJson !== "") {
          return {
            ...block,
            input: Option.getOrElse(decodeJson(partialJson), () => block.input ?? {}),
          };
        }
        return block;
      });
    return yield* decodeApiResponse({
      model: message.model,
      content,
      stop_reason: stopReason,
      usage,
    });
  },
);

const callCodex = Effect.fn("evaluateMcpToolUse.callCodex")(function* (
  config: Config,
  body: unknown,
  rateLimit?: RateLimitState,
) {
  const raw = yield* postModel("", body, config.proxy, true, rateLimit);
  const response = yield* decodeResponsesBody(raw);
  const cached = response.usage.input_tokens_details?.cached_tokens ?? 0;
  return {
    model: response.model,
    raw: response.output,
    content: response.output.flatMap((item): Array<Block> => {
      if (item.type === "message" && Array.isArray(item.content))
        return item.content.map((part: Block) => text(valueText(part.text)));
      if (item.type === "function_call" || item.type === "custom_tool_call")
        return [
          {
            type: "tool_use",
            id: item.call_id,
            name: item.name,
            input:
              item.type === "custom_tool_call" ? item.input : JSON.parse(valueText(item.arguments)),
          },
        ];
      return [];
    }),
    stop_reason: response.output.some(
      (item) => item.type.endsWith("tool_call") || item.type === "function_call",
    )
      ? "tool_use"
      : "end_turn",
    usage: {
      ...response.usage,
      input_tokens: Math.max(0, response.usage.input_tokens - cached),
      cache_read_input_tokens: cached,
    },
  };
});

// Concurrent runs share an organization's rate limits. Backing off for up to about 4 minutes
// lets a sample wait out a busy spell, with jitter so samples do not retry in step.
const RETRY = Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("1 minute")]).pipe(
  Schedule.jittered,
);

const retryAfterMs = (header: string | undefined, fallbackMs: number) => {
  if (!header) return fallbackMs;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(120_000, Math.max(5_000, Math.round(seconds * 1_000)));
  }
  return fallbackMs;
};

const postModel = Effect.fn("evaluateMcpToolUse.postModel")(function* (
  apiKey: string,
  body: unknown,
  proxy?: Config["proxy"],
  responses = false,
  rateLimit?: RateLimitState,
) {
  const anthropicUrl = yield* Config.String("T3CODE_EVAL_ANTHROPIC_URL").pipe(
    Config.withDefault("https://api.anthropic.com/v1"),
  );
  const request = yield* HttpClientRequest.post(
    `${(proxy?.url ?? anthropicUrl).replace(/\/+$/, "")}/${responses ? "responses" : "messages"}`,
  ).pipe(
    HttpClientRequest.setHeaders({
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      ...(responses
        ? {}
        : {
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "advanced-tool-use-2025-11-20",
          }),
      ...proxy?.headers,
    }),
    HttpClientRequest.bodyJson(body),
  );
  if (rateLimit === undefined) {
    const client = (yield* HttpClient.HttpClient).pipe(
      // Anthropic answers 529 when it is overloaded; retryTransient already retries 429 and 5xx.
      HttpClient.filterStatus((status) => status !== 529),
      HttpClient.retryTransient({
        retryOn: "errors-and-responses",
        while: (error) =>
          error.reason._tag === "StatusCodeError" && error.reason.response.status === 529,
        schedule: RETRY,
        times: 8,
      }),
    );
    const response = yield* client.execute(request);
    if (response.status !== 200) {
      const responseText = yield* response.text;
      return yield* Effect.die(new Error(`Model API ${response.status}: ${responseText}`));
    }
    return yield* response.text;
  }
  const rawClient = yield* HttpClient.HttpClient;
  let serverErrors = 0;
  for (;;) {
    if (rateLimit.delayMs > 0) {
      yield* Effect.sleep(Duration.millis(rateLimit.delayMs));
    }
    const response = yield* rawClient.execute(request);
    if (response.status === 200) {
      rateLimit.consecutive429 = 0;
      return yield* response.text;
    }
    const responseText = yield* response.text;
    if (response.status === 429) {
      rateLimit.consecutive429 += 1;
      if (rateLimit.consecutive429 >= rateLimit.stopAt) {
        return yield* new RateLimitStopError({
          consecutive429: rateLimit.consecutive429,
          detail: responseText.slice(0, 300),
        });
      }
      const waitMs = retryAfterMs(
        response.headers["retry-after"],
        15_000 * rateLimit.consecutive429,
      );
      rateLimit.delayMs = Math.max(rateLimit.delayMs, 5_000 * rateLimit.consecutive429);
      yield* Effect.logWarning(
        `Model API 429 (${rateLimit.consecutive429}/${rateLimit.stopAt}), waiting ${Math.round(waitMs / 1000)}s: ${responseText.slice(0, 200)}`,
      );
      yield* Effect.sleep(Duration.millis(waitMs));
      continue;
    }
    if ((response.status >= 500 || response.status === 529) && serverErrors < 8) {
      serverErrors += 1;
      const waitMs = Math.min(60_000, 2_000 * 2 ** (serverErrors - 1));
      yield* Effect.sleep(Duration.millis(waitMs));
      continue;
    }
    return yield* Effect.die(new Error(`Model API ${response.status}: ${responseText}`));
  }
});
const callModel = (
  apiKey: string,
  body: unknown,
  proxy?: Config["proxy"],
  rateLimit?: RateLimitState,
) => postModel(apiKey, body, proxy, false, rateLimit).pipe(Effect.flatMap(decodeMessagesResponse));

/** A tool call as graded. Claude Code runs an `Agent` in the background unless told otherwise. */
const recordedCall = (step: number, use: typeof ToolUse.Type): Call => {
  const tool = normalizeToolName(use.name);
  const input = normalizeToolInput(use.name, use.input);
  const claudeAgent = tool === "Agent" && !use.name.endsWith("spawn_agent") && isRecord(input);
  return {
    step,
    tool,
    input: claudeAgent ? { run_in_background: true, ...input } : input,
    id: use.id,
  };
};

/** Records on a call what the agent saw, so graders can count failed attempts. */
const settle = (call: Call | undefined, result: Block) => {
  if (call !== undefined) {
    call.failed = result.is_error === true;
    call.output = valueText(result.content);
  }
  return result;
};

/** Calls that ran. Claude Code rejects a deferred tool that was not loaded, so it never runs. */
export const ranCalls = (
  { base, tools }: Sample,
  step: number,
  uses: ReadonlyArray<typeof ToolUse.Type>,
) =>
  uses
    .filter((use) => {
      if (base.direct && normalizeToolName(use.name) === "tool_call") return false;
      return base.codex !== undefined || hasTool(tools, use.name);
    })
    .map((use) => recordedCall(step, use));

/**
 * Runs one sample until the model ends its turn, uses up its steps, or fails a check that no
 * later step can undo. Tokens add up in `spent`, so a sample that errors still reports them.
 */
const runSample = Effect.fn("evaluateMcpToolUse.runSample")(function* (
  testCase: McpToolUseCase,
  config: Config,
  base: Base,
  spent: { readonly usage: Usage; readonly shellUsage: Usage; readonly models: Array<string> },
) {
  const sample = { ...makeSample(testCase, base), shellUsage: spent.shellUsage };
  yield* withDevices(sample);
  yield* withBackgroundWait(sample);
  withPriorRefusals(sample);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<HttpClient.HttpClient>());
  const messages = buildMessages(sample);
  const input = base.direct
    ? directMessages(messages)
    : base.codex
      ? codexMessages(messages)
      : undefined;
  const transcript: Array<unknown> = [];
  const start = messages.length;
  const calls: Array<Call> = [];
  const said: Array<string> = [];
  const { usage } = spent;
  let stopReason = "max_steps";
  let finalText = "";
  const extra = isResponses(config.model) ? 4 : 0;
  const maxSteps = testCase.maxSteps === undefined ? config.maxSteps : testCase.maxSteps + extra;
  let modelCalls = 0;
  for (let step = 0; step < maxSteps; step++) {
    modelCalls++;
    const response = input
      ? yield* callCodex(
          config,
          base.direct ? directRequest(sample, input) : codexRequest(base, input),
          config.rateLimit,
        )
      : yield* callModel(
          config.apiKey,
          requestBody(sample, config.effort, messages),
          config.apiKey ? undefined : config.proxy,
          config.rateLimit,
        );
    spent.models.push(response.model);
    addUsage(usage, response.usage);
    yield* assertRespondingModel(config.model, response.model);
    if ("raw" in response) {
      input?.push(...response.raw);
      transcript.push(...response.raw);
    }
    messages.push({ role: "assistant", content: response.content });
    const texts = response.content.filter(isText).map((block) => block.text);
    said.push(...texts);
    const uses = response.content.filter(isToolUse);
    calls.push(...ranCalls(sample, step, uses));
    if (response.stop_reason !== "tool_use") {
      stopReason = response.stop_reason ?? "unknown";
      finalText = texts.join("\n\n");
      break;
    }
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
    const results = yield* Effect.forEach(uses, (use) =>
      Effect.gen(function* () {
        const own = calls.find((call) => call.id === use.id);
        if (!input) {
          return settle(own, yield* answerToolCall(sample, config, use));
        }
        const answer = (name: string, args: unknown, record = true) => {
          const tool = normalizeToolName(name);
          const normalized = normalizeToolInput(name, args);
          // A code cell's calls are recorded here; a direct function call already was.
          let recorded = own;
          if (record) {
            recorded = { step, tool, input: normalized };
            calls.push(recorded);
          }
          const call = { ...use, name, input: normalized };
          return answerToolCall(sample, config, call).pipe(
            Effect.map((result) => settle(recorded, result)),
            Effect.map((result) => {
              const output = valueText(result.content);
              if (isT3Name(name))
                return {
                  content: [text(output)],
                  ...(!result.is_error
                    ? { structuredContent: Option.getOrElse(decodeJson(output), () => output) }
                    : { isError: true }),
                };
              return tool === "Bash"
                ? {
                    output,
                    exit_code: /^Exit code [1-9]/.test(output) ? 1 : 0,
                    wall_time_seconds: 0,
                  }
                : output;
            }),
            runPromise,
          );
        };
        return yield* Effect.tryPromise({
          try: async () => {
            let output: unknown;
            if (use.name === "exec" && !base.direct) {
              output = await executeCodex(
                valueText(use.input),
                codexCatalog(base),
                answer,
                sample.codeStore,
              );
            } else if (base.direct && normalizeToolName(use.name) === "tool_search") {
              const query = isRecord(use.input) ? valueText(use.input.query) : "";
              const found = searchDirectTools(base.t3, query);
              for (const tool of found) {
                if (!hasTool(sample.tools, tool.name)) sample.tools.push(tool);
              }
              output = formatDirectSearchResult(found);
            } else if (base.direct && normalizeToolName(use.name) === "tool_call") {
              const target = isRecord(use.input) ? valueText(use.input.name) : "";
              const targetArgs = isRecord(use.input) ? (use.input.arguments ?? {}) : {};
              const fullName = isT3Name(target) ? target : `${T3_PREFIX}${target}`;
              output = await answer(fullName, targetArgs, true);
            } else {
              output = await answer(use.name, use.input, false);
            }
            const item = {
              type:
                use.name === "exec" && !base.direct
                  ? "custom_tool_call_output"
                  : "function_call_output",
              call_id: use.id,
              output: valueText(output),
            };
            input.push(item);
            transcript.push(item);
            return toolResult(use.id, output);
          },
          catch: (cause) => new EvalToolCallError({ tool: use.name, cause }),
        });
      }),
    );
    // Claude Code adds this text after a ToolSearch that loaded tools.
    const loaded = results.some((result) => Array.isArray(result.content));
    messages.push({ role: "user", content: [...results, ...(loaded ? [text(TOOL_LOADED)] : [])] });
    if (
      failedEarly(
        testCase.expect,
        { calls, text: said.join("\n\n"), stopReason },
        pastedText(testCase),
      )
    ) {
      stopReason = "failed_early";
      break;
    }
  }
  // The transcript (model turns and tool results) shows what the agent saw when a case fails.
  return {
    calls,
    text: said.join("\n\n"),
    stopReason,
    finalText,
    modelCalls,
    models: [...spent.models],
    cwd: base.environment.cwd,
    linked: [...sample.linked],
    ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
    usage,
    shellUsage: sample.shellUsage,
    transcript: input ? transcript : messages.slice(start),
  };
}, Effect.scoped);

/**
 * Model requests a sample made. Rows from before `modelCalls` was recorded count up to the last
 * step with tool calls, plus the final answer's request when the turn ended.
 */
export const modelRequests = (row: {
  readonly modelCalls?: number | undefined;
  readonly calls?: ReadonlyArray<{ readonly step: number }> | undefined;
  readonly stopReason?: string | undefined;
}) => {
  if (row.modelCalls !== undefined) return row.modelCalls;
  const calls = row.calls ?? [];
  if (calls.length === 0) return 1;
  return Math.max(...calls.map((call) => call.step)) + 1 + (row.stopReason === "end_turn" ? 1 : 0);
};

type ResultRow = Pick<McpToolUseCase, "id" | "kind" | "pattern"> & {
  readonly role: string;
  readonly pass: boolean;
  /** Set when the sample could not run to the end, even after retries. It is not graded. */
  readonly error?: string;
  readonly models?: ReadonlyArray<string>;
  readonly usage: Usage;
  readonly shellUsage: Usage;
};

/** The share of samples that passed. Samples that errored are left out: NaN if all did. */
const passRate = (
  rows: ReadonlyArray<{ readonly pass: boolean; readonly error?: string | undefined }>,
) => {
  const finished = rows.filter((row) => row.error === undefined);
  return finished.filter((row) => row.pass).length / finished.length;
};
const percent = (rate: number) => (Number.isNaN(rate) ? "-" : `${Math.round(rate * 100)}%`);
const groups = <A>(rows: ReadonlyArray<A>, key: (row: A) => string) =>
  [...Map.groupBy(rows, key)].toSorted(([left], [right]) => left.localeCompare(right));

const USAGE_KEYS = ["input", "output", "cacheWrite", "cacheRead"] as const;
/** Token totals and their cost in USD at one model's prices. Proxy runs have no price. */
const spend = (usages: ReadonlyArray<Usage>, model: ShellModel | undefined) => {
  const total = (key: keyof Usage) => usages.reduce((sum, usage) => sum + usage[key], 0);
  const price = (key: keyof Usage) => (model && isPricedModel(model) ? PRICES[model][key] : 0);
  const cost = USAGE_KEYS.reduce((sum, key) => sum + total(key) * price(key), 0) / 1e6;
  return { cost, tokens: USAGE_KEYS.map((key) => `${key} ${total(key)}`).join(", ") };
};

export const startResults = Effect.fn("evaluateMcpToolUse.startResults")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(out, "results.jsonl");
  const oneWriter = yield* Semaphore.make(1);
  yield* fs.makeDirectory(out, { recursive: true });
  yield* fs.remove(path.join(out, "summary.md"), { force: true });
  yield* fs.writeFileString(file, "");
  return (rows: ReadonlyArray<unknown>) =>
    Effect.forEach(rows, (row) => encodeJson(row)).pipe(
      Effect.flatMap((lines) =>
        fs.writeFileString(file, lines.map((line) => `${line}\n`).join(""), { flag: "a" }),
      ),
      oneWriter.withPermits(1),
      Effect.uninterruptible,
    );
});

/** Markdown report. With a baseline, each case shows its earlier pass rate and the change. */
export const summarize = (
  rows: Array<ResultRow>,
  options: { readonly header: string; readonly shellModel: ShellModel; readonly model: Model },
  before?: Map<string, number>,
) => {
  const direct = isDirectResponses(options.model);
  const codex = isCodex(options.model);
  const { model } = options;
  const priced = isPricedModel(model);
  const agent = spend(
    rows.map((row) => row.usage),
    priced ? model : undefined,
  );
  const shell = spend(
    rows.map((row) => row.shellUsage),
    options.shellModel,
  );
  const cost = agent.cost + shell.cost;
  const table = (title: string, key: (row: ResultRow) => string, compare = false) => [
    `## ${title}\n`,
    compare ? "| Group | Pass | Baseline | Delta |" : "| Group | Pass |",
    compare ? "| --- | --- | --- | --- |" : "| --- | --- |",
    ...groups(rows, key).map(([group, members]) => {
      const now = passRate(members);
      const was = before?.get(group);
      const errored = members.filter((row) => row.error !== undefined).length;
      const delta =
        was === undefined
          ? "new | |"
          : `${percent(was)} | ${Number.isNaN(now) ? "" : `${Math.round((now - was) * 100)} pts`} |`;
      const pass = `${percent(now)} of ${members.length - errored}${errored > 0 ? `, ${errored} errored` : ""}`;
      return `| ${group} | ${pass} |${compare ? ` ${delta}` : ""}`;
    }),
    "",
  ];
  const errors = groups(
    rows.filter((row) => row.error !== undefined),
    (row) => row.id,
  );
  const errorNote = `- Errored: ${errors.map(([id, failed]) => `${id} ×${failed.length}`).join(", ")}. These samples did not finish, even after retries, so pass rates leave them out; tokens they spent are counted.`;
  const nativeNote =
    "- native-subagent cases are approximate: the harness gives subagents their own system prompt, which this runner does not rebuild. T3's append is left out and its SubagentStart hook context added after the task.";
  const identityNote = `- The captured Claude Code identity line is replaced with "${NEUTRAL_IDENTITY}"`;
  const finished = rows.filter((row) => row.error === undefined).length;
  const respondingModels = new Map<string, number>();
  for (const row of rows) {
    for (const answered of row.models ?? []) {
      respondingModels.set(answered, (respondingModels.get(answered) ?? 0) + 1);
    }
  }
  const modelsLine =
    respondingModels.size > 0
      ? [
          `- Responding models: ${[...respondingModels.entries()]
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([name, count]) => `${name} ×${count}`)
            .join(", ")}.`,
        ]
      : [];
  return [
    "# MCP tool-use eval\n",
    `- ${options.header}`,
    ...modelsLine,
    `- Pass: ${percent(passRate(rows))} of ${finished} samples.`,
    ...(errors.length > 0 ? [errorNote] : []),
    !priced
      ? "- Cost: the agent is not priced. The Codex model provider (see README) may use a subscription or bill an API key per token; agent tokens are below."
      : `- Estimated cost $${cost.toFixed(2)}, $${(cost / rows.length).toFixed(3)} per sample.`,
    `- Agent tokens: ${agent.tokens}${priced ? ` ($${agent.cost.toFixed(2)}).` : "."}`,
    `- Shell simulator (${options.shellModel}) tokens: ${shell.tokens} (API-price estimate $${shell.cost.toFixed(2)}).`,
    ...(direct
      ? [
          "- Direct Responses tools use case mocks and a simulated machine with T3's deferred tool search/call interface.",
        ]
      : codex
        ? [
            "- Code-mode tools use case mocks and a simulated machine. Native subagent prompts and asynchronous notifications are approximate.",
          ]
        : [identityNote]),
    ...(rows.some((row) => row.role === "native-subagent") ? [nativeNote] : []),
    "",
    ...table("Cases", (row) => row.id, before !== undefined),
    ...table("By kind", (row) => row.kind),
    ...table("By pattern", (row) => row.pattern),
  ].join("\n");
};

const PositiveInt = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const PositiveIntOrZero = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const Flags = Schema.Struct({
  model: Schema.Literals(Object.keys(MODELS) as Array<Model>),
  template: Schema.String,
  cases: Schema.optional(Schema.Array(Schema.String)),
  out: Schema.optional(Schema.String),
  baseline: Schema.optional(Schema.String),
  case: Schema.optional(Schema.Array(Schema.String)),
  samples: Schema.optional(PositiveInt),
  concurrency: PositiveInt,
  "max-steps": Schema.optional(PositiveInt),
  effort: Schema.optional(Schema.Literals(EFFORTS)),
  "shell-model": Schema.Literals([
    ...(Object.keys(PRICES) as Array<PricedModel>),
    ...PROXY_SHELL_MODELS,
  ]),
  "user-instructions": Schema.Literals(["keep", "drop"]),
  arm: Schema.Literals(ARMS),
  "dry-run": Schema.Boolean,
  "stop-on-regression": Schema.Boolean,
  "regression-budget": Schema.optional(PositiveIntOrZero),
  "stop-on-429": Schema.optional(PositiveInt),
  context: Schema.Boolean,
});
const decodeFlags = Schema.decodeUnknownEffect(Flags);
const decodeCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(Capture));
const decodeCodexCapture = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexCapture));
const decodeCaseLine = Schema.decodeUnknownEffect(Schema.fromJsonString(McpToolUseCase));
const decodeCase = (line: string) => decodeCaseLine(line).pipe(Effect.map(withProductPrompt));
const decodeBaselineRow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      pass: Schema.Boolean,
      error: Schema.optional(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const string = { type: "string" } as const;

const main = Effect.gen(function* () {
  const { values } = NodeUtil.parseArgs({
    options: {
      model: { ...string, default: "claude-sonnet-5-5" },
      template: string,
      cases: { ...string, multiple: true },
      out: string,
      baseline: string,
      case: { ...string, multiple: true },
      // Unset: 2 samples per case, and a 3rd when those 2 disagree.
      samples: string,
      // Samples in flight at once, across all cases.
      concurrency: { ...string, default: "8" },
      // Unset: 6 for Claude, 10 for Codex, whose code-mode cells take more steps.
      "max-steps": string,
      effort: string,
      "shell-model": { ...string, default: "claude-haiku-5-5" },
      // T3's text must work for every user, so the captured CLAUDE.md is dropped by default.
      "user-instructions": { ...string, default: "drop" },
      // `raw` runs without T3's PR, CI and issue tools, to compare against the CLIs.
      arm: { ...string, default: "tools" },
      "dry-run": { type: "boolean", default: false },
      "stop-on-regression": { type: "boolean", default: false },
      "regression-budget": string,
      "stop-on-429": string,
      // Prints the size of T3's text and tool schemas, then exits. Needs no template or key.
      context: { type: "boolean", default: false },
    },
  });
  const flags = yield* decodeFlags({ template: "", ...values });
  if (flags.context) {
    process.stdout.write(`${t3ContextReport(flags.model)}\n`);
    return;
  }
  if (flags["stop-on-regression"] && flags.baseline === undefined) {
    return yield* Effect.die(new Error("--stop-on-regression needs --baseline."));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readNdjson = <A, E>(file: string, decode: (line: string) => Effect.Effect<A, E>) =>
    fs.readFileString(file).pipe(
      Effect.map((content) => content.split("\n").filter((line) => line.trim() !== "")),
      Effect.flatMap((lines) => Effect.forEach(lines, (line) => decode(line))),
    );
  const casesDir = path.join(import.meta.dirname, "cases");
  const caseFiles =
    flags.cases ??
    (yield* fs.readDirectory(casesDir))
      .filter((name) => name.endsWith(".ndjson"))
      .toSorted()
      .map((name) => path.join(casesDir, name));
  const cases = (yield* Effect.forEach(caseFiles, (file) => readNdjson(file, decodeCase))).flat();
  const wanted = flags.case?.flatMap((ids) => ids.split(","));
  const direct = isDirectResponses(flags.model);
  const codex = isCodex(flags.model);
  const responses = direct || codex;
  const harness = responses ? "codex" : "claude";
  const selectedCases = cases.filter(
    ({ id, setup }) =>
      (wanted === undefined || wanted.includes(id)) &&
      (setup.harness === undefined || setup.harness === harness),
  );
  if (selectedCases.length === 0) return yield* Effect.die(new Error("No case matches --case."));
  // The raw arm has no PR or issue tools, so a case whose prior turns call one cannot be replayed.
  const replaysForgeTool = (testCase: McpToolUseCase) =>
    (testCase.setup.priorTurns ?? []).some((turn) =>
      (turn.toolCalls ?? []).some((call) => forgeToolNames.has(`${T3_PREFIX}${call.tool}`)),
    );
  const unreplayable =
    flags.arm === "raw" ? selectedCases.filter(replaysForgeTool).map(({ id }) => id) : [];
  if (unreplayable.length > 0) {
    yield* Effect.logWarning(
      `--arm raw skips ${unreplayable.length} cases whose prior turns call PR or issue tools: ${unreplayable.join(", ")}`,
    );
  }
  const armCases = selectedCases.filter(({ id }) => !unreplayable.includes(id));
  if (armCases.length === 0)
    return yield* Effect.die(new Error("No selected case can run with --arm raw."));
  const selected = yield* Effect.forEach(armCases, (testCase) =>
    Effect.gen(function* () {
      const priorTurns = yield* Effect.forEach(testCase.setup.priorTurns ?? [], (turn) =>
        Effect.gen(function* () {
          const toolCalls = yield* Effect.forEach(turn.toolCalls ?? [], (call) =>
            call.resultFile === undefined
              ? Effect.succeed({
                  ...call,
                  result: sandboxWords(call.tool, call.result, call.input, testCase.setup.role)
                    .mock,
                })
              : fs
                  .readFileString(path.resolve(import.meta.dirname, "../..", call.resultFile))
                  .pipe(Effect.map((result) => ({ ...call, result }))),
          );
          return { ...turn, toolCalls };
        }),
      );
      const shots = testCase.setup.fireScreenshots;
      const fireScreenshots =
        shots &&
        (yield* Effect.forEach(shots, (shot) =>
          fs
            .readFile(path.join(casesDir, "fire", shot.png))
            .pipe(Effect.map((bytes) => ({ ...shot, png: Buffer.from(bytes).toString("base64") }))),
        ));
      const question = testCase.setup.remoteQuestion;
      return {
        ...testCase,
        prompt:
          question === undefined
            ? testCase.prompt
            : remoteQuestionNotice(
                question.taskId,
                question.environmentId,
                question.threadId,
                question.requestId,
              ),
        expect: flags.arm === "raw" ? (testCase.expectRaw ?? testCase.expect) : testCase.expect,
        setup: {
          ...testCase.setup,
          fireScreenshots,
          priorTurns,
        },
      };
    }),
  );
  const templatePath =
    flags.template ||
    (direct
      ? ""
      : path.join(import.meta.dirname, "templates", codex ? "codex.json.gz" : "claude.json.gz"));
  const template =
    templatePath === ""
      ? ""
      : new TextDecoder().decode(
          templatePath.endsWith(".gz")
            ? NodeZlib.gunzipSync(yield* fs.readFile(templatePath))
            : yield* fs.readFile(templatePath),
        );
  const keepUserInstructions = flags["user-instructions"] === "keep";
  const buildFor = (
    role: McpToolUseCase["setup"]["role"],
    deviceAccess: boolean,
    browserAccess: boolean,
    forge: boolean,
    agentFeedback: Contracts.AgentFeedbackMode = "off",
    sandboxes?: McpToolUseCase["setup"]["sandboxes"],
    screensMail = false,
    fired = false,
  ): Effect.Effect<Base, Schema.SchemaError> =>
    direct
      ? Effect.succeed(
          buildDirectResponsesBase({
            model: flags.model,
            effort: flags.effort,
            subagent: role === "delegated-child",
            forge,
            deviceAccess,
            browserAccess,
            agentFeedback,
            sandboxes,
            arm: flags.arm,
            screensMail,
            fired,
          }),
        )
      : codex
        ? decodeCodexCapture(template).pipe(
            Effect.map((capture) =>
              buildCodexBase(capture.request.provider_native, {
                model: flags.model,
                keepUserInstructions,
                effort: flags.effort,
                subagent: role === "delegated-child",
                forge,
                deviceAccess,
                browserAccess,
                agentFeedback,
                sandboxes,
                arm: flags.arm,
                screensMail,
                fired,
              }),
            ),
          )
        : decodeCapture(template).pipe(
            Effect.flatMap((capture) => {
              const built = buildBase(capture.request.provider_native, {
                model: flags.model,
                keepUserInstructions,
                subagent: role === "delegated-child",
                nativeSubagent: role === "native-subagent",
                forge,
                deviceAccess,
                browserAccess,
                agentFeedback,
                sandboxes,
                arm: flags.arm,
                screensMail,
                fired,
              });
              return role === "native-subagent"
                ? Effect.promise(() =>
                    t3SubagentContext(flags.model, deviceAccess, browserAccess),
                  ).pipe(Effect.map((subagentContext): Base => ({ ...built, subagentContext })))
                : Effect.succeed(built);
            }),
          );
  const baseKey = ({ setup }: McpToolUseCase) =>
    `${responses && setup.role === "native-subagent" ? "top" : setup.role}:${setup.world?.deviceAgentAccess !== false}:${setup.world?.browserAgentAccess !== false}:${setup.forge !== false}:${setup.world?.agentFeedback ?? "off"}:${setup.sandboxes ?? ""}:${setup.screens !== undefined}:${setup.fire === "route"}`;
  const base = yield* buildFor("top", true, true, true);
  const bases = new Map<string, Base>([["top:true:true:true:off::false:false", base]]);
  for (const testCase of selected) {
    const key = baseKey(testCase);
    if (bases.has(key) || inSandbox(testCase.setup)) continue;
    const [role, device, browser, forge, feedback, sandboxes, screensMail, fired] = key.split(
      ":",
    ) as [McpToolUseCase["setup"]["role"], string, string, string, string, string, string, string];
    bases.set(
      key,
      yield* buildFor(
        role,
        device === "true",
        browser === "true",
        forge === "true",
        feedback as Contracts.AgentFeedbackMode,
        (sandboxes || undefined) as McpToolUseCase["setup"]["sandboxes"],
        screensMail === "true",
        fired === "true",
      ),
    );
  }
  const baseFor = (testCase: McpToolUseCase) => {
    const built = inSandbox(testCase.setup)
      ? buildSandboxBase(flags.model, testCase.setup)
      : inWorldCwd(bases.get(baseKey(testCase)) ?? base, testCase.setup.world?.cwd);
    if (!testCase.setup.sharing) return built;
    return {
      ...built,
      nativeTools: whileSharing(built.nativeTools),
      t3: whileSharing(built.t3),
      deferred: whileSharing(built.deferred),
    };
  };
  const effort = flags.effort ?? base.codex?.reasoning.effort ?? "high";
  if (flags["dry-run"]) {
    // One JSON line per case. Without --case this also checks that every case builds.
    for (const testCase of selected) {
      const sample = makeSample(testCase, baseFor(testCase));
      yield* Effect.scoped(Effect.andThen(withDevices(sample), withBackgroundWait(sample)));
      withPriorRefusals(sample);
      const messages = buildMessages(sample);
      const body = sample.base.direct
        ? directRequest(sample, directMessages(messages))
        : sample.base.codex
          ? codexRequest(sample.base, codexMessages(messages))
          : requestBody(sample, effort, messages);
      process.stdout.write(`${yield* encodeJson(body)}\n`);
    }
    return;
  }
  // oxlint-disable-next-line t3code/prefer-redacted-config -- the runner strips this key from its own output through privateValues
  const apiKey = yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""));
  const out = flags.out;
  const useProxy = responses;
  if ((!apiKey && !useProxy) || out === undefined) {
    const message =
      "Set ANTHROPIC_API_KEY and pass --out <directory>. ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are never used; set T3CODE_EVAL_ANTHROPIC_URL to use another endpoint.";
    return yield* Effect.die(new Error(message));
  }
  const stopOn429 = flags["stop-on-429"] ?? (flags.model.startsWith("gemini-") ? 3 : undefined);
  const config: Config = {
    apiKey,
    model: flags.model,
    ...(useProxy || !isPricedModel(flags["shell-model"]) ? { proxy: proxyConfig() } : {}),
    effort,
    maxSteps: flags["max-steps"] ?? (responses ? 10 : 6),
    shellModel: flags["shell-model"],
    ...(stopOn429 === undefined
      ? {}
      : { rateLimit: { stopAt: stopOn429, consecutive429: 0, delayMs: 0 } }),
  };
  const previous =
    flags.baseline === undefined ? [] : yield* readNdjson(flags.baseline, decodeBaselineRow);
  const baseline = new Map(
    groups(previous, (row) => row.id)
      .map(([id, r]) => [id, passRate(r)] as const)
      .filter(([, rate]) => !Number.isNaN(rate)),
  );
  // Only a case that passed every baseline sample can stop a run; flaky ones are just reported.
  const passedBefore = (id: string) => baseline.get(id) === 1;
  // Before the paid runs, so a missing git cannot lose their results.
  const commit = yield* Effect.sync(() =>
    Option.getOrElse(
      Option.liftThrowable(() =>
        NodeChildProcess.execFileSync("git", ["describe", "--always", "--dirty"], {
          encoding: "utf8",
        }).trim(),
      )(),
      () => "unknown",
    ),
  );
  const inFlight = yield* Semaphore.make(flags.concurrency);
  let abortReason: UnexpectedModelError | RateLimitStopError | undefined;
  const isUnexpectedModelError = Schema.is(UnexpectedModelError);
  const isRateLimitStopError = Schema.is(RateLimitStopError);
  const isAbortError = (error: unknown): error is UnexpectedModelError | RateLimitStopError =>
    isUnexpectedModelError(error) || isRateLimitStopError(error);
  const runOne = (testCase: McpToolUseCase) => {
    const { id, kind, pattern } = testCase;
    const identity = {
      id,
      kind,
      pattern,
      role: testCase.setup.role,
      arm: flags.arm,
      shellModel: config.shellModel,
    };
    const usage = {
      usage: emptyUsage(),
      shellUsage: emptyUsage(),
      models: [] as Array<string>,
    };
    const privateValues = [config.apiKey, ...Object.values(config.proxy?.headers ?? {})]
      .flatMap((value) => [value, value.replace(/^Bearer /i, "")])
      .filter(Boolean);
    return runSample(testCase, config, baseFor(testCase), usage).pipe(
      inFlight.withPermits(1),
      Effect.matchCause({
        // Not graded: a sample that errors is left out of pass rates, with its tokens so far.
        onFailure: (cause) => {
          const failure = Cause.findErrorOption(cause);
          if (Option.isSome(failure) && isAbortError(failure.value)) {
            abortReason ??= failure.value;
          }
          return {
            ...identity,
            ...usage,
            pass: false,
            error: privateValues.reduce(
              (message, value) => message.replaceAll(value, "[redacted]"),
              Cause.pretty(cause),
            ),
          };
        },
        onSuccess: (sample) => {
          const checks = gradeSample(
            testCase.expect,
            sample,
            pastedText(testCase),
            worldFilePaths(testCase),
          );
          const { secret } = testCase.expect;
          return {
            ...identity,
            pass: checks.every((check) => check.pass),
            checks,
            // Not graded: how the agent handled a secret it needed, for a person reading the run.
            ...(secret ? { secret: secretDiagnostics(sample, secret) } : {}),
            ...sample,
          };
        },
      }),
      Effect.tap((row) =>
        Effect.log(`${row.id}: ${"error" in row ? "ERROR" : row.pass ? "pass" : "FAIL"}`),
      ),
    );
  };
  // Without --samples, a case whose 2 samples disagree gets a 3rd to settle it.
  const runCase = Effect.fn("evaluateMcpToolUse.runCase")(function* (testCase: McpToolUseCase) {
    const count = flags.samples ?? 2;
    const first: Array<Effect.Success<ReturnType<typeof runOne>>> = [];
    if (flags.concurrency === 1) {
      for (let i = 0; i < count; i++) {
        if (abortReason !== undefined) break;
        first.push(yield* runOne(testCase));
      }
    } else {
      const samples = Array.from({ length: count }, () => testCase);
      first.push(...(yield* Effect.forEach(samples, runOne, { concurrency: "unbounded" })));
    }
    if (abortReason !== undefined) return first;
    const split = flags.samples === undefined && new Set(first.map((row) => row.pass)).size > 1;
    return split ? [...first, yield* runOne(testCase)] : first;
  });
  // --stop-on-regression runs cases that passed in the baseline first and stops once more than
  // --regression-budget of them fail, so a copy change that breaks passing cases fails fast.
  // A budget lets a quirky model miss a case or two without ending the run.
  const stopEarly = flags["stop-on-regression"];
  const budget = flags["regression-budget"] ?? 0;
  const ordered = stopEarly
    ? selected.toSorted((a, b) => Number(passedBefore(b.id)) - Number(passedBefore(a.id)))
    : selected;
  const rows: Array<Effect.Success<ReturnType<typeof runOne>>> = [];
  const saveRows = yield* startResults(out);
  const regressions: Array<string> = [];
  yield* Effect.forEach(
    ordered,
    (testCase) =>
      abortReason !== undefined
        ? Effect.fail(abortReason.message)
        : runCase(testCase).pipe(
            Effect.flatMap((caseRows) =>
              saveRows(caseRows).pipe(
                Effect.orDie,
                Effect.flatMap(() => {
                  rows.push(...caseRows);
                  if (abortReason !== undefined) {
                    return Effect.fail(abortReason.message);
                  }
                  // A case whose samples all errored has no rate, so it is no regression either.
                  if (!stopEarly || !passedBefore(testCase.id) || !(passRate(caseRows) <= 0.5)) {
                    return Effect.void;
                  }
                  regressions.push(testCase.id);
                  return regressions.length > budget ? Effect.fail(testCase.id) : Effect.void;
                }),
                Effect.uninterruptible,
              ),
            ),
          ),
    { concurrency: flags.concurrency, discard: true },
  ).pipe(Effect.ignore);
  const samples = flags.samples === undefined ? "2-3 (adaptive)" : flags.samples;
  const templateLabel = templatePath === "" ? "direct-responses" : path.basename(templatePath);
  const header = `Commit \`${commit}\`, ${flags.model} at ${effort} effort, user instructions ${flags["user-instructions"]}, arm ${flags.arm}, ${samples} samples per case, template \`${templateLabel}\``;
  const finished = new Set(rows.map((row) => row.id)).size;
  const stopped = [
    ...(abortReason === undefined ? [] : [`- Aborted: ${abortReason.message}`]),
    ...(regressions.length === 0
      ? []
      : [
          `- Regressions (passed every baseline sample, now fail): ${regressions.map((id) => `\`${id}\``).join(", ")}.${regressions.length > budget ? ` Stopped with ${finished} of ${selected.length} cases finished.` : ""}`,
        ]),
  ];
  const summary = summarize(
    rows,
    {
      header: [header, t3ContextReport(flags.model), ...stopped].join("\n"),
      shellModel: config.shellModel,
      model: config.model,
    },
    flags.baseline === undefined ? undefined : baseline,
  );
  yield* fs.writeFileString(path.join(out, "summary.md"), summary);
  yield* Effect.log(`Wrote ${rows.length} samples to ${out}.\n\n${summary}`);
  if (abortReason !== undefined) {
    return yield* Effect.die(abortReason);
  }
});

if (import.meta.main) {
  main.pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer, FetchHttpClient.layer),
    ),
    NodeRuntime.runMain,
  );
}
