import {
  CommandId,
  MessageId,
  ThreadId,
  type ChatAttachment,
  type ComputeStartAccess,
  type ModelSelection,
  type OrchestrationMessageContext,
  type ProjectId,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  type StartThreadTurnInput,
  deriveThreadTitleSeed,
  threadTitleTextFromPrompt,
} from "@t3tools/client-runtime/operations";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";
import { mSource, msg, plural, part } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import type { UploadedMobileAttachment } from "./attachmentUpload";

export interface ProjectThreadStartTurnSpec extends Pick<
  StartThreadTurnInput,
  "signingFingerprint" | "answers" | "attachmentHashes"
> {
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly threadId: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly createdAt: string;
  readonly text: string;
  readonly titleText?: string;
  readonly context?: OrchestrationMessageContext;
  readonly uploadedAttachments: ReadonlyArray<UploadedMobileAttachment | ChatAttachment>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
  /** Where the thread runs; absent leaves it to the server. */
  readonly place?: "sandbox" | "machine";
  /** The run whose files and skills a sandbox starts with. Goes with the local mode. */
  readonly fromRun?: { readonly threadId: ThreadId; readonly runId: RunId };
  /** A sandbox takes the checkout's uncommitted changes along. */
  readonly uncommitted?: boolean;
  /** Tracked repositories a new worktree takes, by path; absent leaves the choice to the server. */
  readonly worktreeRepositories?: ReadonlyArray<string>;
  readonly machineAccess?: ComputeStartAccess;
}

export function buildProjectThreadStartTurnInput(
  spec: ProjectThreadStartTurnSpec,
  resolve: MessageResolver = mSource,
) {
  const title = deriveThreadTitleSeed(
    { text: spec.titleText ?? spec.text, attachments: spec.uploadedAttachments },
    resolve,
  );
  const isWorktree = spec.workspaceMode === "worktree";
  return {
    commandId: CommandId.make(spec.commandId),
    projectId: spec.projectId,
    ...(spec.signingFingerprint !== undefined
      ? { signingFingerprint: spec.signingFingerprint }
      : {}),
    ...(spec.answers !== undefined ? { answers: spec.answers } : {}),
    ...(spec.attachmentHashes !== undefined ? { attachmentHashes: spec.attachmentHashes } : {}),
    creationSource: "mobile" as const,
    threadId: ThreadId.make(spec.threadId),
    message: {
      messageId: MessageId.make(spec.messageId),
      role: "user" as const,
      text: spec.text,
      ...(spec.context ? { context: spec.context } : {}),
      attachments: spec.uploadedAttachments,
    },
    modelSelection: spec.modelSelection,
    titleSeed: title,
    runtimeMode: spec.runtimeMode,
    interactionMode: spec.interactionMode,
    bootstrap: {
      createThread: {
        projectId: spec.projectId,
        title,
        modelSelection: spec.modelSelection,
        runtimeMode: spec.runtimeMode,
        interactionMode: spec.interactionMode,
        branch: spec.branch,
        worktreePath: isWorktree ? null : spec.worktreePath,
        ...(spec.place === undefined ? {} : { place: spec.place }),
        ...(spec.fromRun === undefined
          ? {}
          : { fromRun: { threadId: spec.fromRun.threadId, runId: spec.fromRun.runId } }),
        ...(spec.machineAccess === undefined ? {} : { machineAccess: spec.machineAccess }),
        createdAt: spec.createdAt,
      },
      ...(isWorktree
        ? {
            prepareWorktree: {
              projectCwd: spec.projectCwd,
              // The launch needs a base ref; the server ignores it for a plain project folder.
              baseBranch: spec.branch ?? "HEAD",
              ...(spec.startFromOrigin ? { startFromOrigin: true } : {}),
              ...(spec.uncommitted ? { uncommitted: true } : {}),
              ...(spec.worktreeRepositories === undefined
                ? {}
                : { repositories: spec.worktreeRepositories.map((path) => ({ path })) }),
            },
            runSetupScript: true,
          }
        : {}),
    },
    createdAt: spec.createdAt,
  };
}

export function deriveThreadTitleFromPrompt(
  value: string,
  resolve: MessageResolver = mSource,
): string {
  const title = threadTitleTextFromPrompt(value, resolve) || resolve(msg("New thread"));
  if (title.length <= 72) return title;
  const characters = Array.from(title.slice(0, 71));
  const cut = Array.from(title.slice(0, splitsSurrogatePair(title, 69) ? 68 : 69)).length;
  const end = graphemeCutIndex(characters, cut);
  return `${trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "")}...`;
}

/** Titles a new task the server has not created yet; one with only attachments shows their count. */
export function deriveUnsentThreadTitle(
  input: { readonly text: string; readonly attachments: ReadonlyArray<unknown> },
  resolve: MessageResolver = mSource,
): string {
  if (input.text.trim().length > 0 || input.attachments.length === 0) {
    return deriveThreadTitleFromPrompt(input.text, resolve);
  }
  return resolve(
    msg`${plural(
      { count: input.attachments.length },
      {
        one: part`${{ count: input.attachments.length }} attachment`,
        other: part`${{ count: input.attachments.length }} attachments`,
      },
    )}`,
  );
}
