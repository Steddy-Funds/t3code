import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import {
  approvalMessageId,
  approvalRequestAnswerValue,
  asyncAnswerMessageId,
  composeUserInputAnswerText,
  computeUserInputAnswerContextSha256,
  formatApprovalSignedText,
  userInputRequestAnswerValue,
} from "@t3tools/shared/questionAnswers";
import type { composeSignedMailReply } from "@t3tools/shared/mailReplySignedText";
import { signedFilesMatch } from "@t3tools/shared/signatureVerify";
import { computeContextSha256 } from "@t3tools/shared/signedText";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AuthProvidersManageScope,
  IdentityError,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  MessageId,
  ThreadId,
  messageStanding,
  type ChatAttachment,
  CommandId,
  type ComposerContextRecord,
  type OrchestrationV2ConversationMessage,
  type MessageSignature,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type QuoteRequest,
  type Sha256Hex,
  type SignedFileRef,
  type SignedMessageSubmission,
  SignedOnlyRejection,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Stream from "effect/Stream";
import * as Overrides from "../identity/Overrides.ts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { extractedTextPath } from "../attachmentPaths.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as AcceptedReplacement from "./AcceptedReplacement.ts";
import * as EventSink from "./EventSink.ts";
import * as QuoteResolver from "../identity/QuoteResolver.ts";
import * as SignatureCheck from "../identity/SignatureCheck.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import { isSentByUser, type MessageDispatchCommand } from "./QuickActions.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export class SignedOnlyRejectionError extends Schema.TaggedError<SignedOnlyRejectionError>()(
  "SignedOnlyRejectionError",
  {
    signedOnly: SignedOnlyRejection,
  },
) {
  override get message(): string {
    switch (this.signedOnly.reason) {
      case "unsigned":
        return "This environment requires signed messages.";
      case "unknown_key":
        return "This message was signed with a key not in this environment's roster.";
      case "bad_signature":
        return `This message's signature did not verify (${this.signedOnly.problem}).`;
    }
  }
}

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "OrchestratorSteerBlockedByQuestionError":
    case "OrchestratorQuickActionNotOfferedError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

function requiresSignedPersonForMessageDispatch(command: MessageDispatchCommand): boolean {
  return (
    isSentByUser(command) &&
    command.senderThreadId === undefined &&
    command.linkedSender === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.pauseContinuation === undefined
  );
}

function requiresSignedPersonForLaunch(input: ThreadLaunch.ThreadLaunchInput): boolean {
  return (
    input.initialMessage !== undefined &&
    input.createdBy === "user" &&
    input.initialMessage.scheduledTaskId === undefined &&
    input.initialMessage.senderThreadId === undefined &&
    input.initialMessage.linkedSender === undefined
  );
}

const readLocalEnvironmentId = ServerEnvironment.ServerEnvironmentIdentity.pipe(
  Effect.flatMap((identity) => identity.getEnvironmentId),
);

const resolveQuoteChips = Effect.fn("ThreadMessageIntake.resolveQuoteChips")(function* (
  context: OrchestrationMessageContext | undefined,
  threadId: ThreadId | undefined,
) {
  if (context === undefined) return undefined;
  const unresolvedIndices: number[] = [];
  const requests: QuoteRequest[] = [];
  for (const [index, record] of context.records.entries()) {
    if (record.kind === "quote" && "request" in record && record.quote === undefined) {
      unresolvedIndices.push(index);
      requests.push(record.request);
    }
  }
  if (requests.length === 0) return context;
  const maybeResolver = yield* Effect.serviceOption(QuoteResolver.QuoteResolver);
  if (Option.isNone(maybeResolver)) return context;
  const environmentId = yield* readLocalEnvironmentId;
  const resolved = yield* maybeResolver.value
    .fromRequests(
      {
        environmentId,
        ...(threadId === undefined ? {} : { threadId }),
      },
      requests,
    )
    .pipe(
      Effect.catchIf(
        (error) => error._tag === "OrchestratorMcpFailure" && error.code === "capability_denied",
        () => Effect.succeed(null),
      ),
    );
  if (resolved === null) return context;
  const nextRecords: ComposerContextRecord[] = [...context.records];
  for (const [offset, recordIndex] of unresolvedIndices.entries()) {
    const original = nextRecords[recordIndex];
    const resolvedRecord = resolved[offset];
    if (
      original !== undefined &&
      original.kind === "quote" &&
      "request" in original &&
      resolvedRecord?.quote !== undefined
    ) {
      nextRecords[recordIndex] = {
        version: original.version,
        contextId: original.contextId,
        label: original.label,
        kind: "quote",
        request: original.request,
        quote: resolvedRecord.quote,
      };
    }
  }
  return { ...context, records: nextRecords };
});

const hashClaimedAttachments = Effect.fn("ThreadMessageIntake.hashClaimedAttachments")(function* (
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const crypto = yield* Digest.Digest;
  const files: SignedFileRef[] = [];
  const hashes = new Map<string, Sha256Hex>();
  for (const attachment of attachments) {
    const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
    if (path === null) continue;
    const bytes = yield* fileSystem.readFile(path).pipe(Effect.option);
    if (Option.isNone(bytes)) continue;
    const hash = Hex.encode(yield* crypto.digest(Digest.sha256, bytes.value).pipe(Effect.orDie));
    files.push({ sha256: hash, name: attachment.name });
    hashes.set(attachment.id, hash);
  }
  return { files, hashes };
});

export type MailReplySignatureExpectation = ReturnType<typeof composeSignedMailReply> & {
  readonly attachments?: ReadonlyArray<ChatAttachment>;
};

export function mailReplyProblem(
  { kind, contextSha256, answers, files, overrides, sent }: SignedMessageSubmission["statement"],
  expected: MailReplySignatureExpectation,
) {
  if (kind !== "mail-reply" || overrides !== undefined || sent !== undefined) return "mismatch";
  if (!signedFilesMatch(files, expected.files)) return "file_changed";
  if (
    contextSha256 !== expected.contextSha256 ||
    answers?.length !== 1 ||
    answers[0]?.id !== expected.answers[0]?.id ||
    answers[0]?.sha256 !== expected.answers[0]?.sha256
  )
    return "context_changed";
  return undefined;
}

const verifyIncomingSignature = Effect.fn("ThreadMessageIntake.verifyIncomingSignature")(
  function* (input: {
    readonly signature: SignedMessageSubmission | undefined;
    readonly text: string;
    readonly threadId: ThreadId | undefined;
    readonly messageId: MessageId | undefined;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context: OrchestrationMessageContext | undefined;
    readonly editing?: OrchestrationV2ConversationMessage | undefined;
    readonly enforceSignedOnly: boolean;
    readonly mailReply?: MailReplySignatureExpectation | undefined;
    readonly commandId: CommandId;
  }) {
    if (!input.enforceSignedOnly) return undefined;
    const settings = yield* ServerSettings.ServerSettingsService;
    const required = (yield* settings.getSettings).signedMessagesOnly;
    const { signature, threadId, messageId, text, commandId, editing, mailReply } = input;
    if (!signature) {
      if (required)
        return yield* new SignedOnlyRejectionError({ signedOnly: { reason: "unsigned" } });
      return undefined;
    }
    const checker = yield* SignatureCheck.SignatureCheck;
    const roster = yield* IdentityRoster.IdentityRoster;
    const environmentId = yield* readLocalEnvironmentId;
    if (!threadId || !messageId) {
      return yield* new IdentityError({
        code: "not_available",
        message: "Cannot check this message's signature.",
      });
    }
    const attachments = mailReply?.attachments ?? input.attachments;
    const { files, hashes } = yield* hashClaimedAttachments(attachments);
    const digest = yield* Effect.try({
      try: () =>
        mailReply?.contextSha256 ?? computeContextSha256(input.context?.records ?? [], hashes),
      catch: () => "context_changed" as const,
    }).pipe(Effect.option);
    const contextSha256 = Option.getOrUndefined(digest);
    const extraProblem =
      files.length !== attachments.length ||
      (mailReply !== undefined && mailReply.files.length !== files.length)
        ? ("file_changed" as const)
        : mailReply
          ? mailReplyProblem(signature.statement, mailReply)
          : Option.isNone(digest)
            ? ("context_changed" as const)
            : signature.statement.kind !== (editing ? "edit" : "message")
              ? ("mismatch" as const)
              : undefined;
    const sameTarget =
      signature.statement.to.environmentId === environmentId &&
      signature.statement.to.threadId === threadId &&
      signature.statement.id === messageId;
    const checked = yield* checker.check(signature, mailReply?.text ?? text, {
      pendingAdmission: mailReply !== undefined,
      expectedTo: { environmentId, threadId },
      expectedMessageId: messageId,
      files,
      hasContextExpectation: true,
      ...(contextSha256 === undefined ? {} : { contextSha256 }),
      ...(editing?.signature ? { previousDate: editing.signature.statement.date } : {}),
      checkReplay: extraProblem === undefined || !sameTarget,
    });
    const verified: MessageSignature = {
      ...checked,
      ...(mailReply ? { signedText: mailReply.text } : {}),
      verdict:
        checked.verdict.is === "bad" || extraProblem === undefined
          ? checked.verdict
          : { is: "bad", why: extraProblem },
    };
    if (required) {
      const { verdict } = verified;
      if (verdict.is === "bad")
        return yield* new SignedOnlyRejectionError({
          signedOnly: { reason: "bad_signature", problem: verdict.why },
        });
      const standing = messageStanding(
        { createdBy: "user", signature: verified },
        yield* roster.current.pipe(Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT)),
      );
      if (standing !== "person")
        return yield* new SignedOnlyRejectionError({
          signedOnly:
            standing === "agent"
              ? { reason: "bad_signature", problem: "wrong_signer" }
              : { reason: "unknown_key" },
        });
    }
    return {
      commandId,
      threadId,
      messageId,
      text,
      signature: verified,
      previousSignature: editing?.signature,
    };
  },
);

const verifyRuntimeRequestSignature = Effect.fn(
  "ThreadMessageIntake.verifyRuntimeRequestSignature",
)(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>;
  readonly pendingRequest: OrchestrationV2RuntimeRequest | undefined;
  readonly requestItem:
    | Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" | "approval_request" }>
    | undefined;
  readonly attachmentsByQuestionId: import("@t3tools/contracts").UserInputAttachments | undefined;
}) {
  const { command, pendingRequest, requestItem, attachmentsByQuestionId } = input;
  if (command.createdBy === "agent") return undefined;
  const settings = yield* ServerSettings.ServerSettingsService;
  const required = (yield* settings.getSettings).signedMessagesOnly;
  const isUserInput =
    pendingRequest !== undefined
      ? pendingRequest.kind === "user_input"
      : requestItem?.type === "user_input_request";
  const isPlainStop =
    !isUserInput &&
    (command.decision === "decline" || command.decision === "cancel") &&
    (command.feedback === undefined || command.feedback.trim().length === 0);
  if (!command.signature) {
    if (required && !isPlainStop) {
      return yield* new SignedOnlyRejectionError({ signedOnly: { reason: "unsigned" } });
    }
    return undefined;
  }
  if (pendingRequest === undefined) return undefined;
  const checker = yield* SignatureCheck.SignatureCheck;
  const roster = yield* IdentityRoster.IdentityRoster;
  const environmentId = yield* readLocalEnvironmentId;
  const expectedKind = isUserInput ? ("answer" as const) : ("approval" as const);
  const expectedMessageId = isUserInput
    ? asyncAnswerMessageId(command.requestId)
    : approvalMessageId(command.requestId);
  const attachments =
    isUserInput && attachmentsByQuestionId !== undefined
      ? Object.values(attachmentsByQuestionId).flat()
      : [];
  const { files, hashes } = yield* hashClaimedAttachments(attachments);

  let expectedText = "";
  let expectedAnswerSha256: Sha256Hex | undefined;
  let expectedContextSha256: Sha256Hex | undefined;
  if (isUserInput) {
    if (requestItem?.type === "user_input_request") {
      const mode = pendingRequest.responseCapability.type === "message" ? "message" : "live";
      const composed = composeUserInputAnswerText({
        mode,
        questions: requestItem.questions,
        answers: command.answers,
        attachmentsByQuestionId,
      });
      expectedText = composed.ok ? composed.text : "";
      expectedAnswerSha256 = userInputRequestAnswerValue(requestItem.questions).sha256;
      expectedContextSha256 = computeUserInputAnswerContextSha256({
        questions: requestItem.questions,
        answers: command.answers,
        attachmentsByQuestionId,
        attachmentHashes: hashes,
      });
    }
  } else {
    if (command.decision !== undefined) {
      expectedText = formatApprovalSignedText({
        decision: command.decision,
        options: requestItem?.type === "approval_request" ? requestItem.options : undefined,
        feedback: command.feedback,
      });
    }
    if (requestItem?.type === "approval_request") {
      expectedAnswerSha256 = approvalRequestAnswerValue(requestItem).sha256;
    }
  }

  const signature = command.signature;
  const statementAnswers = signature.statement.answers;
  const matchingAnswer = statementAnswers?.find((candidate) => candidate.id === command.requestId);
  const answerProblem =
    matchingAnswer === undefined
      ? (statementAnswers?.length ?? 0) > 0
        ? ("wrong_address" as const)
        : expectedAnswerSha256 !== undefined
          ? ("mismatch" as const)
          : undefined
      : expectedAnswerSha256 !== undefined && matchingAnswer.sha256 !== expectedAnswerSha256
        ? ("mismatch" as const)
        : undefined;
  const extraProblem =
    files.length !== attachments.length
      ? ("file_changed" as const)
      : signature.statement.kind !== expectedKind
        ? ("mismatch" as const)
        : answerProblem;
  const sameTarget =
    signature.statement.to.environmentId === environmentId &&
    signature.statement.to.threadId === command.threadId &&
    signature.statement.id === expectedMessageId;
  const checked = yield* checker.check(signature, expectedText, {
    expectedTo: { environmentId, threadId: command.threadId },
    expectedMessageId,
    files,
    contextSha256: expectedContextSha256,
    hasContextExpectation: true,
    checkReplay: extraProblem === undefined || !sameTarget,
  });
  const verified: MessageSignature =
    checked.verdict.is === "bad" || extraProblem === undefined
      ? checked
      : { ...checked, verdict: { is: "bad", why: extraProblem } };
  if (required && !isPlainStop) {
    const { verdict } = verified;
    if (verdict.is === "bad") {
      return yield* new SignedOnlyRejectionError({
        signedOnly: { reason: "bad_signature", problem: verdict.why },
      });
    }
    const standing = messageStanding(
      { createdBy: "user", signature: verified },
      yield* roster.current.pipe(Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT)),
    );
    if (standing !== "person") {
      return yield* new SignedOnlyRejectionError({
        signedOnly:
          standing === "agent"
            ? { reason: "bad_signature", problem: "wrong_signer" }
            : { reason: "unknown_key" },
      });
    }
  }
  return {
    commandId: command.commandId,
    threadId: command.threadId,
    messageId: expectedMessageId,
    text: expectedText,
    signature: verified,
  };
});

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      return path ? [path, extractedTextPath(path)] : [];
    }),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

/**
 * A guest message goes out with the files the guest attached, never ones a client names. They
 * are already the thread's attachments. A message no longer waiting gets none; the orchestrator
 * then refuses or replays the send.
 */
const withGuestAttachments = Effect.fn("ThreadMessageIntake.withGuestAttachments")(function* (
  command: MessageDispatchCommand,
) {
  if (command.guestMessageId === undefined) return command;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { threadId } = command;
  const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
    // Record reads include deleted threads. Keep the snapshot's not-found error for them.
    Effect.filterOrFail(
      ({ thread }) => thread.deletedAt === null,
      () =>
        new Orchestrator.OrchestratorProjectionError({
          threadId,
          cause: new ProjectionStoreThreadNotFoundError({ threadId }),
        }),
    ),
    Effect.mapError(
      (cause) =>
        new AttachmentClaims.AttachmentClaimError({
          message: "Failed to read the guest message.",
          cause,
        }),
    ),
  );
  const message = thread.guestShare?.messages.find(
    (candidate) => candidate.id === command.guestMessageId && candidate.status === "pending",
  );
  return { ...command, attachments: message?.attachments ?? [] };
});

/**
 * For a caller without `providers:manage`. An edit that omits `attachments` keeps the queued
 * ones, so `/logout` signs out only when the queued message has none. The edit goes on with
 * the files read here, so an edit racing this one cannot strip them afterwards.
 */
export const withQueuedAttachmentsOnSignOutText = Effect.fn(
  "ThreadMessageIntake.withQueuedAttachmentsOnSignOutText",
)(function* (command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>) {
  if (
    command.attachments !== undefined ||
    !isProviderSignOutPrompt({ text: command.text, attachments: [] })
  ) {
    return command;
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retry of an accepted edit replays its receipt, even after its run left the queue.
  if (yield* threads.hasReceipt(command.commandId)) return command;
  const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
    runIds: [command.runId],
  });
  const queuedRun = runs.find((run) => run.id === command.runId && run.status === "queued");
  const attachments =
    queuedRun === undefined
      ? []
      : ((yield* threads.getMessagesById(command.threadId, [queuedRun.userMessageId])).get(
          queuedRun.userMessageId,
        )?.attachments ?? []);
  if (attachments.length === 0) return yield* rpcAuthorizationError(AuthProvidersManageScope);
  return { ...command, attachments };
});

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command | MessageDispatchCommand,
  sender: {
    readonly managesProviders: boolean;
    readonly mailReply?: MailReplySignatureExpectation | undefined;
  },
) {
  if (
    incoming.type === "delegated_task.request" &&
    (yield* (yield* ServerSettings.ServerSettingsService).getSettings).signedMessagesOnly
  ) {
    return yield* new SignedOnlyRejectionError({ signedOnly: { reason: "unsigned" } });
  }
  const command =
    incoming.type === "message.dispatch"
      ? yield* withGuestAttachments(incoming)
      : incoming.type === "queued-run.edit" && !sender.managesProviders
        ? yield* withQueuedAttachmentsOnSignOutText(incoming)
        : incoming;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (command.type === "runtime-request.respond") {
    if (yield* threads.hasReceipt(command.commandId)) {
      return yield* threads.dispatch(command);
    }
    const sanitizedCommand =
      command.createdBy === "agent" ? { ...command, signature: undefined } : command;
    const incomingByQuestionId = sanitizedCommand.attachmentsByQuestionId;
    const settings = yield* ServerSettings.ServerSettingsService;
    const signedOnly = (yield* settings.getSettings).signedMessagesOnly;
    const needsSignatureCheck =
      sanitizedCommand.createdBy !== "agent" &&
      (sanitizedCommand.signature !== undefined || signedOnly);
    if (incomingByQuestionId === undefined && !needsSignatureCheck) {
      return yield* threads
        .dispatch(sanitizedCommand)
        .pipe(Effect.provideService(Orchestrator.VerifiedMessageSignature, undefined));
    }
    const config = yield* ServerConfig.ServerConfig;
    if (incomingByQuestionId !== undefined) {
      yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    }
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      let claimedAttachmentsByQuestionId:
        | import("@t3tools/contracts").UserInputAttachments
        | undefined;
      if (incomingByQuestionId !== undefined) {
        claimedAttachmentsByQuestionId = {};
        for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
          const claimed = yield* AttachmentClaims.claimPendingAttachments({
            threadId: sanitizedCommand.threadId,
            attachments,
          });
          claimedPaths.push(...claimed.claimedPaths);
          Object.defineProperty(claimedAttachmentsByQuestionId, questionId, {
            value: claimed.attachments,
            enumerable: true,
          });
        }
      }
      const readRecords = threads.getThreadRecords(
        sanitizedCommand.threadId,
        ["runtimeRequests", "turnItems"],
        {
          runtimeRequestIds: [sanitizedCommand.requestId],
          runtimeRequestStatuses: ["pending"],
          turnItemTypes: ["user_input_request", "approval_request"],
          turnItemRequestIds: [sanitizedCommand.requestId],
        },
      );
      const records = yield* incomingByQuestionId === undefined
        ? readRecords
        : readRecords.pipe(
            Effect.mapError(
              (cause) =>
                new AttachmentClaims.AttachmentClaimError({
                  message: "Failed to read the question.",
                  cause,
                }),
            ),
          );
      const pendingRequest = records.runtimeRequests.find(
        (request) => request.id === sanitizedCommand.requestId,
      );
      const requestItem = records.turnItems.findLast(
        (
          item,
        ): item is Extract<
          OrchestrationV2TurnItem,
          { readonly type: "user_input_request" | "approval_request" }
        > =>
          (item.type === "user_input_request" || item.type === "approval_request") &&
          item.requestId === sanitizedCommand.requestId,
      );
      const verified = yield* verifyRuntimeRequestSignature({
        command: sanitizedCommand,
        pendingRequest,
        requestItem,
        attachmentsByQuestionId: claimedAttachmentsByQuestionId,
      });
      if (claimedAttachmentsByQuestionId === undefined) {
        return {
          answers: sanitizedCommand.answers,
          attachmentsByQuestionId: undefined,
          verified,
        };
      }
      const answersByMessage = pendingRequest?.responseCapability.type === "message";
      const answers = answersByMessage
        ? (sanitizedCommand.answers ?? {})
        : yield* appendUserInputAttachmentPaths({
            answers: sanitizedCommand.answers ?? {},
            attachmentsByQuestionId: claimedAttachmentsByQuestionId,
            attachmentsDir: config.attachmentsDir,
          }).pipe(
            Effect.mapError(
              (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
            ),
          );
      return { answers, attachmentsByQuestionId: claimedAttachmentsByQuestionId, verified };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    return yield* threads
      .dispatch({
        ...sanitizedCommand,
        ...(prepared.answers === undefined ? {} : { answers: prepared.answers }),
        ...(prepared.attachmentsByQuestionId === undefined
          ? {}
          : { attachmentsByQuestionId: prepared.attachmentsByQuestionId }),
      })
      .pipe(
        Effect.provideService(Orchestrator.VerifiedMessageSignature, prepared.verified),
        Effect.tap((result) => {
          if (claimedPaths.length === 0) return Effect.void;
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === sanitizedCommand.requestId
              ? [event.payload]
              : [],
          );
          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          claimedPaths.length > 0 && dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }
  if (command.type !== "message.dispatch" && command.type !== "queued-run.edit")
    return yield* threads.dispatch(command);
  if (yield* threads.hasReceipt(command.commandId))
    return yield* threads.dispatch(command).pipe(Effect.tap(AcceptedReplacement.recordAccepted));
  let editing: OrchestrationV2ConversationMessage | undefined;
  if (command.type === "queued-run.edit") {
    if (command.signature && command.createdBy !== "agent") {
      const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
        runIds: [command.runId],
      });
      const queued = runs.find((run) => run.id === command.runId && run.status === "queued");
      if (queued)
        editing = (yield* threads.getMessagesById(command.threadId, [queued.userMessageId])).get(
          queued.userMessageId,
        );
      if (!editing)
        return yield* new AttachmentClaims.AttachmentClaimError({
          message: "This message is no longer queued.",
        });
    }
    if (command.attachments !== undefined) {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      // A stale view can keep a file that another client's edit dropped and deleted.
      for (const attachment of command.attachments) {
        if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
        const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
        if (
          path !== null &&
          !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
        ) {
          return yield* new AttachmentClaims.AttachmentClaimError({
            message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
          });
        }
      }
    }
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: command.threadId,
    attachments: command.attachments ?? [],
  });
  const prepared = yield* Effect.gen(function* () {
    const remapped = command.context
      ? remapComposerContextAttachments(
          command.context,
          command.attachments ?? [],
          claimed.attachments,
        )
      : undefined;
    const context = yield* resolveQuoteChips(remapped ?? editing?.context, command.threadId);
    const attachments =
      command.attachments === undefined ? editing?.attachments : claimed.attachments;
    const dispatch = command.type === "message.dispatch";
    const verified = yield* verifyIncomingSignature({
      commandId: command.commandId,
      mailReply: dispatch ? sender.mailReply : undefined,
      signature: dispatch && command.guestMessageId !== undefined ? undefined : command.signature,
      text: dispatch && command.manualContinuationOfRunId !== undefined ? "" : command.text,
      threadId: command.threadId,
      messageId: dispatch ? command.messageId : editing?.id,
      attachments: attachments ?? [],
      context,
      editing,
      enforceSignedOnly: dispatch
        ? requiresSignedPersonForMessageDispatch(command)
        : command.createdBy !== "agent",
    });
    return { verified, context, attachments };
  }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)));
  return yield* threads
    .dispatch({
      ...command,
      ...(prepared.attachments ? { attachments: prepared.attachments } : {}),
      ...(prepared.context ? { context: prepared.context } : {}),
    })
    .pipe(
      Effect.provideService(Orchestrator.VerifiedMessageSignature, prepared.verified),
      Effect.tap(AcceptedReplacement.recordAccepted),
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.storedEvents.flatMap(({ event }) =>
            event.type === "message.updated" ? event.payload.attachments : [],
          ),
        ),
      ),
      Effect.tapError((error) =>
        dispatchWasNotAccepted(error)
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void,
      ),
    );
});

class AttachmentSendConflictError extends Schema.TaggedError<AttachmentSendConflictError>()(
  "AttachmentSendConflictError",
  {},
) {
  override get message(): string {
    return "This clientRequestId was already used for another send. Use a new key for a new message.";
  }
}

const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* threads.sendToThread({ ...input, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const makeAttachmentSender = Effect.gen(function* () {
  const sends = yield* KeyedLock.make<CommandId>();
  return Effect.fn("ThreadMessageIntake.sendAttachments")(function* ({
    retryable,
    ...input
  }: ThreadManagement.ThreadManagementSendInput & { readonly retryable: boolean }) {
    if (!retryable) return yield* sendToThread(input);
    // Claims happen before dispatch takes the thread lock. Only the first call needs the pending files.
    return yield* sends.withLock(
      input.commandId,
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        if (!(yield* threads.hasReceipt(input.commandId))) return yield* sendToThread(input);
        const { runs } = yield* threads.getProjectThreadRecords(input, ["runs"], {
          runForMessageId: input.messageId,
        });
        const run = runs[0];
        if (run === undefined) return yield* new AttachmentSendConflictError();
        return { run };
      }),
    );
  });
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const initialMessage = input.initialMessage;
  yield* AttachmentClaims.validateAttachmentLimits(initialMessage?.attachments ?? []);
  if (initialMessage === undefined) {
    return yield* launches.launch(input);
  }
  const replacements = yield* Effect.context<IdentityRoster.IdentityRoster | Overrides.Overrides>();
  const onMessageAccepted = (result: Orchestrator.OrchestratorV2DispatchResult) =>
    AcceptedReplacement.recordAccepted(result).pipe(Effect.provide(replacements));
  const fallbackId = CommandId.make(`${input.commandId}:initial-message`);
  if (yield* threads.hasReceipt(input.commandId)) {
    const sink = yield* EventSink.EventSinkV2;
    const hasRun = (commandId: CommandId) =>
      sink.readByCommandId({ commandId }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.created" && (!input.threadId || event.threadId === input.threadId),
        ),
        Stream.runHead,
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => false),
      );
    if (
      (!input.reuseExistingThread && (yield* hasRun(input.commandId))) ||
      ((yield* threads.hasReceipt(fallbackId)) && (yield* hasRun(fallbackId)))
    ) {
      return yield* launches.launch({ ...input, onMessageAccepted });
    }
  }
  const targetThreadId =
    input.threadId ?? (initialMessage.signature ? ThreadId.make(yield* randomUuidV4) : undefined);
  const targetMessageId =
    initialMessage.messageId ??
    (initialMessage.signature ? MessageId.make(yield* randomUuidV4) : undefined);
  if (
    targetThreadId === undefined &&
    initialMessage.attachments.some(AttachmentClaims.attachmentIsPendingUpload)
  ) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }
  const claimed =
    targetThreadId === undefined
      ? { attachments: initialMessage.attachments, claimedPaths: [] }
      : yield* AttachmentClaims.claimPendingAttachments({
          threadId: targetThreadId,
          attachments: initialMessage.attachments,
        });
  const prepared = yield* Effect.gen(function* () {
    const remapped = initialMessage.context
      ? remapComposerContextAttachments(
          initialMessage.context,
          initialMessage.attachments,
          claimed.attachments,
        )
      : undefined;
    const context = yield* resolveQuoteChips(remapped, targetThreadId);
    const verified = yield* verifyIncomingSignature({
      commandId: input.commandId,
      signature: initialMessage.signature,
      text: initialMessage.text,
      threadId: targetThreadId,
      messageId: targetMessageId,
      attachments: claimed.attachments,
      context,
      enforceSignedOnly: requiresSignedPersonForLaunch(input),
    });
    return { context, verified };
  }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)));
  return yield* launches
    .launch({
      ...input,
      onMessageAccepted,
      ...(targetThreadId ? { threadId: targetThreadId } : {}),
      initialMessage: {
        ...initialMessage,
        ...(targetMessageId ? { messageId: targetMessageId } : {}),
        attachments: claimed.attachments,
        ...(prepared.context ? { context: prepared.context } : {}),
      },
    })
    .pipe(
      Effect.provideService(Orchestrator.VerifiedMessageSignature, prepared.verified),
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.projection.messages.flatMap((message) => message.attachments),
        ),
      ),
      Effect.tapError((error) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
          return AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
        }
        // Project/receipt reads precede dispatch; create-thread errors can wrap post-message reads and prove nothing alone.
        const notAccepted =
          error.operation === "resolve-project" ||
          error.operation === "read-receipt" ||
          ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
            (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
            // Projection errors under create-thread can occur after the message commit.
            (error.operation !== "create-thread" ||
              error.cause._tag !== "OrchestratorProjectionError") &&
            dispatchWasNotAccepted(error.cause));
        return notAccepted
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void;
      }),
    );
});
