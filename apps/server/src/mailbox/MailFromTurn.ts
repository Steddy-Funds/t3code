import {
  type MailId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { keepDelivering } from "./deliveryLoop.ts";
import * as MailOutbox from "./MailOutbox.ts";
import { MAIL_REPLY_ID } from "./mailReplyMessage.ts";
import * as OutboxStore from "./OutboxStore.ts";

const ANSWER_MAX_CHARS = 90_000;
const MOST_RESTARTS = 1_000;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const continues = (run: OrchestrationV2Run, earlier: RunId) =>
  run.restartContinuationOfRunId === earlier ||
  run.usageLimitContinuationOfRunId === earlier ||
  run.pauseContinuationOfRunId === earlier ||
  run.manualContinuationOfRunId === earlier;

const follow = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  from: RunId,
  nextOf: (run: OrchestrationV2Run) => OrchestrationV2Run | undefined,
) => {
  const seen = new Set<RunId>();
  let run = runs.find(({ id }) => id === from);
  while (run !== undefined && !seen.has(run.id)) {
    seen.add(run.id);
    const next = nextOf(run);
    if (next === undefined) break;
    run = next;
  }
  return run;
};

const turnOf = (runs: ReadonlyArray<OrchestrationV2Run>, runId: RunId) => {
  const first = follow(runs, runId, ({ mergedIntoRunId }) =>
    runs.find(({ id }) => id === mergedIntoRunId),
  );
  const last =
    first && follow(runs, first.id, ({ id }) => runs.findLast((run) => continues(run, id)));
  return first && last && { first, last };
};

const isAnswer = (message: OrchestrationV2ConversationMessage) =>
  message.role === "assistant" &&
  message.notification === undefined &&
  message.workflowScript !== true &&
  message.text.trim() !== "";

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const outbox = yield* MailOutbox.MailOutbox;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const answerIn = Effect.fn("MailFromTurn.answerIn")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    asked: OrchestrationV2ConversationMessage,
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [run.id],
      messageRoles: ["assistant"],
    });
    const answer = messages.findLast(
      (message) =>
        isAnswer(message) && DateTime.isGreaterThanOrEqualTo(message.createdAt, asked.createdAt),
    );
    return answer === undefined ? null : truncate(answer.text, ANSWER_MAX_CHARS);
  });

  const settle = Effect.fn("MailFromTurn.settle")(function* (
    { messageId }: OutboxStore.AwaitedTurn,
    runId: RunId | null,
  ) {
    yield* store
      .turnSettled(messageId, runId, yield* nowIso)
      .pipe(store.change("fromTurn.turnSettled"));
  });

  const lookAt = Effect.fn("MailFromTurn.lookAt")(function* (
    { id: mailId, threadId, lostAt }: OutboxStore.OutgoingMail,
    turn: OutboxStore.AwaitedTurn,
  ) {
    const thread = threadId && (yield* threads.getThreadShell(threadId));
    if (thread === null || thread.deletedAt !== null || lostAt !== null) {
      return yield* settle(turn, null);
    }

    const askedId = MessageId.make(`${MAIL_REPLY_ID}${turn.messageId}`);
    const { runs, messages } = yield* threads.getThreadRecords(thread.id, ["runs", "messages"], {
      messageIds: [askedId],
    });
    const asked = messages.find(({ id }) => id === askedId);
    const found = asked?.runId ? turnOf(runs, asked.runId) : undefined;
    if (asked === undefined || found?.last.status !== "completed") {
      return yield* store.turnGoesOn(turn).pipe(store.change("fromTurn.turnGoesOn"));
    }

    const { first, last } = found;
    const since = DateTime.max(first.startedAt ?? asked.createdAt, asked.createdAt);
    const isAnswered = yield* Effect.all([
      store.hasSettledTurn(mailId, last.id),
      store.hasAgentRepliedSince(mailId, DateTime.formatIso(since)),
    ]).pipe(store.read("fromTurn.isAnswered"));
    const body = isAnswered.some(Boolean) ? null : yield* answerIn(thread.id, last, asked);
    if (body !== null) {
      yield* outbox
        .reply({
          caller: { origin: "internal", threadId: thread.id },
          mailId,
          said: { body },
          clientRequestId: OutboxStore.turnAnswerIdOf(turn.messageId),
        })
        .pipe(
          Effect.catchTags({
            MailAlreadyClosedError: () => Effect.void,
            MailRequestReusedError: () => Effect.void,
          }),
        );
    }
    yield* settle(turn, last.id);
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
    const hearing = yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
      event.type === "run.updated" &&
      ThreadManagementService.isTerminalRunStatus(event.payload.status)
        ? mayHaveEnded(event.threadId)
        : Effect.void,
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* mayHaveEnded(null);
    yield* Fiber.join(hearing);
  }).pipe(
    Effect.scoped,
    Effect.tapError((error) =>
      Effect.logWarning("the turns that answer mail can't be followed", error),
    ),
    Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: MOST_RESTARTS }),
  );

  yield* forkParked(hearOfEnds);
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
