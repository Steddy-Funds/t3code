import {
  CommandId,
  type IsoDateTime,
  type MailMessageId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isAutoSettlementCandidate } from "../orchestration-v2/ThreadSettlementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as UserClock from "../userClock/UserClock.ts";
import { growingPause, keepDelivering } from "./deliveryLoop.ts";
import { mailReminderMessage } from "./mailReminderMessage.ts";
import { isMailChat, MAIL_REPLY_ID } from "./mailReplyMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";
import { makeThreadReception } from "./threadReception.ts";

const MAIL_REMINDER_ID = "mail-reminder:";
const LOOKS_AGAIN_AFTER = { minutes: 10 };
const HOLDS_AT_MOST = { hours: 1 };

const ENDED_BADLY: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
]);

const { isTerminalRunStatus } = ThreadManagementService;

type TurnEnd =
  | { readonly is: "over" }
  | { readonly is: "going_on"; readonly lookAt: IsoDateTime | null }
  | { readonly is: "unanswered"; readonly mail: OutboxStore.OutgoingMail };

const over: TurnEnd = { is: "over" };

const reminderCommandId = (reminder: string) =>
  CommandId.make(`server:${MAIL_REMINDER_ID}${reminder}`);

const isEnd = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" && isTerminalRunStatus(event.payload.status);

const isSettled = (thread: OrchestrationV2ThreadShell) =>
  thread.settledAt !== null || thread.settledOverride === "settled";

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const terminals = yield* TerminalManager.TerminalManager;

  const reception = yield* makeThreadReception;
  const clock = yield* UserClock.UserClock;
  const random = yield* SecureRandom.SecureRandom;

  const settle = (turns: ReadonlyArray<OutboxStore.AwaitedTurn>) =>
    store.turnsSettled(turns).pipe(store.change("fromTurn.turnsSettled"));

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
      hasQueued: since.some(({ status }) => status === "queued"),
      isRunning: since.some(({ status }) => status !== "queued" && !isTerminalRunStatus(status)),
      hasOpenTasks: openTasks.length > 0,
    };
  });

  const endOf = Effect.fn("MailFromTurn.endOf")(function* (
    thread: OrchestrationV2ThreadShell,
    { mailId, messageId }: OutboxStore.AwaitedTurn,
  ) {
    const { mail, hasReplied, pendingDone } = yield* Effect.all({
      mail: store.mail(mailId),
      hasReplied: store.agentRepliedSince(mailId, messageId),
      pendingDone: store.pendingDoneCovers(mailId, messageId),
    }).pipe(store.read("fromTurn.mail"));
    if (mail === null || mail.lostAt !== null || mail.closing !== null || hasReplied) return over;
    if (pendingDone) return { is: "going_on", lookAt: null } as const;

    const askedId = MessageId.make(`${MAIL_REPLY_ID}${messageId}`);
    const work = yield* workOf(thread, askedId);
    if (work === null) return over;
    const { run, hasQueued, isRunning, hasOpenTasks } = work;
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
    if (run.status !== "completed" && resultRun.status !== "completed") return over;

    if (isRunning) return goesOn;
    if ((hasQueued || hasOpenTasks) && isSettled(thread)) return over;
    const holdsUntil = DateTime.min(
      DateTime.add(resultRun.completedAt ?? now, LOOKS_AGAIN_AFTER),
      DateTime.add(run.completedAt ?? now, HOLDS_AT_MOST),
    );
    return (hasQueued || hasOpenTasks) && DateTime.isLessThan(now, holdsUntil)
      ? ({ is: "going_on", lookAt: DateTime.formatIso(holdsUntil) } as const)
      : ({ is: "unanswered", mail } as const);
  });

  const wordsIn = Effect.fn("MailFromTurn.wordsIn")(function* (
    { id: mailId, envelope }: OutboxStore.OutgoingMail,
    messageIds: ReadonlySet<MailMessageId>,
  ) {
    const said = yield* store.said(mailId).pipe(store.read("fromTurn.said"));
    const last = said.findLastIndex((each) => messageIds.has(each.id));
    return {
      mailId,
      title: envelope.draft.title,
      waitingReply: OutboxStore.waitingReplyOf(said),
      questions: said.flatMap((each) =>
        each.by === "agent" && OutboxStore.inConversation(each)
          ? (each.message.questions ?? [])
          : [],
      ),
      replies: said.flatMap((each, index) =>
        each.by === "user" &&
        (messageIds.has(each.id) || (!each.answered && index < last && isMailChat(each.message)))
          ? [each.message]
          : [],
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
    const here = received !== "nobody" && "here" in received ? received.here : null;
    if (here?.archivedAt === null && ENDED_BADLY.has(here.status)) {
      yield* Effect.forEach(turns, (turn) => store.turnGoesOn(turn, null), { discard: true }).pipe(
        store.change("fromTurn.waitForNextTurn"),
      );
      return "all_arrived" as const;
    }
    const messageIds = new Set(turns.map(({ messageId }) => messageId));
    const timeZone = (yield* clock.current)?.timeZone;
    const words = Effect.forEach(mails, (mail) => wordsIn(mail, messageIds));
    if (received !== "nobody" && "moved" in received) {
      yield* reception.passToMovedThread(
        received,
        `${MAIL_REMINDER_ID}${turns[0]!.messageId}`,
        mailReminderMessage(yield* words, { from: reception.machine, timeZone }),
      );
    } else if (here?.archivedAt === null && here.latestRunStopRequested !== true) {
      const text = mailReminderMessage(yield* words, { timeZone });
      const reminder = yield* random.uuidV4();
      const restoreAt = here.settledAt === null ? null : DateTime.formatIso(here.settledAt);
      yield* store
        .claimReminder(turns, reminder, restoreAt)
        .pipe(store.change("fromTurn.claimReminder"));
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
      if (restoreAt !== null) return "all_arrived" as const;
    }
    yield* settle(turns);
    return "all_arrived" as const;
  });

  const afterReminder = Effect.fn("MailFromTurn.afterReminder")(function* (
    thread: OrchestrationV2ThreadShell,
    { reminder, restoreAt }: OutboxStore.AwaitedTurn,
  ) {
    if (restoreAt === null || reminder === null || thread.handoff != null) return over;
    const id = MessageId.make(`${MAIL_REMINDER_ID}${reminder}`);
    const work = yield* workOf(thread, id);
    if (work === null) return over;
    const { run, hasOpenTasks, hasQueued, isRunning } = work;
    if (!isTerminalRunStatus(run.status)) return { is: "going_on", lookAt: null } as const;
    if (run.status !== "completed" || run.id !== thread.latestRunId) return over;
    if (hasOpenTasks || hasQueued || isRunning || thread.snoozedUntil != null) return over;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (!isAutoSettlementCandidate(thread, now)) return over;
    const {
      thread: { quickActions, composerPanel },
      messages,
      nodes,
      runtimeRequests,
    } = yield* threads.getThreadRecords(thread.id, ["messages", "nodes", "runtimeRequests"], {
      messageRunIds: [run.id],
      messageRoles: ["user"],
      nodeRunId: run.id,
      omitSettledLeafNodes: true,
      runtimeRequestStatuses: ["resolved"],
    });
    if (quickActions != null || composerPanel != null) return over;
    if (messages.some((message) => message.id !== id)) return over;
    const inRun = new Set(nodes.map(({ id }) => id));
    if (
      runtimeRequests.some(
        ({ nodeId, kind }) =>
          inRun.has(nodeId) && kind !== "dynamic_tool_call" && kind !== "auth_refresh",
      )
    )
      return over;
    if (yield* terminals.hasActiveSubprocess({ threadId: thread.id })) return over;
    const restore = threads.dispatch({
      type: "thread.auto-settle",
      commandId: CommandId.make(`server:mail-reminder:settle:${reminder}`),
      threadId: thread.id,
      snapshotAt: thread.updatedAt,
      settledAt: DateTime.makeUnsafe(restoreAt),
    });
    yield* restore.pipe(
      Effect.catchTags({
        OrchestratorDispatchError: () => Effect.void,
        OrchestratorCommandPreviouslyRejectedError: () => Effect.void,
      }),
    );
    return over;
  });

  const lookAt = Effect.fn("MailFromTurn.lookAt")(function* (
    thread: OrchestrationV2ThreadShell,
    turn: OutboxStore.AwaitedTurn,
  ) {
    const wasReminded =
      turn.reminder !== null &&
      (yield* reception.acceptedAt(reminderCommandId(turn.reminder))) !== null;
    const end = yield* wasReminded ? afterReminder(thread, turn) : endOf(thread, turn);
    switch (end.is) {
      case "unanswered":
        return [{ turn, mail: end.mail }];
      case "going_on":
        yield* store.turnGoesOn(turn, end.lookAt).pipe(store.change("fromTurn.turnGoesOn"));
        return [];
      case "over":
        yield* settle([turn]);
        return [];
    }
  });

  const lookAtAll = Effect.fn("MailFromTurn.lookAtAll")(function* (threadId: ThreadId) {
    const turns = yield* store.awaitedTurns(threadId).pipe(store.read("fromTurn.awaitedTurns"));
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || thread.deletedAt !== null) {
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
