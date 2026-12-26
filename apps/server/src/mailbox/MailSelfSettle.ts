import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  CommandId,
  isOrchestrationV2WorkActive,
  MailDraft,
  type MailId,
  type EnvironmentId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2MailAndSettle,
  type OrchestrationV2MailAndSettleFailureReason,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  OrchestratorMcpClientRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as OutboxStore from "./OutboxStore.ts";

const MAIL_BODY_MAX_CHARS = 200_000;
const MAIL_TITLE_MAX_CHARS = 300;
const FALLBACK_TITLE_MAX_CHARS = 120;

const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const ACTIVE_OR_QUEUED_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
  "queued",
]);

export interface MailSelfSettleShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly evaluateThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export class MailSelfSettle extends Context.Service<MailSelfSettle, MailSelfSettleShape>()(
  "t3/mailbox/MailSelfSettle",
) {}

function latestRunOf(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
    undefined,
  );
}

export function extractFinalAssistantText(input: {
  readonly runId: OrchestrationV2Run["id"];
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): string {
  const assistantItems = input.turnItems
    .filter(
      (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
        item.runId === input.runId &&
        item.type === "assistant_message" &&
        item.text.trim().length > 0,
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);

  if (assistantItems.length > 0) {
    const finalAnswers = assistantItems.filter((item) => item.phase === "final_answer");
    if (finalAnswers.length > 0) {
      return finalAnswers
        .map((item) => item.text.trim())
        .join("\n\n")
        .slice(0, MAIL_BODY_MAX_CHARS);
    }
    const nonCommentary = assistantItems.filter((item) => item.phase !== "commentary");
    if (nonCommentary.length > 0) {
      return nonCommentary
        .map((item) => item.text.trim())
        .join("\n\n")
        .slice(0, MAIL_BODY_MAX_CHARS);
    }
    return assistantItems.at(-1)!.text.trim().slice(0, MAIL_BODY_MAX_CHARS);
  }

  const assistantMessages = input.messages.filter(
    (message) =>
      message.runId === input.runId &&
      message.role === "assistant" &&
      message.text.trim().length > 0,
  );
  if (assistantMessages.length > 0) {
    return assistantMessages
      .map((message) => message.text.trim())
      .join("\n\n")
      .slice(0, MAIL_BODY_MAX_CHARS);
  }

  return "";
}

function fallbackTitleOf(threadTitle: string, body: string): string {
  const cleanedThreadTitle = threadTitle.trim();
  if (cleanedThreadTitle.length > 0 && cleanedThreadTitle.toLowerCase() !== "new thread") {
    return cleanedThreadTitle.slice(0, MAIL_TITLE_MAX_CHARS);
  }
  const firstLine = body
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#+\s*/, "")
        .replace(/^[-*]\s+/, "")
        .trim(),
    )
    .find((line) => line.length > 0);
  if (firstLine !== undefined) {
    return firstLine.length > FALLBACK_TITLE_MAX_CHARS
      ? `${firstLine.slice(0, FALLBACK_TITLE_MAX_CHARS - 1).trimEnd()}…`
      : firstLine;
  }
  return cleanedThreadTitle.length > 0
    ? cleanedThreadTitle.slice(0, MAIL_TITLE_MAX_CHARS)
    : "Thread update";
}

function mailContextOf(state: OrchestrationV2MailAndSettle): {
  readonly mailId?: MailId;
  readonly mailboxEnvironmentId?: EnvironmentId;
  readonly mailTitle?: string;
} {
  if (state.state !== "pending_settle") return {};
  return {
    mailId: state.mailId,
    mailboxEnvironmentId: state.mailboxEnvironmentId,
    ...(state.mailTitle === undefined ? {} : { mailTitle: state.mailTitle }),
  };
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* MailOutbox.MailOutbox;
  const outboxStore = yield* OutboxStore.OutboxStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threadLocks = yield* KeyedLock.make<ThreadId>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const updateMailAndSettle = Effect.fn("MailSelfSettle.updateMailAndSettle")(function* (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly mailAndSettle: OrchestrationV2MailAndSettle | null;
  }) {
    yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`server:mail-self-settle:${input.key}`),
        threadId: input.threadId,
        mailAndSettle: input.mailAndSettle,
      })
      .pipe(
        Effect.catchTags({
          OrchestratorDispatchError: () => Effect.void,
          OrchestratorCommandPreviouslyRejectedError: () => Effect.void,
        }),
      );
  });

  const markFailed = Effect.fn("MailSelfSettle.markFailed")(function* (input: {
    readonly threadId: ThreadId;
    readonly state: OrchestrationV2MailAndSettle;
    readonly runId: OrchestrationV2Run["id"] | undefined;
    readonly reason: OrchestrationV2MailAndSettleFailureReason;
    readonly message: string;
  }) {
    const failedAt = yield* nowIso;
    yield* updateMailAndSettle({
      threadId: input.threadId,
      key: `failed:${input.threadId}:${input.runId ?? "none"}:${input.reason}`,
      mailAndSettle: {
        state: "failed",
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...mailContextOf(input.state),
        reason: input.reason,
        message: input.message,
        failedAt,
      },
    });
  });

  const settleNow = Effect.fn("MailSelfSettle.settleNow")(function* (input: {
    readonly threadId: ThreadId;
    readonly latestRunId: OrchestrationV2Run["id"];
    readonly mailId: MailId;
  }) {
    yield* orchestrator
      .dispatch({
        type: "thread.settle",
        commandId: CommandId.make(
          `server:mail-self-settle:settle:${input.threadId}:${input.latestRunId}:${input.mailId}`,
        ),
        threadId: input.threadId,
        expectedLatestRunId: input.latestRunId,
      })
      .pipe(
        Effect.catchTags({
          OrchestratorDispatchError: () => Effect.void,
          OrchestratorCommandPreviouslyRejectedError: () => Effect.void,
        }),
      );
  });

  const evaluateThreadUnlocked = Effect.fn("MailSelfSettle.evaluateThread")(function* (
    threadId: ThreadId,
  ) {
    const records = yield* projections
      .getThreadRecords(threadId, [
        "runs",
        "runtimeRequests",
        "providerThreads",
        "turnItems",
        "subagents",
        "messages",
      ])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    if (records === null) return;

    const { thread, runs, runtimeRequests, providerThreads, turnItems, subagents, messages } =
      records;
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled"
    ) {
      return;
    }

    const state = thread.mailAndSettle;
    if (state?.state !== "armed" && state?.state !== "pending_settle") {
      return;
    }

    const latestRun = latestRunOf(runs);

    if (state.state === "pending_settle") {
      const outgoing = yield* outboxStore
        .mail(state.mailId)
        .pipe(outboxStore.read("mailSelfSettle.mail"));
      if (outgoing?.closing?.outcome === "withdrawn") {
        yield* updateMailAndSettle({
          threadId,
          key: `withdrawn:${threadId}:${state.mailId}`,
          mailAndSettle: null,
        });
        return;
      }
    }

    const hasPendingRequest = runtimeRequests.some((request) => request.status === "pending");
    if (hasPendingRequest) {
      yield* markFailed({
        threadId,
        state,
        runId: latestRun?.id ?? state.runId ?? undefined,
        reason: "needs_input",
        message:
          state.state === "pending_settle"
            ? "Mail was sent, but this thread is waiting for your input before it can settle."
            : "Waiting for your input before this thread can mail and settle.",
      });
      return;
    }

    if (runs.some((run) => ACTIVE_OR_QUEUED_RUN_STATUSES.has(run.status))) {
      return;
    }

    if (latestRun === undefined) {
      return;
    }

    const pendingBackgroundTasks = derivePendingBackgroundWork({
      latestRun,
      providerThreads,
      turnItems,
      activeProviderThreadId: thread.activeProviderThreadId,
      runs,
      pullRequests: thread.pullRequests,
    });
    const hasUnfinishedSubagent = subagents.some(
      (subagent) =>
        isOrchestrationV2WorkActive(subagent.status) ||
        subagent.completionDelivery?.state === "pending" ||
        subagent.completionDelivery?.state === "claimed",
    );
    if (backgroundWorkHoldsCompletion(pendingBackgroundTasks) || hasUnfinishedSubagent) {
      return;
    }

    if (latestRun.status === "failed" || latestRun.status === "rolled_back") {
      yield* markFailed({
        threadId,
        state,
        runId: latestRun.id,
        reason: "turn_failed",
        message:
          state.state === "pending_settle"
            ? "Mail was sent, but the turn failed before this thread could settle."
            : "Turn failed before this thread could mail and settle.",
      });
      return;
    }

    if (latestRun.status === "interrupted" || latestRun.status === "cancelled") {
      yield* markFailed({
        threadId,
        state,
        runId: latestRun.id,
        reason: "turn_interrupted",
        message:
          state.state === "pending_settle"
            ? "Mail was sent, but the turn stopped before this thread could settle."
            : "Turn stopped before this thread could mail and settle.",
      });
      return;
    }

    if (latestRun.status !== "completed") {
      return;
    }

    if (state.state === "pending_settle") {
      yield* settleNow({
        threadId,
        latestRunId: latestRun.id,
        mailId: state.mailId,
      });
      return;
    }

    const existingMails = yield* outboxStore
      .mailsOf({ origin: "internal", threadId })
      .pipe(outboxStore.read("mailSelfSettle.mailsOf"));
    const alreadySent = existingMails.find(
      (mail) => mail.closing?.outcome !== "withdrawn" && mail.envelope.sentAt >= state.armedAt,
    );
    if (alreadySent !== undefined) {
      const requestedAt = yield* nowIso;
      yield* updateMailAndSettle({
        threadId,
        key: `pending-existing:${threadId}:${latestRun.id}:${alreadySent.id}`,
        mailAndSettle: {
          state: "pending_settle",
          runId: latestRun.id,
          mailId: alreadySent.id,
          mailboxEnvironmentId: alreadySent.mailbox,
          mailTitle: alreadySent.envelope.draft.title,
          requestedAt,
        },
      });
      yield* settleNow({
        threadId,
        latestRunId: latestRun.id,
        mailId: alreadySent.id,
      });
      return;
    }

    const assistantText = extractFinalAssistantText({
      runId: latestRun.id,
      turnItems,
      messages,
    });
    if (assistantText.length === 0) {
      yield* markFailed({
        threadId,
        state,
        runId: latestRun.id,
        reason: "empty_reply",
        message: "Turn finished without a reply to mail.",
      });
      return;
    }

    const here = yield* environment.getEnvironmentId;
    const draftResult = yield* MailDraft.makeEffect({
      title: fallbackTitleOf(thread.title, assistantText),
      body: assistantText,
      kind: "update",
      questions: [],
      userAskedIn: { environmentId: here, threadId },
      settleThread: true,
    }).pipe(Effect.result);

    if (draftResult._tag === "Failure") {
      yield* markFailed({
        threadId,
        state,
        runId: latestRun.id,
        reason: "delivery_failed",
        message: "Could not prepare fallback mail for your mailbox.",
      });
      return;
    }

    const sendResult = yield* outbox
      .send({
        caller: { origin: "internal", threadId },
        draft: draftResult.success,
        clientRequestId: OrchestratorMcpClientRequestId.make(`mail-and-settle:${latestRun.id}`),
      })
      .pipe(Effect.result);

    if (sendResult._tag === "Failure") {
      yield* markFailed({
        threadId,
        state,
        runId: latestRun.id,
        reason: "delivery_failed",
        message: sendResult.failure.message || "Could not deliver mail to your mailbox.",
      });
      return;
    }

    const sent = sendResult.success;
    const latestRecords = yield* projections
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    if (
      latestRecords === null ||
      latestRecords.thread.deletedAt !== null ||
      latestRecords.thread.archivedAt !== null ||
      latestRecords.thread.settledOverride === "settled" ||
      latestRecords.thread.mailAndSettle?.state !== "armed" ||
      latestRunOf(latestRecords.runs)?.id !== latestRun.id
    ) {
      return;
    }

    const requestedAt = yield* nowIso;
    yield* updateMailAndSettle({
      threadId,
      key: `pending-fallback:${threadId}:${latestRun.id}:${sent.id}`,
      mailAndSettle: {
        state: "pending_settle",
        runId: latestRun.id,
        mailId: sent.id,
        mailboxEnvironmentId: sent.mailbox,
        mailTitle: sent.title,
        requestedAt,
      },
    });
    yield* settleNow({
      threadId,
      latestRunId: latestRun.id,
      mailId: sent.id,
    });
  });

  const evaluateThread: MailSelfSettleShape["evaluateThread"] = (threadId) =>
    threadLocks
      .withLock(threadId, evaluateThreadUnlocked(threadId))
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Mail self-settle evaluation failed", { threadId }, cause),
        ),
      );

  const worker = yield* makeDrainableWorker((threadId: ThreadId) => evaluateThread(threadId));

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.metadata-updated":
        return event.payload.mailAndSettle?.state === "armed" ||
          event.payload.mailAndSettle?.state === "pending_settle"
          ? worker.enqueue(event.threadId)
          : Effect.void;
      case "run.updated":
        return TERMINAL_RUN_STATUSES.has(event.payload.status)
          ? worker.enqueue(event.threadId)
          : Effect.void;
      case "runtime-request.updated":
        return worker.enqueue(event.threadId);
      case "subagent.updated":
        return !isOrchestrationV2WorkActive(event.payload.status) &&
          event.payload.completionDelivery?.state !== "pending" &&
          event.payload.completionDelivery?.state !== "claimed"
          ? worker.enqueue(event.threadId)
          : Effect.void;
      case "provider-thread.updated":
        return backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])
          ? Effect.void
          : worker.enqueue(event.threadId);
      case "turn-item.updated":
        return turnItemUpdateCanEndBackgroundWork(event.payload)
          ? worker.enqueue(event.threadId)
          : Effect.void;
      case "run.background-work-cancelled":
      case "provider-session.detached":
        return worker.enqueue(event.threadId);
      default:
        return Effect.void;
    }
  };

  const start: MailSelfSettleShape["start"] = Effect.fn("MailSelfSettle.start")(function* () {
    const events = orchestrator.streamDomainEvents;
    yield* forkParked(
      projections.getMailAndSettleThreadIds().pipe(
        Effect.flatMap((threadIds) => Effect.forEach(threadIds, worker.enqueue, { discard: true })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Mail self-settle startup recovery failed", cause),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(events, processEvent).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Mail self-settle event stream failed", cause),
        ),
      ),
    );
  });

  return {
    start,
    evaluateThread,
    drain: worker.drain,
  } satisfies MailSelfSettleShape;
});

export const layer = Layer.effect(MailSelfSettle, make);
