import {
  CommandId,
  type IsoDateTime,
  type MailMessageId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { truncate } from "@t3tools/shared/String";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { growingPause, keepDelivering } from "./deliveryLoop.ts";
import * as MailOutbox from "./MailOutbox.ts";
import { mailReminderMessage } from "./mailReminderMessage.ts";
import { MAIL_REPLY_ID } from "./mailReplyMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";
import { makeThreadReception } from "./threadReception.ts";

const ANSWER_MAX_CHARS = 90_000;
const MAIL_REMINDER_ID = "mail-reminder:";
const LOOKS_AGAIN_AFTER = { minutes: 10 };
const HOLDS_AT_MOST = { hours: 1 };

const ENDED_BADLY: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
]);

const { isTerminalRunStatus } = ThreadManagementService;

type Message = OrchestrationV2ConversationMessage;

type TurnEnd =
  | { readonly is: "over" }
  | { readonly is: "going_on"; readonly lookAt: IsoDateTime | null }
  | { readonly is: "answer"; readonly message: Message }
  | { readonly is: "unanswered"; readonly mail: OutboxStore.OutgoingMail };

const over: TurnEnd = { is: "over" };

const reminderCommandId = (reminder: string) =>
  CommandId.make(`server:${MAIL_REMINDER_ID}${reminder}`);

const isEnd = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" && isTerminalRunStatus(event.payload.status);

const mayBeReminded = (thread: OrchestrationV2ThreadShell) =>
  thread.latestRunStopRequested !== true &&
  !ENDED_BADLY.has(thread.status) &&
  thread.archivedAt === null &&
  thread.settledAt === null &&
  thread.settledOverride !== "settled";

const isAnswer = (message: Message) =>
  message.role === "assistant" &&
  message.notification === undefined &&
  message.workflowScript !== true &&
  message.text.trim() !== "";

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const outbox = yield* MailOutbox.MailOutbox;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const reception = yield* makeThreadReception;
  const random = yield* SecureRandom.SecureRandom;

  const settle = (turns: ReadonlyArray<OutboxStore.AwaitedTurn>) =>
    store.turnsSettled(turns).pipe(store.change("fromTurn.turnsSettled"));

  const lastWordsIn = Effect.fn("MailFromTurn.lastWordsIn")(function* (
    run: OrchestrationV2Run,
    askedId: MessageId,
  ) {
    const { messages, turnItems } = yield* threads.getThreadRecords(
      run.threadId,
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

  const workOf = Effect.fn("MailFromTurn.workOf")(function* (
    thread: OrchestrationV2ThreadShell,
    askedId: MessageId,
  ) {
    const { messages, runs, providerThreads, turnItems } = yield* threads.getThreadRecords(
      thread.id,
      ["messages", "runs", "providerThreads", "turnItems"],
      {
        messageIds: [askedId],
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: ["pending", "running", "waiting"],
      },
    );
    const run = runs.find(({ id }) => id === messages[0]?.runId);
    if (run === undefined) return null;
    const since = runs.filter(({ ordinal }) => ordinal >= run.ordinal);
    const openTasks = derivePendingBackgroundWork({
      latestRun: run,
      runs,
      hasActiveRun: false,
      providerThreads,
      turnItems,
      activeProviderThreadId: thread.activeProviderThreadId,
    }).filter(({ runId }) => runId === undefined || since.some(({ id }) => id === runId));
    return {
      run,
      leftOpen: openTasks.some(({ runId }) => runId === undefined || runId === run.id),
      hasQueued: since.some(({ status }) => status === "queued"),
      isRunning: since.some(({ status }) => status !== "queued" && !isTerminalRunStatus(status)),
      hasOpenTasks: openTasks.length > 0,
    };
  });

  const endOf = Effect.fn("MailFromTurn.endOf")(function* (
    thread: OrchestrationV2ThreadShell,
    { mailId, messageId, lookAt }: OutboxStore.AwaitedTurn,
  ) {
    const { mail, hasReplied } = yield* Effect.all({
      mail: store.mail(mailId),
      hasReplied: store.agentRepliedSince(mailId, messageId),
    }).pipe(store.read("fromTurn.mail"));
    if (mail === null || mail.lostAt !== null || mail.closing !== null || hasReplied) return over;

    const askedId = MessageId.make(`${MAIL_REPLY_ID}${messageId}`);
    const work = yield* workOf(thread, askedId);
    if (work === null) return over;
    const { run, leftOpen, hasQueued, isRunning, hasOpenTasks } = work;
    if (!isTerminalRunStatus(run.status)) return { is: "going_on", lookAt: null } as const;

    const now = yield* DateTime.now;
    const { resultRun } = yield* threads.waitForThread({
      projectId: thread.projectId,
      threadId: thread.id,
      runId: run.id,
      untilDelegatedWorkSettled: true,
      timeoutMs: 1,
    });
    const goesOn = {
      is: "going_on",
      lookAt: DateTime.formatIso(DateTime.add(now, LOOKS_AGAIN_AFTER)),
    } as const;
    if (resultRun === undefined) return goesOn;
    if (resultRun.status !== "completed") return over;

    const hadAllItsWords =
      run.userMessageId === askedId && resultRun.id === run.id && !leftOpen && lookAt === null;
    const message = hadAllItsWords ? yield* lastWordsIn(run, askedId) : null;
    if (message !== null) return { is: "answer", message } as const;

    if (isRunning) return goesOn;
    const holdsUntil = DateTime.min(
      DateTime.add(resultRun.completedAt ?? now, LOOKS_AGAIN_AFTER),
      DateTime.add(run.completedAt ?? now, HOLDS_AT_MOST),
    );
    return (hasQueued || hasOpenTasks) && DateTime.isLessThan(now, holdsUntil)
      ? ({ is: "going_on", lookAt: DateTime.formatIso(holdsUntil) } as const)
      : ({ is: "unanswered", mail } as const);
  });

  const carry = Effect.fn("MailFromTurn.carry")(function* (
    { mailId }: OutboxStore.AwaitedTurn,
    { id, threadId, text }: Message,
  ) {
    yield* outbox
      .reply({
        caller: { origin: "internal", threadId },
        mailId,
        said: { body: truncate(text, ANSWER_MAX_CHARS) },
        clientRequestId: OutboxStore.turnAnswerIdOf(mailId, id),
      })
      .pipe(
        Effect.catchTags({
          MailAlreadyClosedError: () => Effect.void,
          MailRequestReusedError: () => Effect.void,
        }),
      );
  });

  const wordsIn = Effect.fn("MailFromTurn.wordsIn")(function* (
    { id: mailId, envelope }: OutboxStore.OutgoingMail,
    messageIds: ReadonlySet<MailMessageId>,
  ) {
    const said = yield* store.said(mailId).pipe(store.read("fromTurn.said"));
    return {
      mailId,
      title: envelope.draft.title,
      questions: said.flatMap((each) =>
        each.by === "agent" ? (each.message.questions ?? []) : [],
      ),
      replies: said.flatMap((each) =>
        each.by === "user" && messageIds.has(each.id) ? [each.message.reply] : [],
      ),
    };
  });

  const remind = Effect.fn("MailFromTurn.remind")(function* (
    threadId: ThreadId,
    turns: ReadonlyArray<OutboxStore.AwaitedTurn>,
    mails: ReadonlyArray<OutboxStore.OutgoingMail>,
  ) {
    const received = yield* reception.receive(threadId);
    if (received === "hold") return "held" as const;
    if (received !== "nobody" && "here" in received && mayBeReminded(received.here)) {
      const messageIds = new Set(turns.map(({ messageId }) => messageId));
      const text = mailReminderMessage(
        yield* Effect.forEach(mails, (mail) => wordsIn(mail, messageIds)),
      );
      const reminder = yield* random.uuidV4();
      yield* store.claimReminder(turns, reminder).pipe(store.change("fromTurn.claimReminder"));
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: reminderCommandId(reminder),
        messageId: MessageId.make(`${MAIL_REMINDER_ID}${reminder}`),
        threadId,
        createdBy: "agent",
        creationSource: "server",
        text,
        attachments: [],
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary:
            mails.length === 1
              ? `Mail not answered yet: ${mails[0]!.envelope.draft.title}`
              : `${mails.length} mails not answered yet`,
        },
        dispatchMode: { type: "queue_after_active" },
      });
    }
    yield* settle(turns);
    return "all_arrived" as const;
  });

  const lookAt = Effect.fn("MailFromTurn.lookAt")(function* (
    thread: OrchestrationV2ThreadShell,
    turn: OutboxStore.AwaitedTurn,
  ) {
    const wasReminded =
      turn.reminder !== null &&
      (yield* reception.acceptedAt(reminderCommandId(turn.reminder))) !== null;
    const end = wasReminded ? over : yield* endOf(thread, turn);
    switch (end.is) {
      case "unanswered":
        return [{ turn, mail: end.mail }];
      case "going_on":
        yield* store.turnGoesOn(turn, end.lookAt).pipe(store.change("fromTurn.turnGoesOn"));
        return [];
      case "answer":
        yield* carry(turn, end.message);
        yield* settle([turn]);
        return [];
      case "over":
        yield* settle([turn]);
        return [];
    }
  });

  const lookAtAll = Effect.fn("MailFromTurn.lookAtAll")(function* (threadId: ThreadId) {
    const turns = yield* store.awaitedTurns(threadId).pipe(store.read("fromTurn.awaitedTurns"));
    const thread = yield* threads.getThreadShell(threadId);
    const isHere =
      thread !== null && thread.deletedAt === null && thread.handoff?.state !== "departed";
    if (!isHere) {
      yield* settle(turns);
      return "all_arrived" as const;
    }
    const unanswered = (yield* Effect.forEach(turns, (turn) => lookAt(thread, turn))).flat();
    if (unanswered.length === 0) return "all_arrived" as const;
    return yield* remind(
      threadId,
      unanswered.map(({ turn }) => turn),
      [...new Map(unanswered.map(({ mail }) => [mail.id, mail])).values()],
    );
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
      waiting: Effect.flatMap(DateTime.now, (now) =>
        store
          .threadsWithTurnNews(DateTime.formatIso(now))
          .pipe(store.read("fromTurn.threadsWithTurnNews")),
      ),
      deliverAll: lookAtAll,
      undelivered: "a turn that took in mail wasn't followed up yet",
    }),
  );
});

export const layer = Layer.effectDiscard(make);
