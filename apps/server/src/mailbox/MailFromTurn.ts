import {
  type MailId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { growingPause, keepDelivering } from "./deliveryLoop.ts";
import * as MailOutbox from "./MailOutbox.ts";
import { MAIL_REPLY_ID } from "./mailReplyMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";

const ANSWER_MAX_CHARS = 90_000;

const { isTerminalRunStatus } = ThreadManagementService;

type Message = OrchestrationV2ConversationMessage;

const isEnd = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" && isTerminalRunStatus(event.payload.status);

const isAnswer = (message: Message) =>
  message.role === "assistant" &&
  message.notification === undefined &&
  message.workflowScript !== true &&
  message.text.trim() !== "";

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const outbox = yield* MailOutbox.MailOutbox;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const answerIn = Effect.fn("MailFromTurn.answerIn")(function* (
    { id: mailId, threadId, lostAt }: OutboxStore.OutgoingMail,
    { messageId }: OutboxStore.AwaitedTurn,
  ) {
    const thread = threadId && (yield* threads.getThreadShell(threadId));
    const isGone = thread === null || thread.deletedAt !== null || lostAt !== null;
    if (isGone || thread.handoff?.state === "departed") return null;

    const askedId = MessageId.make(`${MAIL_REPLY_ID}${messageId}`);
    const { runs } = yield* threads.getThreadRecords(thread.id, ["runs"]);
    const run = runs.find(({ userMessageId }) => userMessageId === askedId);
    if (run === undefined) return null;
    if (!isTerminalRunStatus(run.status)) return "not_yet" as const;
    if (run.status !== "completed") return null;

    const { messages, turnItems } = yield* threads.getThreadRecords(
      thread.id,
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        messageRoles: ["assistant"],
        turnItemRunIds: [run.id],
        turnItemTypes: ["user_message", "notification", "assistant_message"],
      },
    );
    const readMore = turnItems.some(
      (item) =>
        item.type === "notification" ||
        (item.type === "user_message" && item.messageId !== askedId),
    );
    if (readMore) return null;
    const hasReplied = yield* store
      .agentRepliedSince(mailId, messageId)
      .pipe(store.read("fromTurn.agentRepliedSince"));
    if (hasReplied) return null;
    const { resultRun } = yield* threads.waitForThread({
      projectId: thread.projectId,
      threadId: thread.id,
      runId: run.id,
      untilDelegatedWorkSettled: true,
      timeoutMs: 1,
    });
    if (resultRun?.id !== run.id) return null;

    const answers = new Map(messages.filter(isAnswer).map((message) => [message.id, message]));
    return (
      turnItems
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .flatMap((item) =>
          item.type === "assistant_message" ? (answers.get(item.messageId) ?? []) : [],
        )
        .at(-1) ?? null
    );
  });

  const lookAt = Effect.fn("MailFromTurn.lookAt")(function* (
    mail: OutboxStore.OutgoingMail,
    turn: OutboxStore.AwaitedTurn,
  ) {
    const answer = yield* answerIn(mail, turn);
    if (answer === "not_yet") {
      return yield* store.turnGoesOn(turn).pipe(store.change("fromTurn.turnGoesOn"));
    }
    if (answer !== null) {
      yield* outbox
        .reply({
          caller: { origin: "internal", threadId: answer.threadId },
          mailId: mail.id,
          said: { body: truncate(answer.text, ANSWER_MAX_CHARS) },
          clientRequestId: OutboxStore.turnAnswerIdOf(mail.id, answer.id),
        })
        .pipe(
          Effect.catchTags({
            MailAlreadyClosedError: () => Effect.void,
            MailRequestReusedError: () => Effect.void,
          }),
        );
    }
    yield* store.turnSettled(turn).pipe(store.change("fromTurn.turnSettled"));
  });

  const lookAtAll = Effect.fn("MailFromTurn.lookAtAll")(function* (mailId: MailId) {
    const { mail, turns } = yield* Effect.all({
      mail: store.mail(mailId),
      turns: store.awaitedTurns(mailId),
    }).pipe(store.read("fromTurn.mail"));
    if (mail !== null) yield* Effect.forEach(turns, (turn) => lookAt(mail, turn));
    return "all_arrived" as const;
  });

  const mayHaveEnded = (threadId: ThreadId | null) =>
    store.turnsMayHaveEnded(threadId).pipe(store.change("fromTurn.turnsMayHaveEnded"));

  const hearOfEnds = Effect.gen(function* () {
    const hearing = yield* threads.streamDomainEvents.pipe(
      Stream.filter(isEnd),
      Stream.runForEach(({ threadId }) =>
        store.awaitsTurnIn(threadId).pipe(
          store.read("fromTurn.awaitsTurnIn"),
          Effect.flatMap((awaits) => (awaits ? mayHaveEnded(threadId) : Effect.void)),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* mayHaveEnded(null);
    yield* Fiber.join(hearing);
  }).pipe(Effect.scoped);

  const keepHearing = Effect.gen(function* () {
    let failures = 0;
    while (true) {
      const exit = yield* Effect.exit(hearOfEnds);
      if (Exit.isSuccess(exit)) return;
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
      const log = failures === 0 ? Effect.logWarning : Effect.logDebug;
      yield* log("the turns that answer mail can't be followed", exit.cause);
      yield* Effect.sleep(growingPause(failures));
      failures++;
    }
  });

  yield* forkParked(keepHearing);
  yield* forkParked(
    keepDelivering({
      changes: store.changes,
      waiting: store.mailsWithTurnNews.pipe(
        store.read("fromTurn.mailsWithTurnNews"),
        Effect.map((ready) => ({ ready, nextAt: null })),
      ),
      deliverAll: lookAtAll,
      undelivered: "an agent's answer in its thread didn't reach its mail yet",
    }),
  );
});

export const layer = Layer.effectDiscard(make);
