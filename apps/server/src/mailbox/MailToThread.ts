import {
  CommandId,
  type MailAgentMessage,
  type MailArrival,
  type MailId,
  type MailUserMessage,
  MessageId,
  OrchestrationV2DispatchCommandResult,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as IdentityRoster from "../identity/IdentityRoster.ts";
import type * as Overrides from "../identity/Overrides.ts";
import type * as SignatureCheck from "../identity/SignatureCheck.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import type * as DocumentText from "../provider/DocumentText.ts";
import { forkParked } from "../serverActivation.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { MAIL_REPLY_ID, mailReplyMessage } from "./mailReplyMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";
import * as ReplyAttachments from "./ReplyAttachments.ts";

const HELD_CHECK = Duration.seconds(5);
const LONGEST_PAUSE_MS = 5 * 60_000;
const isSignedOnlyRejection = Schema.is(ThreadMessageIntake.SignedOnlyRejectionError);

const growingPause = (failures: number) =>
  Duration.millis(Math.min(LONGEST_PAUSE_MS, 1_000 * 2 ** failures));

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

type Reception =
  | { readonly here: OrchestrationV2ThreadShell }
  | { readonly moved: Extract<OrchestrationV2ThreadShell["handoff"], { state: "departed" }> }
  | "hold"
  | "nobody";

const receptionOf = (thread: OrchestrationV2ThreadShell | null): Reception => {
  if (thread === null || thread.deletedAt !== null) return "nobody";
  if (thread.handoff?.state === "departed") return { moved: thread.handoff };
  if (thread.handoff?.state === "departing" || thread.pendingRuntimeRequest !== null) return "hold";
  return { here: thread };
};

const commandIdOf = ({ id, refusals }: OutboxStore.ReceivedSaid) =>
  CommandId.make(`server:${MAIL_REPLY_ID}${id}:${refusals}`);

const answersUnknownMessage = (
  said: ReadonlyArray<OutboxStore.OutboxSaid>,
  { seq, lastSeen }: MailUserMessage,
) => {
  const known = said.map((each) => (each.by === "user" ? each.message.seq : (each.seq ?? 0)));
  const isMissingOne = lastSeen > Math.max(0, ...known.filter((each) => each < seq));
  return (
    isMissingOne &&
    said.some((each) => each.by === "agent" && each.seq === null && each.refusedAt === null)
  );
};

const messageFrom = (
  mail: OutboxStore.OutgoingMail,
  said: ReadonlyArray<OutboxStore.OutboxSaid>,
  originalPaths: OutboxStore.OriginalPaths,
  message: MailUserMessage,
  attached: Parameters<typeof mailReplyMessage>[0]["attached"],
) => {
  const earlier = said
    .flatMap<MailAgentMessage | MailUserMessage>((each) => {
      if (each.by === "user") return [each.message];
      return each.seq === null ? [] : [{ ...each.message, seq: each.seq }];
    })
    .filter(({ seq }) => seq < message.seq);
  return mailReplyMessage({
    mailId: mail.id,
    title: mail.envelope.draft.title,
    earlier,
    message,
    attached,
    originalPath: (seq, file) => {
      const from = earlier.find((each) => each.seq === seq);
      return from && originalPaths.get(`${from.id}/${file}`);
    },
  });
};

const passedOn = ({ text, records }: ReturnType<typeof mailReplyMessage>, machine: string) => {
  const [opening, _howToAnswer, ...rest] = projectComposerContextForProvider({
    text,
    records,
  }).split("\n");
  return [
    `The user answered a mail that this thread sent from ${JSON.stringify(machine)}, before it moved here. T3 Code passes their answer on as it is. The mail can't be answered from here: to write to the user, send a new one with \`t3_mail_send\`.`,
    [opening, ...rest].map((line) => `> ${line}`.trimEnd()).join("\n"),
  ].join("\n\n");
};

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const attachments = yield* ReplyAttachments.ReplyAttachments;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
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
  const scope = yield* Effect.scope;

  const intoThread = Effect.fn("MailToThread.intoThread")(function* (
    thread: OrchestrationV2ThreadShell,
    next: OutboxStore.ReceivedSaid,
    { text, typedLength, records }: ReturnType<typeof mailReplyMessage>,
    attached: Effect.Success<ReturnType<ReplyAttachments.ReplyAttachments["Service"]["fetch"]>>,
  ) {
    const { message } = next;
    if (thread.archivedAt !== null) {
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(`server:${MAIL_REPLY_ID}unarchive:${yield* random.uuidV4()}`),
        threadId: thread.id,
      });
    }
    yield* ThreadMessageIntake.dispatchCommand(
      {
        type: "message.dispatch",
        commandId: commandIdOf(next),
        messageId: MessageId.make(`${MAIL_REPLY_ID}${message.id}`),
        threadId: thread.id,
        createdBy: "user",
        creationSource: message.surface === "mobile" ? "mobile" : "web",
        text,
        context: { version: 1, typedLength, records },
        attachments: [...attached.values()],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      },
      { managesProviders: false },
    ).pipe(
      Effect.provideContext(intake),
      Effect.tapErrorTag("OrchestratorCommandPreviouslyRejectedError", () =>
        store.countRefusal(message.id).pipe(store.keep("toThread.countRefusal")),
      ),
    );
  });

  const toMovedThread = Effect.fn("MailToThread.toMovedThread")(function* (
    thread: OrchestrationV2ThreadShell,
    { environmentId, threadId }: Extract<Reception, { readonly moved: unknown }>["moved"],
    { id }: MailUserMessage,
    message: string,
  ) {
    const there = {
      environmentId,
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      sender: { environmentId: here, threadId: thread.id, title: thread.title },
    } as const;
    const send = peers.call({
      ...there,
      tool: "t3_thread_send",
      arguments: {
        threadId,
        message,
        mode: "auto",
        clientRequestId: `${MAIL_REPLY_ID}${id}`,
      },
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
    );
  });

  const deliver = Effect.fn("MailToThread.deliver")(function* (
    mail: OutboxStore.OutgoingMail,
    said: ReadonlyArray<OutboxStore.OutboxSaid>,
    next: OutboxStore.ReceivedSaid,
  ) {
    const { message } = next;
    const nobody = (reason: "thread_deleted" | "outside_client") =>
      Effect.map(nowIso, (at): MailArrival => ({ reached: "nobody", at, reason }));
    if (mail.threadId === null) return yield* nobody("outside_client");
    const receipt = Option.getOrNull(yield* receipts.getByCommandId(commandIdOf(next)));
    if (receipt?.status === "accepted") {
      const arrival: MailArrival = {
        reached: "thread",
        at: DateTime.formatIso(receipt.acceptedAt),
      };
      return arrival;
    }
    const thread = yield* threads.getThreadShell(mail.threadId);
    const reception = receptionOf(thread);
    if (thread === null || reception === "nobody") return yield* nobody("thread_deleted");
    if (reception === "hold") return null;
    if (mail.lostAt === null && answersUnknownMessage(said, message)) return null;
    const paths = yield* store.originalPaths(mail.id).pipe(store.read("toThread.originalPaths"));

    if ("moved" in reception) {
      const { environmentId, threadId } = reception.moved;
      const words = passedOn(messageFrom(mail, said, paths, message, new Map()), machine);
      if (!(yield* toMovedThread(thread, reception.moved, message, words))) {
        return yield* nobody("thread_deleted");
      }
      const arrival: MailArrival = {
        reached: "moved_thread",
        at: yield* nowIso,
        thread: { environmentId, threadId },
      };
      return arrival;
    }

    const attached = yield* attachments.fetch({
      mailbox: mail.mailbox,
      key: mail.key,
      mailId: mail.id,
      threadId: thread.id,
      message,
    });
    const now = receptionOf(yield* threads.getThreadShell(thread.id));
    if (typeof now === "string" || "moved" in now) return null;
    yield* intoThread(now.here, next, messageFrom(mail, said, paths, message, attached), attached);
    const arrival: MailArrival = { reached: "thread", at: yield* nowIso };
    return arrival;
  });

  const deliverAll = Effect.fn("MailToThread.deliverAll")(function* (mailId: MailId) {
    while (true) {
      const { mail, said } = yield* Effect.all({
        mail: store.mail(mailId),
        said: store.said(mailId),
      }).pipe(store.read("toThread.mail"));
      const next = said.find((each) => each.by === "user" && each.arrival === null);
      if (mail === null || next?.by !== "user") return "all_arrived" as const;
      const arrival = yield* deliver(mail, said, next);
      if (arrival === null) return "held" as const;
      yield* store.recordArrival(next.id, arrival).pipe(store.change("toThread.recordArrival"));
    }
  });

  const looks = yield* Queue.sliding<void>(1);
  const busy = new Set<MailId>();
  const pauses = new Map<
    MailId,
    {
      readonly failures: number;
      readonly notBefore: number;
      readonly signedOnlyWarned: boolean;
    }
  >();

  const carry = Effect.fn("MailToThread.carry")(function* (mailId: MailId) {
    const prior = pauses.get(mailId);
    const failures = prior?.failures ?? 0;
    const signedOnlyWarned = prior?.signedOnlyWarned ?? false;
    const pauseFor = (pause: Duration.Duration, failed: number, warned = signedOnlyWarned) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        pauses.set(mailId, {
          failures: failed,
          notBefore: now + Duration.toMillis(pause),
          signedOnlyWarned: warned,
        });
      });
    yield* deliverAll(mailId).pipe(
      Effect.flatMap((outcome) =>
        outcome === "held"
          ? pauseFor(HELD_CHECK, 0, false)
          : Effect.sync(() => {
              pauses.delete(mailId);
            }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const failure = Cause.squash(cause);
        if (isSignedOnlyRejection(failure)) {
          const log = !signedOnlyWarned ? Effect.logWarning : Effect.logDebug;
          return log("mail reply refused while Signed only is on; waiting to retry", {
            mailId,
            reason: failure.signedOnly.reason,
          }).pipe(Effect.andThen(pauseFor(growingPause(failures), failures + 1, true)));
        }
        const log = failures === 0 ? Effect.logWarning : Effect.logDebug;
        return log("the user's message didn't reach its thread yet", { mailId }, cause).pipe(
          Effect.andThen(pauseFor(growingPause(failures), failures + 1, signedOnlyWarned)),
        );
      }),
      Effect.ensuring(
        Effect.suspend(() => {
          busy.delete(mailId);
          return Queue.offer(looks, undefined);
        }),
      ),
    );
  });

  const look = Effect.gen(function* () {
    const waiting = yield* store.mailsForThreads.pipe(store.read("toThread.mailsForThreads"));
    const now = yield* Clock.currentTimeMillis;
    const paused = waiting.flatMap((mailId) => {
      const { notBefore } = pauses.get(mailId) ?? { notBefore: 0 };
      return !busy.has(mailId) && notBefore > now ? [notBefore - now] : [];
    });
    for (const mailId of waiting) {
      if (busy.has(mailId) || (pauses.get(mailId)?.notBefore ?? 0) > now) continue;
      busy.add(mailId);
      yield* carry(mailId).pipe(Effect.forkIn(scope));
    }
    return paused.length === 0 ? null : Duration.millis(Math.min(...paused));
  }).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      return Effect.logWarning("the user's waiting messages can't be read", cause).pipe(
        Effect.as(HELD_CHECK),
      );
    }),
  );

  const keepLooking = Effect.gen(function* () {
    const changes = yield* store.changes;
    while (true) {
      const pause = yield* look;
      const news = Effect.raceFirst(PubSub.take(changes), Queue.take(looks));
      yield* pause === null ? news : Effect.timeoutOption(news, pause);
    }
  }).pipe(Effect.scoped);

  yield* forkParked(keepLooking);
});

export const layer = Layer.effectDiscard(make);
