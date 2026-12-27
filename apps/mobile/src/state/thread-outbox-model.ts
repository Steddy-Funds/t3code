import { type M, msg } from "gt-react-native";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { DraftFromRun } from "@t3tools/client-runtime/state/compute-run";
import {
  CommandId,
  ComposerAction,
  ComputeStartAccess,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  SignedAnswerRef,
  ThreadId,
  ReaderClock,
  ThreadQuickActions,
  type ModelSelection as ModelSelectionType,
  type ProjectId as ProjectIdType,
  type ProviderInteractionMode as ProviderInteractionModeType,
  type RuntimeMode as RuntimeModeType,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  shouldRetryThreadOutboxDelivery,
  type ThreadOutboxDeliveryAction,
} from "@t3tools/client-runtime/state/thread-outbox";
import * as Schema from "effect/Schema";
import { normalizeQueuedCodexEffort } from "@t3tools/shared/model";
import { quickActionMessage, quickActionMessageForClick } from "@t3tools/shared/quickActions";
import { captureSignedAnswers, type AnswerableMessage } from "@t3tools/client-runtime/operations";
import type { SigningSendState } from "@t3tools/client-runtime/signed-message-ui";

export {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
  type ThreadOutboxDeliveryAction,
} from "@t3tools/client-runtime/state/thread-outbox";

import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import { withImplicitFastModeSelection } from "../lib/providerOptions";
import type { QuickActionReading } from "@t3tools/client-runtime/state/quick-actions";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { scopedThreadKey } from "../lib/scopedEntities";

// v4 file-backed writes require native baselines with embedded readers and storage guards.
const THREAD_OUTBOX_SCHEMA_VERSION = 4;

const QueuedThreadCreationSchema = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  workspaceMode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  place: Schema.optional(Schema.Literals(["sandbox", "machine"])),
  fromRun: Schema.optional(DraftFromRun),
  uncommitted: Schema.optional(Schema.Boolean),
  pullRequestReference: Schema.optional(Schema.String),
  repositories: Schema.optional(Schema.Array(Schema.String)),
  startsFromRepositoryDefaults: Schema.optional(Schema.Boolean),
  machineAccess: Schema.optional(ComputeStartAccess),
});

export const QueuedThreadMessageSchema = Schema.Struct({
  schemaVersion: Schema.Literals([1, 2, 3, THREAD_OUTBOX_SCHEMA_VERSION]),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  projectId: Schema.optional(ProjectId),
  signingFingerprint: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9A-F]{40}$/))),
  answers: Schema.optional(Schema.Array(SignedAnswerRef)),
  restoreToDraft: Schema.optional(Schema.Boolean),
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(DraftComposerAttachmentSchema),
  modelSelection: Schema.optional(ModelSelection),
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  freshContext: Schema.optional(Schema.Boolean),
  quickAction: Schema.optional(
    Schema.Struct({
      offer: ThreadQuickActions,
      action: ComposerAction,
      clock: Schema.optional(ReaderClock),
      reading: Schema.Struct({ readAt: Schema.String, timeZone: Schema.String }),
    }),
  ),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  creation: Schema.optional(QueuedThreadCreationSchema),
  createdAt: IsoDateTime,
});

const decodeStoredQueuedThreadMessage = Schema.decodeUnknownSync(QueuedThreadMessageSchema);
const encodeStoredQueuedThreadMessage = Schema.encodeUnknownSync(QueuedThreadMessageSchema);

export interface QueuedThreadCreation {
  readonly projectId: ProjectIdType;
  readonly projectTitle?: string;
  readonly projectCwd?: string;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin?: boolean;
  /** Where the thread runs; absent leaves it to the server. */
  readonly place?: "sandbox" | "machine";
  /** The sandbox run whose files and skills the thread starts with. */
  readonly fromRun?: DraftFromRun;
  /** A sandbox takes the checkout's uncommitted changes along. */
  readonly uncommitted?: boolean;
  readonly pullRequestReference?: string;
  /** Tracked repositories the new worktree takes, by path; absent leaves the choice to the server. */
  readonly repositories?: ReadonlyArray<string>;
  /** The project folder is no Git repository, so a new worktree needs no base branch. */
  readonly startsFromRepositoryDefaults?: boolean;
  /** The machine a person gives the thread; its time counts from the start, not from the tap. */
  readonly machineAccess?: ComputeStartAccess;
}

export interface QueuedQuickAction {
  readonly offer: ThreadQuickActions;
  readonly action: ComposerAction;
  readonly clock?: ReaderClock | undefined;
  readonly reading: QuickActionReading;
}

export interface QueuedThreadMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly text: string;
  readonly projectId?: ProjectId;
  readonly signingFingerprint?: string;
  readonly answers?: ReadonlyArray<SignedAnswerRef>;
  readonly restoreToDraft?: boolean;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly modelSelection?: ModelSelectionType;
  readonly runtimeMode?: RuntimeModeType;
  readonly interactionMode?: ProviderInteractionModeType;
  /** Captured at enqueue because draining may occur long after the tap. */
  readonly dispatchMode?: ComposerDispatchMode;
  /** Sends "When you return"'s `/compact` ahead of the message, which queues behind it. */
  readonly compactBeforeSend?: boolean;
  /** Starts a new provider session (`/clear`). */
  readonly freshContext?: boolean;
  readonly quickAction?: QueuedQuickAction;
  readonly creation?: QueuedThreadCreation;
  readonly createdAt: string;
}

export function captureSubmissionSigning(
  signing: Exclude<SigningSendState, { status: "blocked" }>,
  projectId: ProjectId,
  submission: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly quickAction?: QueuedQuickAction | undefined;
  },
  messages?: ReadonlyArray<AnswerableMessage>,
) {
  const { quickAction } = submission;
  const content = quickAction
    ? (quickActionMessageForClick({
        ...quickAction.reading,
        offer: quickAction.offer,
        actionId: quickAction.action.id,
        clock: quickAction.clock,
        typed: submission.text,
        context: submission.context,
      }) ?? submission)
    : submission;
  const answers = captureSignedAnswers(messages)(content.context, content.text);
  return {
    projectId,
    ...(signing.status === "unsigned" ? {} : { signingFingerprint: signing.signingFingerprint }),
    ...(answers ? { answers } : {}),
  };
}

export const sentMessageContent = (
  message: QueuedThreadMessage,
): Pick<QueuedThreadMessage, "text" | "context"> =>
  message.quickAction === undefined
    ? message
    : quickActionMessage(message.quickAction.action, message.text, message.context, {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(message.quickAction.clock && { clock: message.quickAction.clock }),
      });

export interface ThreadSettingsSnapshot {
  readonly modelSelection: ModelSelectionType;
  readonly runtimeMode: RuntimeModeType;
  readonly interactionMode: ProviderInteractionModeType;
}

// Providers without a Build/Plan toggle always run in build mode.
function resolveProviderInteractionMode(
  provider: Pick<ServerProvider, "showInteractionModeToggle"> | undefined,
  interactionMode: ProviderInteractionModeType,
): ProviderInteractionModeType {
  return provider?.showInteractionModeToggle === false
    ? DEFAULT_PROVIDER_INTERACTION_MODE
    : interactionMode;
}

export function resolveQueuedThreadSettings(
  message: QueuedThreadMessage,
  thread: ThreadSettingsSnapshot,
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "showInteractionModeToggle"> & {
      readonly driver?: ServerProvider["driver"];
      readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
    }
  > = [],
): ThreadSettingsSnapshot {
  const selection = message.modelSelection ?? thread.modelSelection;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return {
    modelSelection:
      provider?.driver === "codex"
        ? normalizeQueuedCodexEffort(
            selection,
            provider.models.find((model) => model.slug === selection.model)?.capabilities,
          )
        : withImplicitFastModeSelection(selection, providers),
    runtimeMode: message.runtimeMode ?? thread.runtimeMode,
    interactionMode: resolveProviderInteractionMode(
      provider,
      message.interactionMode ?? thread.interactionMode,
    ),
  };
}

export function modelSelectionsEqual(left: ModelSelectionType, right: ModelSelectionType): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.model === right.model &&
    JSON.stringify(left.options ?? null) === JSON.stringify(right.options ?? null)
  );
}

export function encodeQueuedThreadMessage(message: QueuedThreadMessage): unknown {
  return encodeStoredQueuedThreadMessage({
    schemaVersion: THREAD_OUTBOX_SCHEMA_VERSION,
    ...message,
  });
}

export function decodeQueuedThreadMessage(value: unknown): QueuedThreadMessage {
  const { schemaVersion: _, ...message } = decodeStoredQueuedThreadMessage(value);
  return message;
}

export function groupQueuedThreadMessages(
  messages: ReadonlyArray<QueuedThreadMessage>,
): Record<string, ReadonlyArray<QueuedThreadMessage>> {
  const deduplicated = new Map<MessageId, QueuedThreadMessage>();
  for (const message of messages) {
    deduplicated.set(message.messageId, message);
  }

  const grouped: Record<string, Array<QueuedThreadMessage>> = {};
  for (const message of deduplicated.values()) {
    const threadKey = scopedThreadKey(message.environmentId, message.threadId);
    (grouped[threadKey] ??= []).push(message);
  }
  for (const queue of Object.values(grouped)) {
    queue.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
  return grouped;
}

export function flattenQueuedThreadMessages(
  queues: Record<string, ReadonlyArray<QueuedThreadMessage>>,
): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(queues).flat();
}

export type ThreadOutboxDispatchStep =
  | { readonly step: "wait" }
  | { readonly step: "remove" }
  | { readonly step: "retry" }
  | { readonly step: "restore"; readonly reason: (m: M) => string }
  | { readonly step: "send" };

export function resolveThreadOutboxDispatchStep(input: {
  readonly deliveryAction: ThreadOutboxDeliveryAction;
  readonly fileAttachments: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>;
  readonly serverConfig: { readonly maxFileUploadBytes: number | undefined } | null;
}): ThreadOutboxDispatchStep {
  if (input.deliveryAction !== "send") {
    return { step: input.deliveryAction };
  }
  if (input.serverConfig === null) {
    return { step: "retry" };
  }
  if (input.fileAttachments.length === 0) {
    return { step: "send" };
  }
  const maxBytes = input.serverConfig.maxFileUploadBytes;
  if (maxBytes === undefined) {
    return {
      step: "restore",
      reason: (m) => m(msg("This server does not support file attachments.")),
    };
  }
  const effectiveMaxBytes = clampFileAttachmentUploadBytes(maxBytes);
  const oversized = input.fileAttachments.find(
    (attachment) => attachment.sizeBytes > effectiveMaxBytes,
  );
  return oversized
    ? {
        step: "restore",
        reason: (m) => fileAttachmentTooLargeMessage(oversized.name, effectiveMaxBytes, m),
      }
    : { step: "send" };
}

export function isQueuedThreadCreationSendable(message: QueuedThreadMessage): boolean {
  if (!message.creation) {
    return false;
  }
  const hasContent = message.text.trim().length > 0 || message.attachments.length > 0;
  if (!hasContent || message.modelSelection === undefined) {
    return false;
  }
  return (
    message.creation.workspaceMode !== "worktree" ||
    Boolean(message.creation.branch) ||
    message.creation.startsFromRepositoryDefaults === true
  );
}

export type ThreadOutboxCommandStage = "settings-sync" | "start-turn";
export type ThreadOutboxFailureAction = "retry" | "restore";

export function resolveThreadOutboxFailureAction(input: {
  readonly stage: ThreadOutboxCommandStage;
  readonly error: unknown;
  readonly interrupted: boolean;
}): ThreadOutboxFailureAction {
  // A rejected command ID is answered from its stored receipt, so only transport failures can heal.
  return input.interrupted || shouldRetryThreadOutboxDelivery(input.error) ? "retry" : "restore";
}

export type AcknowledgedThreadMessage = QueuedThreadMessage & {
  /** The server sequence that committed the message; older servers do not report it. */
  readonly sequence?: number;
};
