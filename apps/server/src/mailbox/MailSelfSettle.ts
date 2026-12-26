import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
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
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { MAX_OVERDUE_ARM_MS } from "../orchestration-v2/usageLimitRecovery.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as OutboxStore from "./OutboxStore.ts";

const MAIL_BODY_MAX_CHARS = 200_000;
const MAIL_TITLE_MAX_CHARS = 300;
const FALLBACK_TITLE_MAX_CHARS = 120;
const NATIVE_BACKGROUND_WAKE_GRACE = Duration.millis(250);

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
  const scope = yield* Scope.Scope;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* MailOutbox.MailOutbox;
  const outboxStore = yield* OutboxStore.OutboxStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const threadLocks = yield* KeyedLock.make<ThreadId>();

  let commandNonce = 0;
  let enqueueThread: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const watchedContinuationEffects = new Set<string>();
  const watchedContinuationThreads = new Set<ThreadId>();
  const threadsWithNativeProviderBgWork = new Set<ThreadId>();
  const nativeWakeEventSeq = new Map<ThreadId, number>();
  const nativeWakeGraceChecked = new Map<ThreadId, string>();
  const nativeWakeGracePending = new Map<ThreadId, string>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const updateMailAndSettle = Effect.fn("MailSelfSettle.updateMailAndSettle")(function* (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly mailAndSettle: OrchestrationV2MailAndSettle | null;
  }) {
    yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`server:mail-self-settle:${input.key}:${++commandNonce}`),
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
          `server:mail-self-settle:settle:${input.threadId}:${input.latestRunId}:${input.mailId}:${++commandNonce}`,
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

  const watchContinuationEffect = (threadId: ThreadId, effectId: string) => {
    if (watchedContinuationEffects.has(effectId)) return Effect.void;
    const awaitEffect = orchestrator.awaitEffectSettled?.(effectId);
    if (awaitEffect === undefined) return Effect.void;
    watchedContinuationEffects.add(effectId);
    return awaitEffect.pipe(
      Effect.andThen(Effect.suspend(() => enqueueThread(threadId))),
      Effect.ensuring(
        Effect.sync(() => {
          watchedContinuationEffects.delete(effectId);
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "Mail self-settle continuation watcher failed",
              { threadId, effectId },
              cause,
            ),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.asVoid,
    );
  };

  const watchContinuationThread = (threadId: ThreadId) => {
    if (watchedContinuationThreads.has(threadId)) return Effect.void;
    const awaitDrained = continuationRequests.awaitDrainedForThread?.(threadId);
    if (awaitDrained === undefined) return Effect.void;
    watchedContinuationThreads.add(threadId);
    return awaitDrained.pipe(
      Effect.andThen(Effect.suspend(() => enqueueThread(threadId))),
      Effect.ensuring(
        Effect.sync(() => {
          watchedContinuationThreads.delete(threadId);
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "Mail self-settle provider continuation watcher failed",
              { threadId },
              cause,
            ),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.asVoid,
    );
  };

  const scheduleNativeWakeGrace = (threadId: ThreadId, signature: string) => {
    if (nativeWakeGracePending.get(threadId) === signature) return Effect.void;
    nativeWakeGracePending.set(threadId, signature);
    return Effect.sleep(NATIVE_BACKGROUND_WAKE_GRACE).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (nativeWakeGracePending.get(threadId) === signature) {
            nativeWakeGracePending.delete(threadId);
          }
          nativeWakeGraceChecked.set(threadId, signature);
        }),
      ),
      Effect.andThen(Effect.suspend(() => enqueueThread(threadId))),
      Effect.ensuring(
        Effect.sync(() => {
          if (nativeWakeGracePending.get(threadId) === signature) {
            nativeWakeGracePending.delete(threadId);
          }
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Mail self-settle native wake grace failed", { threadId }, cause),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.asVoid,
    );
  };

  const evaluateThreadUnlocked = Effect.fn("MailSelfSettle.evaluateThread")(function* (
    threadId: ThreadId,
  ) {
    const summaryThread = yield* projections.findThread(threadId);
    if (
      summaryThread === null ||
      summaryThread.deletedAt !== null ||
      summaryThread.archivedAt !== null ||
      summaryThread.settledOverride === "settled" ||
      (summaryThread.mailAndSettle?.state !== "armed" &&
        summaryThread.mailAndSettle?.state !== "pending_settle")
    ) {
      nativeWakeEventSeq.delete(threadId);
      nativeWakeGraceChecked.delete(threadId);
      return;
    }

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

    const hasPendingRequest =
      runtimeRequests.some((request) => request.status === "pending") ||
      (latestRun !== undefined &&
        turnItems.some(
          (item) =>
            item.runId === latestRun.id &&
            item.type === "secret_request" &&
            item.secretStatus === "pending",
        ));
    if (hasPendingRequest) {
      return;
    }

    if (runs.some((run) => ACTIVE_OR_QUEUED_RUN_STATUSES.has(run.status))) {
      nativeWakeEventSeq.delete(threadId);
      nativeWakeGraceChecked.delete(threadId);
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
    const hasRunningWakeCommand = turnItems.some(
      (item) =>
        item.runId === latestRun.id &&
        item.type === "command_execution" &&
        item.completionWake === "always" &&
        isOrchestrationV2WorkActive(item.status),
    );
    if (
      backgroundWorkHoldsCompletion(pendingBackgroundTasks) ||
      hasUnfinishedSubagent ||
      hasRunningWakeCommand
    ) {
      return;
    }

    if (thread.loadPause != null) {
      return;
    }

    const pendingEffectId =
      orchestrator.pendingContinuationEffectId === undefined
        ? null
        : yield* orchestrator.pendingContinuationEffectId(latestRun);
    if (pendingEffectId !== null) {
      yield* watchContinuationEffect(threadId, pendingEffectId);
      return;
    }

    if (yield* orchestrator.restartContinuationPending(latestRun)) {
      return;
    }

    if (latestRun.status === "failed") {
      const failure = latestRootProviderFailure(latestRun, turnItems);
      if (failure?.class === "usage_limit") {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const completedAtMs = DateTime.toEpochMillis(latestRun.completedAt ?? thread.updatedAt);
        const recovery = thread.limitRecovery;
        if (recovery?.runId === latestRun.id) {
          const resetMs = Date.parse(recovery.resetAt);
          if (
            recovery.autoResume &&
            Number.isFinite(resetMs) &&
            resetMs > completedAtMs &&
            nowMs - resetMs <= MAX_OVERDUE_ARM_MS
          ) {
            return;
          }
        } else {
          const autoResumeEnabled = Option.isSome(settings)
            ? yield* settings.value.getSettings.pipe(
                Effect.map((current) => current.autoResumeLimitedThreads),
                Effect.orElseSucceed(() => false),
              )
            : false;
          const resetMs = failure.resetAt == null ? Number.NaN : Date.parse(failure.resetAt);
          if (
            autoResumeEnabled &&
            Number.isFinite(resetMs) &&
            resetMs > completedAtMs &&
            nowMs - resetMs <= MAX_OVERDUE_ARM_MS
          ) {
            return;
          }
        }
      }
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

    const hasPendingContinuation =
      continuationRequests.hasPendingForThread === undefined
        ? false
        : yield* continuationRequests.hasPendingForThread(threadId);
    if (hasPendingContinuation) {
      yield* watchContinuationThread(threadId);
      return;
    }

    const endedNativeCommandIds = turnItems
      .filter(
        (item) =>
          item.runId === latestRun.id &&
          item.type === "command_execution" &&
          item.completionWake === "always" &&
          item.status !== "running",
      )
      .map((item) => `${item.id}:${item.status}`)
      .toSorted();
    const endedNativeSubagentIds = subagents
      .filter(
        (subagent) =>
          subagent.completionDelivery === undefined &&
          !isOrchestrationV2WorkActive(subagent.status) &&
          (subagent.runId === latestRun.id ||
            (subagent.completedAt !== null &&
              latestRun.completedAt !== null &&
              DateTime.toEpochMillis(subagent.completedAt) >=
                DateTime.toEpochMillis(latestRun.completedAt))),
      )
      .map((subagent) => `${subagent.id}:${subagent.status}`)
      .toSorted();
    const nativeWakeSeq = nativeWakeEventSeq.get(threadId) ?? 0;
    if (
      endedNativeCommandIds.length > 0 ||
      endedNativeSubagentIds.length > 0 ||
      nativeWakeSeq > 0
    ) {
      const signature = `${latestRun.id}:${nativeWakeSeq}:${endedNativeCommandIds.join(",")}:${endedNativeSubagentIds.join(",")}`;
      if (nativeWakeGraceChecked.get(threadId) !== signature) {
        yield* scheduleNativeWakeGrace(threadId, signature);
        return;
      }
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
      (mail) =>
        mail.closing?.outcome !== "withdrawn" &&
        mail.envelope.draft.settleThread === true &&
        mail.envelope.sentAt >= state.armedAt,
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
  enqueueThread = worker.enqueue;

  const bumpNativeWakeEventSeq = (threadId: ThreadId) => {
    nativeWakeEventSeq.set(threadId, (nativeWakeEventSeq.get(threadId) ?? 0) + 1);
  };

  const processEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "thread.metadata-updated":
        return event.payload.mailAndSettle?.state === "armed" ||
          event.payload.mailAndSettle?.state === "pending_settle"
          ? worker.enqueue(event.threadId)
          : Effect.void;
      case "run.updated":
        if (ACTIVE_OR_QUEUED_RUN_STATUSES.has(event.payload.status)) {
          nativeWakeEventSeq.delete(event.threadId);
          nativeWakeGraceChecked.delete(event.threadId);
          return Effect.void;
        }
        return TERMINAL_RUN_STATUSES.has(event.payload.status)
          ? worker.enqueue(event.threadId)
          : Effect.void;
      case "runtime-request.updated":
        return worker.enqueue(event.threadId);
      case "subagent.updated":
        if (
          !isOrchestrationV2WorkActive(event.payload.status) &&
          event.payload.completionDelivery?.state !== "pending" &&
          event.payload.completionDelivery?.state !== "claimed"
        ) {
          if (event.payload.completionDelivery === undefined) {
            bumpNativeWakeEventSeq(event.threadId);
          }
          return worker.enqueue(event.threadId);
        }
        return Effect.void;
      case "provider-thread.updated":
        if (backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])) {
          threadsWithNativeProviderBgWork.add(event.threadId);
          return Effect.void;
        }
        if (threadsWithNativeProviderBgWork.delete(event.threadId)) {
          bumpNativeWakeEventSeq(event.threadId);
        }
        return worker.enqueue(event.threadId);
      case "turn-item.updated":
        if (turnItemUpdateCanEndBackgroundWork(event.payload)) {
          bumpNativeWakeEventSeq(event.threadId);
          return worker.enqueue(event.threadId);
        }
        if (event.payload.type === "secret_request" && event.payload.secretStatus !== "pending") {
          return worker.enqueue(event.threadId);
        }
        return Effect.void;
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
    if (Option.isSome(settings)) {
      yield* forkParked(
        settings.value.subscribeChanges.pipe(
          Effect.flatMap((changes) =>
            Stream.runForEach(changes, (current) =>
              current.autoResumeLimitedThreads
                ? Effect.void
                : projections
                    .getMailAndSettleThreadIds()
                    .pipe(
                      Effect.flatMap((threadIds) =>
                        Effect.forEach(threadIds, worker.enqueue, { discard: true }),
                      ),
                    ),
            ),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Mail self-settle settings stream failed", cause),
          ),
        ),
      );
    }
  });

  return {
    start,
    evaluateThread,
    drain: worker.drain,
  } satisfies MailSelfSettleShape;
});

export const layer = Layer.effect(MailSelfSettle, make);
