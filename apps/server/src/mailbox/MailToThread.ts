import {
  CommandId,
  type MailArrival,
  type MailId,
  type MailMessageId,
  mailReplyHasWords,
  type MailUserMessage,
  type MailWait,
  MessageId,
} from "@t3tools/contracts";
import { composeSignedMailReply } from "@t3tools/shared/mailReplySignedText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";

import type { QuickActionClick } from "../orchestration-v2/QuickActions.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as UserClock from "../userClock/UserClock.ts";
import { keepDelivering } from "./deliveryLoop.ts";
import {
  clickedAction,
  isMailChat,
  MAIL_REPLY_ID,
  mailReplyMessage,
  type MailReplyMessageInput,
  openChats,
} from "./mailReplyMessage.ts";
import { mailReturnedMessage } from "./mailReturnedMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";
import * as ReplyAttachments from "./ReplyAttachments.ts";
import { makeThreadReception, passedOn } from "./threadReception.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const MAIL_RETURNED_ID = "mail-returned:";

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
    said.some(
      (each) =>
        each.by === "agent" &&
        each.seq === null &&
        (each.disposition === "cancelled" ? each.deliveredAt === null : each.refusedAt === null),
    )
  );
};

const saidBefore = (said: ReadonlyArray<OutboxStore.OutboxSaid>, { seq }: MailUserMessage) =>
  said
    .flatMap<MailReplyMessageInput["earlier"][number]>((each) => {
      if (each.by === "user") return [{ ...each.message, answered: each.answered }];
      return each.seq === null ? [] : [{ ...each.message, seq: each.seq }];
    })
    .filter((each) => each.seq < seq);

const isFromT3 = ({ envelope }: OutboxStore.OutgoingMail) => envelope.from.origin === "t3";

const closedForGood = ({ closing }: OutboxStore.OutgoingMail) =>
  closing?.outcome === "returned" || closing?.outcome === "withdrawn" ? closing.outcome : null;

const messageFrom = (
  mail: OutboxStore.OutgoingMail,
  said: ReadonlyArray<OutboxStore.OutboxSaid>,
  originalPaths: OutboxStore.OriginalPaths,
  message: MailUserMessage,
  attached: Parameters<typeof mailReplyMessage>[0]["attached"],
  timeZone?: string,
) => {
  const earlier = saidBefore(said, message);
  return mailReplyMessage({
    writtenBy: isFromT3(mail) ? "t3" : "agent",
    mailId: mail.id,
    title: mail.envelope.draft.title,
    takesNoAnswer: closedForGood(mail),
    firstMessageSummarized: mail.summarized,
    timeZone,
    waitingReply: OutboxStore.waitingReplyOf(said),
    earlier,
    message,
    attached,
    originalPath: (seq, file) => {
      const from = earlier.find((each) => each.seq === seq);
      return from && originalPaths.get(`${from.id}/${file}`);
    },
  });
};

const whatWasAnswered = (mail: OutboxStore.OutgoingMail) =>
  isFromT3(mail) ? "a mail that T3 Code sent about this thread" : "a mail that this thread sent";

const awaitsAnAnswer = (
  mail: OutboxStore.OutgoingMail,
  { message }: OutboxStore.ReceivedSaid,
  { reached }: MailArrival,
  said: ReadonlyArray<OutboxStore.OutboxSaid>,
) =>
  reached === "thread" &&
  !isFromT3(mail) &&
  (mailReplyHasWords(message.reply) ||
    isMailChat(message) ||
    openChats(saidBefore(said, message)).length > 0);

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const attachments = yield* ReplyAttachments.ReplyAttachments;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const reception = yield* makeThreadReception;
  const clock = yield* UserClock.UserClock;

  const clickIn = Effect.fn("MailToThread.clickIn")(function* (
    mail: OutboxStore.OutgoingMail,
    said: ReadonlyArray<OutboxStore.OutboxSaid>,
    { id, message }: OutboxStore.ReceivedSaid,
  ) {
    const action = clickedAction(saidBefore(said, message), message.reply);
    if (!isFromT3(mail) || action === undefined) return null;
    const isFirstClick = yield* store
      .claimClick(mail.id, id, yield* nowIso)
      .pipe(store.keep("toThread.claimClick"));
    if (!isFirstClick) return null;
    const click: QuickActionClick = {
      actionId: action.id,
      text: message.reply.text.trim(),
      from: { type: "mail", mailId: mail.id, key: mail.key },
    };
    return click;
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
    const acceptedBefore = yield* reception.acceptedAt(commandIdOf(next));
    if (acceptedBefore !== null) {
      const arrival: MailArrival = { reached: "thread", at: acceptedBefore };
      return arrival;
    }
    const received = yield* reception.receive(mail.threadId);
    if (received === "nobody") return yield* nobody("thread_deleted");
    if (received === "hold") return null;
    if (mail.lostAt === null && answersUnknownMessage(said, message)) return null;
    const paths = yield* store.originalPaths(mail.id).pipe(store.read("toThread.originalPaths"));
    const noteWait = (wait: MailWait) =>
      Equal.equals(wait, next.wait)
        ? Effect.void
        : store
            .recordWait(mail.id, wait, wait.reason === "signed_only" ? next.id : undefined)
            .pipe(store.change("toThread.recordWait"));

    const signed = message.signature && {
      signature: message.signature,
      expected: composeSignedMailReply({
        ...message,
        scope: "sender",
        mailId: mail.id,
        title: mail.envelope.draft.title,
        messages: saidBefore(said, message),
      }),
    };
    if ("moved" in received) {
      const { environmentId, threadId } = received.moved;
      const words = passedOn(
        whatWasAnswered(mail),
        messageFrom(mail, said, paths, message, new Map(), (yield* clock.current)?.timeZone),
        reception.machine,
        message.surface,
      );
      const clientRequestId = `${MAIL_REPLY_ID}${message.id}`;
      if (
        !(yield* reception.passToMovedThread(
          received,
          clientRequestId,
          words,
          noteWait,
          signed,
          message.surface,
        ))
      ) {
        return yield* nobody("thread_deleted");
      }
      const arrival: MailArrival = {
        reached: "moved_thread",
        at: yield* nowIso,
        thread: { environmentId, threadId },
      };
      return arrival;
    }

    const { attached, verifiedAttachments } = yield* attachments.fetch({
      mailbox: mail.mailbox,
      key: mail.key,
      mailId: mail.id,
      threadId: mail.threadId,
      message,
    });
    const now = yield* reception.receive(mail.threadId);
    if (typeof now === "string" || "moved" in now) return null;
    yield* reception
      .sayAsUser(now.here, {
        commandId: commandIdOf(next),
        messageId: `${MAIL_REPLY_ID}${message.id}`,
        surface: message.surface,
        message: messageFrom(
          mail,
          said,
          paths,
          message,
          attached,
          (yield* clock.current)?.timeZone,
        ),
        attachments: [...attached.values()],
        claimClick: clickIn(mail, said, next),
        signed: signed && {
          signature: signed.signature,
          expected: { ...signed.expected, attachments: verifiedAttachments },
        },
        noteWait,
      })
      .pipe(
        Effect.tapErrorTag("OrchestratorCommandPreviouslyRejectedError", () =>
          store.countRefusal(message.id).pipe(store.keep("toThread.countRefusal")),
        ),
      );
    const arrival: MailArrival = { reached: "thread", at: yield* nowIso };
    return arrival;
  });

  const tellReturned = Effect.fn("MailToThread.tellReturned")(function* (
    { id: mailId, threadId, closing, envelope }: OutboxStore.OutgoingMail,
    { refusals }: OutboxStore.ReturnToTell,
  ) {
    if (threadId === null || closing?.outcome !== "returned") return true;
    const commandId = CommandId.make(`server:${MAIL_RETURNED_ID}${mailId}:${refusals}`);
    if ((yield* reception.acceptedAt(commandId)) !== null) return true;
    const received = yield* reception.receive(threadId);
    if (received === "nobody") return true;
    if (received === "hold") return false;
    const { title } = envelope.draft;
    const { policyAgentWords } = closing;
    const text = (sentFrom: string | null) =>
      mailReturnedMessage({ mailId, title, policyAgentWords, sentFrom });
    const messageId = `${MAIL_RETURNED_ID}${mailId}`;
    if ("moved" in received) {
      yield* reception.passToMovedThread(received, messageId, text(reception.machine));
      return true;
    }
    yield* reception.unarchived(received.here);
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId,
        messageId: MessageId.make(messageId),
        threadId,
        createdBy: "agent",
        creationSource: "server",
        text: text(null),
        attachments: [],
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: `Mail returned: ${title}`,
          detail: policyAgentWords,
        },
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(
        Effect.tapErrorTag("OrchestratorCommandPreviouslyRejectedError", () =>
          store.countReturnRefusal(mailId).pipe(store.keep("toThread.countReturnRefusal")),
        ),
      );
    return true;
  });

  const deliverAll = Effect.fn("MailToThread.deliverAll")(function* (mailId: MailId) {
    const heldForSignature = new Set<MailMessageId>();
    while (true) {
      const { mail, said, returned } = yield* Effect.all({
        mail: store.mail(mailId),
        said: store.said(mailId),
        returned: store.returnToTell(mailId),
      }).pipe(store.read("toThread.mail"));
      if (mail === null) return "all_arrived" as const;
      if (returned !== null) {
        if (!(yield* tellReturned(mail, returned))) return "held" as const;
        yield* store.returnTold(mailId, yield* nowIso).pipe(store.change("toThread.returnTold"));
        continue;
      }
      const next = said.find(
        (each) =>
          each.by === "user" &&
          each.arrival === null &&
          (heldForSignature.size === 0 ||
            (each.message.signature !== undefined && !heldForSignature.has(each.id))),
      );
      if (next?.by !== "user")
        return heldForSignature.size > 0 ? ("held" as const) : ("all_arrived" as const);
      const sentTo = mail.threadId === null ? [] : [mail.threadId];
      if (next.wait !== null && (yield* reception.isOver(next.wait, sentTo))) {
        yield* store.recordWait(mailId, null).pipe(store.change("toThread.waitIsOver"));
        continue;
      }
      const arrival = yield* deliver(mail, said, next).pipe(
        Effect.catchTags({
          SignedOnlyRejectionError: ({ signedOnly }) =>
            Effect.as(
              next.wait?.reason === "signed_only"
                ? Effect.void
                : Effect.logWarning(
                    "mail reply refused while Signed only is on; waiting to retry",
                    {
                      mailId,
                      reason: signedOnly.reason,
                    },
                  ),
              "signed_only" as const,
            ),
        }),
      );
      if (arrival === "signed_only") {
        heldForSignature.add(next.id);
        continue;
      }
      if (arrival === null) return "held" as const;
      yield* store
        .recordArrival(next.id, arrival)
        .pipe(
          Effect.andThen(
            awaitsAnAnswer(mail, next, arrival, said)
              ? store.awaitTurn(mailId, next.id)
              : Effect.void,
          ),
          store.change("toThread.recordArrival"),
        );
    }
  });

  yield* forkParked(
    keepDelivering({
      changes: store.changes,
      waiting: store.mailsForThreads.pipe(
        store.read("toThread.mailsForThreads"),
        Effect.map((ready) => ({ ready, nextAt: null })),
      ),
      deliverAll,
      undelivered: "the user's message didn't reach its thread yet",
    }),
  );
});

export const layer = Layer.effectDiscard(make);
