import {
  CommandId,
  type MailArrival,
  type MailId,
  type MailUserMessage,
  type MailWait,
  type OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";

import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { keepDelivering } from "./deliveryLoop.ts";
import {
  asTheUserSeesIt,
  type MailRecord,
  messagesOf,
  type PolicyQuestion,
  userSaidWith,
} from "./mailRecord.ts";
import { MAIL_REPLY_ID, mailReplyMessage } from "./mailReplyMessage.ts";
import * as MailStore from "./MailStore.ts";
import {
  composeSignedMailReply,
  replyForPolicyAgent,
  replyForSender,
} from "@t3tools/shared/mailReplySignedText";
import { talkWithPolicyAgent } from "./policyAnswer.ts";
import {
  LINK_ACCESS_CODES,
  makeThreadReception,
  type NoteWait,
  passedOn,
} from "./threadReception.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const POLICY_REPLY_ID = `${MAIL_REPLY_ID}policy-agent:`;

const messageOf = (
  record: MailRecord,
  { question }: PolicyQuestion,
  { bundle: _, ...message }: MailUserMessage,
) => {
  const reply = replyForPolicyAgent(message.reply, question.id);
  if (reply === null) return null;
  const earlier = messagesOf(asTheUserSeesIt(record)).filter(({ seq }) => seq < message.seq);
  const signed = message.policySignature && {
    signature: message.policySignature,
    expected: composeSignedMailReply({
      ...message,
      scope: "policy_agent",
      mailId: record.id,
      title: record.envelope.draft.title,
      question,
      reply,
    }),
  };
  const body = mailReplyMessage({
    writtenBy: "policy_agent",
    mailId: record.id,
    title: record.envelope.draft.title,
    earlier: talkWithPolicyAgent(earlier, question),
    message: { ...message, reply },
    originalPath: () => undefined,
    attached: new Map(),
  });
  return { body, signed };
};

const make = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
  const settings = yield* ServerSettingsService;
  const reception = yield* makeThreadReception;

  const intoOneOf = Effect.fn("MailToPolicyAgent.intoOneOf")(function* (
    threadIds: ReadonlySet<ThreadId>,
    { body: message, signed }: NonNullable<ReturnType<typeof messageOf>>,
    { id, surface }: MailUserMessage,
    refusals: number,
    noteWait: NoteWait,
  ) {
    const messageId = `${POLICY_REPLY_ID}${id}`;
    const commandId = CommandId.make(`server:${messageId}:${refusals}`);
    const inThread = (at: string): MailArrival => ({ reached: "thread", at });
    const acceptedBefore = yield* reception.acceptedAt(commandId);
    if (acceptedBefore !== null) return inThread(acceptedBefore);
    const refusedByLink: Array<OrchestratorMcpFailure> = [];
    const noteSignedOnly: NoteWait = (wait) =>
      refusedByLink.length === 0 ? noteWait(wait) : Effect.void;
    for (const threadId of threadIds) {
      const received = yield* reception.receive(threadId);
      if (received === "hold") return null;
      if (received === "nobody") continue;
      if ("here" in received) {
        yield* reception
          .sayAsUser(received.here, {
            commandId,
            messageId,
            surface,
            message,
            signed,
            noteWait: noteSignedOnly,
          })
          .pipe(
            Effect.tapErrorTag("OrchestratorCommandPreviouslyRejectedError", () =>
              store.policyAgentRefused(id).pipe(store.keep("toPolicyAgent.refused")),
            ),
          );
        return inThread(yield* nowIso);
      }
      const words = passedOn(
        "a question that this thread put to them in a mail",
        message,
        reception.machine,
        surface,
      );
      const isPassedOn = yield* reception
        .passToMovedThread(received, messageId, words, noteWait, signed, surface)
        .pipe(
          Effect.catchTags({
            OrchestratorMcpFailure: (failure) => {
              if (!LINK_ACCESS_CODES.has(failure.code)) return Effect.fail(failure);
              refusedByLink.push(failure);
              return Effect.succeed(false);
            },
          }),
        );
      if (isPassedOn) {
        const { environmentId, threadId: movedTo } = received.moved;
        const arrival: MailArrival = {
          reached: "moved_thread",
          at: yield* nowIso,
          thread: { environmentId, threadId: movedTo },
        };
        return arrival;
      }
    }
    if (refusedByLink[0] !== undefined) return yield* refusedByLink[0];
    const nobody: MailArrival = { reached: "nobody", at: yield* nowIso, reason: "thread_deleted" };
    return nobody;
  });

  const deliverNext = Effect.fn("MailToPolicyAgent.deliverNext")(function* (mailId: MailId) {
    const next = yield* Effect.gen(function* () {
      const now = yield* nowIso;
      const waiting = yield* store.nextForPolicyAgent(mailId, now);
      if (waiting === null) return null;
      yield* store.markHandedOut([waiting.messageId], now);
      return { ...waiting, record: yield* store.load(mailId, now) };
    }).pipe(store.keep("toPolicyAgent.next"));
    if (next === null) return "all_arrived" as const;
    const { messageId, refusals, record } = next;
    const said = userSaidWith(record, messageId);
    const asked = record.policyQuestion;
    const message = said && asked && messageOf(record, asked, said.message);
    if (!said || !asked || !message) {
      return yield* Effect.die(new Error(`Message ${messageId} answers no policy question`));
    }

    const { mailbox } = yield* settings.getSettings;
    const threadIds = new Set([
      asked.askedBy,
      ...(message.signed || mailbox.screenerThreadId === null ? [] : [mailbox.screenerThreadId]),
    ]);
    const isOnlyForPolicyAgent = replyForSender(said.message.reply, asked.question.id) === null;
    const { policyAnswer } = said;
    const noted = policyAnswer?.reached === "not_yet" ? policyAnswer.waits : undefined;
    const noteWait = Effect.fn("MailToPolicyAgent.noteWait")(function* (wait: MailWait | null) {
      if (Equal.equals(wait, noted)) return;
      const now = yield* nowIso;
      yield* Effect.gen(function* () {
        yield* store.policyAgentWaits(messageId, wait);
        if (isOnlyForPolicyAgent) yield* store.recordWait(messageId, wait);
        yield* store.update(yield* store.load(mailId, now), {}, now);
      }).pipe(
        Effect.catchTags({ MailNotFoundError: () => Effect.void }),
        store.change("toPolicyAgent.recordWait"),
      );
    });
    if (noted !== undefined && (yield* reception.isOver(noted, threadIds))) {
      yield* noteWait(null);
      return "again" as const;
    }
    const arrival = yield* intoOneOf(threadIds, message, said.message, refusals, noteWait);
    if (arrival === null) return "held" as const;
    if (arrival.reached === "nobody") {
      yield* Effect.logWarning("the user's answer reaches no policy thread: it is deleted", {
        mailId,
      });
    }

    yield* Effect.gen(function* () {
      const now = yield* nowIso;
      yield* store.policyAgentHasIt(messageId, arrival);
      const current = yield* store.load(mailId, now);
      if (!isOnlyForPolicyAgent) {
        yield* store.update(current, {}, now);
        return;
      }
      yield* store.update(yield* store.recordArrival(current, messageId, arrival), {}, now);
      yield* store.event(mailId, "delivered", now, { messageId });
    }).pipe(store.change("toPolicyAgent.arrived"));
    return "again" as const;
  });

  const deliverAll = Effect.fn("MailToPolicyAgent.deliverAll")(function* (mailId: MailId) {
    while (true) {
      const went = yield* deliverNext(mailId);
      if (went !== "again") return went;
    }
  });

  yield* forkParked(
    keepDelivering({
      changes: store.changes,
      waiting: Effect.flatMap(nowIso, store.waitingForPolicyAgent).pipe(
        store.read("toPolicyAgent.waiting"),
      ),
      deliverAll,
      undelivered: "the user's answer didn't reach the policy thread yet",
    }),
  );
});

export const layer = Layer.effectDiscard(make);
