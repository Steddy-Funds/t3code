import {
  type MailId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { truncate } from "@t3tools/shared/String";
import * as Cause from "effect/Cause";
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
import { MAIL_REPLY_ID } from "./mailReplyMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";
import { answerTo, runsOfTurn, turnOf } from "./turnAnswer.ts";

const ANSWER_MAX_CHARS = 90_000;

const { isTerminalRunStatus } = ThreadManagementService;

const isEnd = (event: OrchestrationV2DomainEvent) => {
  switch (event.type) {
    case "run.updated":
      return isTerminalRunStatus(event.payload.status);
    case "subagent.updated":
      return !subagentHoldsCompletion(event.payload);
    case "provider-thread.updated":
      return !backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? []);
    default:
      return false;
  }
};

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const outbox = yield* MailOutbox.MailOutbox;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const settle = (turn: OutboxStore.AwaitedTurn) =>
    store
      .turnSettled(turn)
      .pipe(store.change("fromTurn.turnSettled"), Effect.as("all_arrived" as const));

  const goesOn = (turn: OutboxStore.AwaitedTurn) =>
    store
      .turnGoesOn(turn)
      .pipe(store.change("fromTurn.turnGoesOn"), Effect.as("all_arrived" as const));

  const lookAt = Effect.fn("MailFromTurn.lookAt")(function* (
    { id: mailId, threadId, lostAt }: OutboxStore.OutgoingMail,
    turn: OutboxStore.AwaitedTurn,
  ) {
    const thread = threadId && (yield* threads.getThreadShell(threadId));
    const isGone = thread === null || thread.deletedAt !== null || lostAt !== null;
    if (isGone || thread.handoff?.state === "departed") return yield* settle(turn);

    const askedId = MessageId.make(`${MAIL_REPLY_ID}${turn.messageId}`);
    const isUnread = yield* threads.hasUnreadSteer(thread.id, askedId);
    const { runs, messages } = yield* threads.getThreadRecords(thread.id, ["runs", "messages"], {
      messageIds: [askedId],
    });
    const asked = messages.find(({ id }) => id === askedId);
    if (asked === undefined) return yield* settle(turn);
    const found = asked.runId ? turnOf(runs, asked.runId) : undefined;
    if (found === undefined || !isTerminalRunStatus(found.last.status)) return yield* goesOn(turn);
    if (isUnread) return "held" as const;

    const { first, last } = found;
    const openings = yield* threads.getThreadRecords(thread.id, ["messages"], {
      messageIds: runs
        .filter(({ ordinal }) => ordinal > first.ordinal)
        .map(({ userMessageId }) => userMessageId),
    });
    const inTurn = runsOfTurn(runs, first, openings.messages);
    if (!inTurn.every(({ status }) => isTerminalRunStatus(status))) return yield* goesOn(turn);
    const final = latestExecutedRun(inTurn);
    const canGoOn =
      final !== null &&
      (final.status === "failed" || final.status === "interrupted" || final.status === "cancelled");
    if (canGoOn && latestExecutedRun(runs)?.id === final.id) return yield* goesOn(turn);

    const { resultRun } = yield* threads.waitForThread({
      projectId: thread.projectId,
      threadId: thread.id,
      runId: last.id,
      untilDelegatedWorkSettled: true,
      timeoutMs: 1,
    });
    if (resultRun === undefined) return yield* goesOn(turn);

    const runIds = inTurn.map(({ id }) => id);
    const [{ messages: said }, { turnItems }, repliedAt] = yield* Effect.all([
      threads.getThreadRecords(thread.id, ["messages"], {
        messageRunIds: runIds,
        messageRoles: ["assistant"],
      }),
      threads.getThreadRecords(thread.id, ["turnItems"], {
        turnItemRunIds: runIds,
        turnItemTypes: ["user_message", "assistant_message"],
      }),
      store.agentRepliedAt(mailId).pipe(store.read("fromTurn.agentRepliedAt")),
    ]);
    const answer = answerTo({
      asked,
      runs: inTurn,
      items: turnItems,
      messages: said,
      repliedAt: repliedAt.map((at) => DateTime.makeUnsafe(at)),
    });
    if (answer !== null) {
      yield* outbox
        .reply({
          caller: { origin: "internal", threadId: thread.id },
          mailId,
          said: { body: truncate(answer.text, ANSWER_MAX_CHARS) },
          clientRequestId: OutboxStore.turnAnswerIdOf(mailId, answer.id),
        })
        .pipe(
          Effect.catchTags({
            MailAlreadyClosedError: () => Effect.void,
            MailRequestReusedError: () => Effect.void,
          }),
        );
    }
    return yield* settle(turn);
  });

  const lookAtAll = Effect.fn("MailFromTurn.lookAtAll")(function* (mailId: MailId) {
    const { mail, turns } = yield* Effect.all({
      mail: store.mail(mailId),
      turns: store.awaitedTurns(mailId),
    }).pipe(store.read("fromTurn.mail"));
    if (mail === null) return "all_arrived" as const;
    const outcomes = yield* Effect.forEach(turns, (turn) => lookAt(mail, turn));
    return outcomes.includes("held") ? ("held" as const) : ("all_arrived" as const);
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
