import {
  type ChatAttachment,
  CommandId,
  type MailboxStorageError,
  type MailUserMessage,
  type MailWait,
  type SignedMessageSubmission,
  MessageId,
  OrchestrationV2DispatchCommandResult,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { signedBlock } from "@t3tools/shared/signedText";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import type * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as IdentityRoster from "../identity/IdentityRoster.ts";
import type * as Overrides from "../identity/Overrides.ts";
import type * as SignatureCheck from "../identity/SignatureCheck.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type { QuickActionClick } from "../orchestration-v2/QuickActions.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import type * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { MAIL_REPLY_ID, type MailReplyMessage } from "./mailReplyMessage.ts";

interface SignedReply {
  readonly signature: SignedMessageSubmission;
  readonly expected: ThreadMessageIntake.MailReplySignatureExpectation;
}

export type NoteWait = (wait: MailWait) => Effect.Effect<void, MailboxStorageError>;

type Departed = Extract<OrchestrationV2ThreadShell["handoff"], { state: "departed" }>;

export type Reception =
  | { readonly here: OrchestrationV2ThreadShell }
  | { readonly moved: Departed; readonly thread: OrchestrationV2ThreadShell }
  | "hold"
  | "nobody";

const receptionOf = (thread: OrchestrationV2ThreadShell | null): Reception => {
  if (thread === null || thread.deletedAt !== null) return "nobody";
  if (thread.handoff?.state === "departed") return { moved: thread.handoff, thread };
  if (thread.handoff?.state === "departing" || thread.pendingRuntimeRequest !== null) return "hold";
  return { here: thread };
};

export const LINK_ACCESS_CODES: ReadonlySet<OrchestratorMcpFailure["code"]> = new Set([
  "capability_denied",
  "runtime_mode_escalation_denied",
  "interaction_mode_escalation_denied",
]);

export const passedOn = (
  theMail: string,
  { text, records }: MailReplyMessage,
  machine: string,
  surface?: MailUserMessage["surface"],
) => {
  const [opening, _howToAnswer, ...rest] = projectComposerContextForProvider({
    text,
    records,
  }).split("\n");
  const fromSurface = surface ? ` (sent from ${surface})` : "";
  return [
    `The user answered ${theMail} from ${JSON.stringify(machine)}${fromSurface}, before it moved here. T3 Code passes their answer on as it is. The mail can't be answered from here: to write to the user, send a new one with \`t3_mail_send\`.`,
    [opening, ...rest].map((line) => `> ${line}`.trimEnd()).join("\n"),
  ].join("\n\n");
};

export const makeThreadReception = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const { environmentId: here, label: machine } = yield* environment.getDescriptor;
  const intake = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | DocumentText.DocumentText
    | ServerSettings.ServerSettingsService
    | IdentityRoster.IdentityRoster
    | SignatureCheck.SignatureCheck
    | Overrides.Overrides
    | Digest.Digest
    | ServerEnvironment.ServerEnvironmentIdentity
  >();

  const receive = Effect.fn("threadReception.receive")(function* (
    threadId: OrchestrationV2ThreadShell["id"],
  ) {
    return receptionOf(yield* threads.getThreadShell(threadId));
  });

  const isOver = Effect.fn("threadReception.isOver")(function* (
    { reason, thread }: MailWait,
    sentTo: Iterable<OrchestrationV2ThreadShell["id"]>,
  ) {
    if (reason === "link_access") {
      const received = yield* Effect.forEach(sentTo, receive);
      return !received.some(
        (each) =>
          typeof each !== "string" &&
          "moved" in each &&
          each.moved.environmentId === thread.environmentId &&
          each.moved.threadId === thread.threadId,
      );
    }
    if (!(yield* settings.getSettings).signedMessagesOnly) return true;
    const received = yield* receive(thread.threadId);
    return received === "nobody" || (received !== "hold" && "moved" in received);
  });

  const unarchived = Effect.fn("threadReception.unarchived")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    if (thread.archivedAt === null) return;
    yield* threads.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make(`server:${MAIL_REPLY_ID}unarchive:${yield* random.uuidV4()}`),
      threadId: thread.id,
    });
  });

  const acceptedAt = Effect.fn("threadReception.acceptedAt")(function* (commandId: CommandId) {
    const receipt = Option.getOrNull(yield* receipts.getByCommandId(commandId));
    return receipt?.status === "accepted" ? DateTime.formatIso(receipt.acceptedAt) : null;
  });

  const sayAsUser = Effect.fn("threadReception.sayAsUser")(function* (
    thread: OrchestrationV2ThreadShell,
    {
      commandId,
      messageId,
      surface,
      message: { text, typedLength, records },
      attachments = [],
      claimClick,
      signed,
      noteWait,
    }: {
      readonly commandId: CommandId;
      readonly messageId: string;
      readonly surface: MailUserMessage["surface"];
      readonly message: MailReplyMessage;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly claimClick?: Effect.Effect<QuickActionClick | null, MailboxStorageError>;
      readonly signed?: SignedReply | undefined;
      readonly noteWait: NoteWait;
    },
  ) {
    const unarchivedOnceItMayGoIn = Context.add(
      intake,
      ThreadManagementService.ThreadManagementService,
      {
        ...threads,
        dispatch: Effect.fn("threadReception.dispatchAdmitted")(function* (command) {
          if (
            command.type !== "message.dispatch" ||
            (yield* threads.hasReceipt(command.commandId))
          ) {
            return yield* threads.dispatch(command);
          }
          yield* unarchived(thread);
          const click =
            claimClick &&
            (yield* claimClick.pipe(
              Effect.mapError(
                (cause) =>
                  new Orchestrator.OrchestratorDispatchError({
                    commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            ));
          return yield* threads.dispatch(click ? { ...command, quickActionClick: click } : command);
        }),
      },
    );
    yield* ThreadMessageIntake.dispatchCommand(
      {
        type: "message.dispatch",
        commandId,
        messageId: MessageId.make(messageId),
        threadId: thread.id,
        createdBy: "user",
        creationSource: surface === "mobile" ? "mobile" : "web",
        clientSurface: surface,
        text,
        context: { version: 1, typedLength, records },
        attachments: [...attachments],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
        ...(signed ? { signature: signed.signature } : {}),
      },
      { managesProviders: false, mailReply: signed?.expected },
    ).pipe(
      Effect.provideContext(unarchivedOnceItMayGoIn),
      Effect.tapErrorTag("SignedOnlyRejectionError", ({ signedOnly }) =>
        noteWait({
          signedOnly,
          reason: "signed_only",
          thread: { environmentId: here, threadId: thread.id },
        }),
      ),
    );
  });

  const passToMovedThread = Effect.fn("threadReception.passToMovedThread")(function* (
    { moved: { environmentId, threadId }, thread }: Extract<Reception, { readonly moved: unknown }>,
    clientRequestId: string,
    message: string,
    noteWait: NoteWait = () => Effect.void,
    signed?: SignedReply,
    surface?: MailUserMessage["surface"],
  ) {
    const there = {
      environmentId,
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      sender: { environmentId: here, threadId: thread.id, title: thread.title },
    } as const;
    const carried = yield* Effect.try({
      try: () => {
        if (!signed) return undefined;
        const {
          signature: { statement, armored },
          expected,
        } = signed;
        if (
          statement.to.environmentId !== here ||
          statement.to.threadId !== thread.id ||
          statement.id !== clientRequestId ||
          ThreadMessageIntake.mailReplyProblem(statement, expected)
        )
          return undefined;
        return signedBlock.render({ statement, text: expected.text, armored }, "sig");
      },
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const send = peers.call({
      ...there,
      tool: "t3_thread_send",
      arguments: {
        threadId,
        message,
        mode: "auto",
        clientRequestId,
        ...(carried === undefined ? {} : { quotes: [{ carried }] }),
      },
      ...(carried !== undefined &&
        signed !== undefined &&
        surface !== undefined && {
          peerSignedQuotesMeta: [
            {
              messageId: signed.signature.statement.id,
              isOriginal: false,
              author: { createdBy: "user" },
              clientSurface: surface,
            },
          ],
        }),
      success: OrchestratorMcpThreadSendResult,
    });
    const unarchive = peers.call({
      ...there,
      tool: "t3_thread_organize",
      arguments: { threadId, action: "unarchive" },
      success: OrchestrationV2DispatchCommandResult,
    });
    return yield* send.pipe(
      Effect.catchTags({
        OrchestratorMcpFailure: (failure) =>
          failure.code === "thread_not_sendable"
            ? unarchive.pipe(
                Effect.mapError(() => failure),
                Effect.andThen(send),
              )
            : Effect.fail(failure),
      }),
      Effect.as(true),
      Effect.catchTags({
        OrchestratorMcpFailure: (failure) =>
          failure.code === "thread_not_found" ? Effect.succeed(false) : Effect.fail(failure),
      }),
      Effect.tapErrorTag("OrchestratorMcpFailure", ({ code }) =>
        LINK_ACCESS_CODES.has(code)
          ? noteWait({ reason: "link_access", thread: { environmentId, threadId } })
          : Effect.void,
      ),
    );
  });

  return { machine, receive, isOver, unarchived, acceptedAt, sayAsUser, passToMovedThread };
});
