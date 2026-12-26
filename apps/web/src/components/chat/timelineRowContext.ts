import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import type { DraftId } from "../../composerDraftStore";
import type { SendReviewComments } from "../diffs/useReviewCommentDrafts";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/models";
import type {
  ComputeStartPlace,
  ProviderApprovalDecision,
  ResponseContextRecord,
  RuntimeRequestId,
  WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import {
  type EnvironmentId,
  type MessageId,
  type MessageRef,
  type OrchestrationV2TurnItem,
  type RunAttemptId,
  type ScopedThreadRef,
  type RunId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type { AsyncResult, Atom } from "effect/reactivity";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import { createContext, type MouseEvent, type ReactNode } from "react";
import { type LegendListRef } from "@legendapp/list/react";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import type { PendingApproval } from "../../session-logic";
import { type ChatFileAttachment } from "../../types";
import { type ExpandedImageItem, ExpandedImagePreview } from "./ExpandedImagePreview";
import { type AssistantCitationTarget } from "./AssistantCitationSource";
import { type MessagesTimelineRow, type WorkGroupScrollAnchor } from "./MessagesTimeline.logic";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import type { TurnItemDetailSource } from "../../state/queries";
import { type HandoffTimelineRun } from "./V2LifecycleRow";
import type { PendingRequestSigningFailure } from "./usePendingThreadRequests";

/** `edit` drops the prompt into the composer; `keep` keeps it and its reply. */
export type TimelineRevertMode = "edit" | "keep";

/**
 * Where an expanded row reads an item's detail and a command's output. The owner's rows read them
 * from the environment; the guest page reads them through its own routes.
 */
export interface TurnItemSource {
  readonly detail: TurnItemDetailSource;
  /** Unset where output does not stream: a command row then shows the output its detail holds. */
  readonly commandOutput?: (target: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Atom.Atom<AsyncResult.AsyncResult<CommandOutputView, unknown>>;
}

export interface TimelineRowSharedState {
  pendingApprovals: ReadonlyMap<RuntimeRequestId, PendingApproval>;
  respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  signingFailures?: Readonly<Record<string, PendingRequestSigningFailure>> | undefined;
  canOperateThread: boolean;
  onRespondToApproval:
    | ((requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => Promise<unknown>)
    | undefined;
  citationRequest: AssistantCitationTarget | null;
  /** Absent hides "Reply", as in the guest view. */
  onReplyToResponse: ((response: ResponseContextRecord) => boolean) | undefined;
  listRef: React.RefObject<LegendListRef | null>;
  timestampFormat: TimestampFormat;
  routeThreadKey: string;
  threadRef: ScopedThreadRef | null;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  workspaceRoot: string | undefined;
  /** Bare commands on this host run in cmd or PowerShell. */
  windowsHost?: boolean;
  skills: ReadonlyArray<ProviderMentionSkill>;
  runs: ReadonlyArray<HandoffTimelineRun>;
  /** Ended sandbox runs whose details this person may open. */
  detailRuns: ReadonlyMap<RunId, string>;
  activeThreadEnvironmentId: EnvironmentId;
  onRevertToTurnCount: (
    targetTurnCount: number,
    messageId: MessageId,
    mode: TimelineRevertMode,
  ) => void;
  /** Absent hides "Reply", as in the guest view. */
  onReplyToMessage: ((messageId: MessageId) => void) | undefined;
  onUseArtifactTemplate: (template: CodexArtifactTemplate) => void;
  onSendAppMessage: ((text: string) => Promise<void>) | undefined;
  onAppFullscreenChange: (rowId: string, fullscreen: boolean) => void;
  onRunShellCommand: ((command: string) => void) | undefined;
  findActive: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  displayThreadKey?: string;
  onOpenToolDiff: ((target: ToolCallDiffTarget) => void) | undefined;
  /** Unset where there is no diff to open, so the timeline shows no "Open diff" button. */
  onOpenTurnDiff: ((runId: RunId, filePath?: string) => void) | undefined;
  /**
   * Draws a published HTML visual. Unset, the row loads it from the environment; the guest page
   * loads it through its own route.
   */
  renderHtmlRender: ((row: Extract<TimelineRow, { kind: "html-render" }>) => ReactNode) | undefined;
  /** False where no machine is reachable, as for a guest: machine cards stay snapshots. */
  liveMachineCards: boolean;
  /** Unset, expanded rows read detail and command output from the environment. */
  turnItemSource: TurnItemSource | undefined;
  /** Where a reply to a review note goes. Unset where the viewer cannot reply, as a guest. */
  reviewNoteReplies:
    | {
        readonly draftTarget: ScopedThreadRef | DraftId;
        readonly onSend: SendReviewComments | undefined;
      }
    | undefined;
  subagentRequests?: ReadonlyMap<ThreadId, "approval" | "user_input"> | undefined;
  onOpenThread: (
    threadId: OrchestrationV2TurnItem["threadId"],
    environmentId?: EnvironmentId,
    /** How the click asked to open a subagent or side chat; a plain click when absent. */
    intent?: SideThreadOpenIntent,
  ) => void;
  /** Opens the thread holding `ref` and scrolls to `ref.messageId`. */
  onOpenMessageRef?: ((ref: MessageRef) => void) | undefined;
  workflowOpening: WorkflowOpening | null;
  /** Absent hides "Fork from this response", as in the guest view. */
  onForkFromRun:
    | ((input: { readonly sourceThreadId: ThreadId; readonly runId: RunId }) => Promise<void>)
    | undefined;
  onToggleTurnFold: (runId: RunId) => void;
  onToggleAttemptFold: (attemptId: RunAttemptId) => void;
  onFileOpen: (attachment: ChatFileAttachment) => void;
  onFileDownload: (attachment: ChatFileAttachment) => void;
  openPullRequest: (event: MouseEvent<HTMLElement>, url: string) => void;
  onToggleWorkGroup: (groupId: string, anchorKey: string) => void;
  onToggleWorkEntry: (anchorKey: string) => void;
  onCancelWorktreeSetup: (() => void) | null;
  retryableWorkspacePreparationRunIds: ReadonlySet<RunId>;
  onRetryWorkspacePreparation: ((runId: RunId) => void) | null;
  onWorktreeSetupWorkLocally: (() => void) | null;
  /** Makes the thread's sandbox again, or starts on the machine instead. */
  onStartAgain: ((place?: ComputeStartPlace) => void) | null;
  onOpenWorktreeSetupTerminal: ((terminalId: string) => void) | null;
  workGroupViewState: WorkGroupViewState;
}

export interface TimelineRowActivityState {
  isWorking: boolean;
  isCompacting: boolean;
  isRevertingCheckpoint: boolean;
  awaitingUser: boolean;
  isPreparingWorktree: boolean;
  /** What is prepared is a sandbox. */
  sandboxed: boolean;
  providerStartingLabel: string | null;
  providerStarting: NonNullable<ThreadRunSummary["providerStarting"]> | null;
  latestRunId: RunId | null;
  backgroundWorktreeSetup: WorktreeSetupSnapshot | null;
  liveAnswerPreview: string | null;
}

export const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);

export const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);

export interface WorkGroupViewState {
  scrollPositions: Map<string, WorkGroupScrollAnchor>;
  expandedEntries: Set<string>;
}

/** One image the group's agent viewed; `item` is null until its URL resolves. */
export interface WorkGroupViewedImage {
  readonly path: string;
  readonly item: ExpandedImageItem | null;
}

export const WorkGroupViewCtx = createContext<{
  state: WorkGroupViewState;
  viewedImages: ReadonlyArray<WorkGroupViewedImage>;
  onToggleEntry: () => void;
} | null>(null);

export type TimelineWorkEntry = Extract<
  MessagesTimelineRow,
  { kind: "work" }
>["groupedEntries"][number];

export type TimelineRow = MessagesTimelineRow;
