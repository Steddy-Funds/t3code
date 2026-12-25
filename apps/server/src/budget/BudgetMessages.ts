import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  type RunId,
  type ThreadBudgetNotice,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { unattendedSteerAllowed } from "../orchestration-v2/CommandPolicy.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { writeSystemNotice } from "../orchestration-v2/systemNotice.ts";
import { latestSteerableRun } from "../orchestration-v2/ThreadManagementService.ts";

const ASK_AGAIN_MS = 5 * 60_000;
const LAST_WORDS_CHARS = 600;

interface BudgetMessage {
  readonly key: string;
  readonly text: string;
  readonly summary: string;
  readonly notice?: ThreadBudgetNotice;
}

export class BudgetMessages extends Context.Service<
  BudgetMessages,
  {
    readonly intoRunningTurn: (
      threadId: ThreadId,
      message: BudgetMessage,
    ) => Effect.Effect<boolean>;
    readonly wake: (threadId: ThreadId, message: BudgetMessage) => Effect.Effect<boolean>;
    readonly line: (
      threadId: ThreadId,
      line: {
        readonly key: string;
        readonly title: string;
        readonly text: string;
        readonly level: "info" | "warning";
        readonly notice: ThreadBudgetNotice;
      },
    ) => Effect.Effect<void>;
    readonly lastWords: (threadId: ThreadId) => Effect.Effect<string | null>;
  }
>()("t3/budget/BudgetMessages") {}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const isSent = new Set<string>();
  const refusals = new Map<string, { readonly times: number; readonly againAtMs: number }>();

  const send = Effect.fnUntraced(function* (
    threadId: ThreadId,
    { key, text, summary, notice }: BudgetMessage,
    steeredRunId: RunId | null,
  ) {
    if (isSent.has(key)) return true;
    const nowMs = yield* Clock.currentTimeMillis;
    const refused = refusals.get(key);
    if (refused !== undefined && refused.againAtMs > nowMs) return false;
    const id = refused === undefined ? key : `${key}:retry-${refused.times}`;
    const notification: OrchestrationV2Notification = {
      source: { kind: "system" },
      outcome: "updated",
      summary,
      ...(notice && { budget: notice }),
    };
    const wasSent = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:thread-budget:${id}`),
        messageId: MessageId.make(`message:thread-budget:${key}`),
        threadId,
        text,
        notification,
        attachments: [],
        dispatchMode:
          steeredRunId === null
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: steeredRunId },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("thread-budget.message-refused", { threadId, key, error }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (wasSent) {
      isSent.add(key);
      refusals.delete(key);
    } else refusals.set(key, { times: (refused?.times ?? 0) + 1, againAtMs: nowMs + ASK_AGAIN_MS });
    return wasSent;
  });

  const steerableRunId = Effect.fnUntraced(function* (threadId: ThreadId) {
    const records = yield* projections.getThreadRecords(
      threadId,
      [
        "runs",
        "messages",
        "providerTurns",
        "runtimeRequests",
        "providerThreads",
        "providerSessions",
      ],
      { messageRoles: ["user"] },
    );
    const run = latestSteerableRun(records);
    if (run === undefined) return null;
    const runs = records.runs.filter(({ queueHeld }) => queueHeld !== true);
    return unattendedSteerAllowed({ ...records, runs }, run.id, run.modelSelection, false)
      ? run.id
      : null;
  });

  const quietly = <A>(threadId: ThreadId, instead: A) =>
    Effect.catchCause((cause: unknown) =>
      Effect.logWarning("thread-budget.not-told", { threadId, cause }).pipe(Effect.as(instead)),
    );

  return BudgetMessages.of({
    intoRunningTurn: Effect.fn("BudgetMessages.intoRunningTurn")(
      function* (threadId, message) {
        const runId = yield* steerableRunId(threadId);
        return runId !== null && (yield* send(threadId, message, runId));
      },
      (effect, threadId) => effect.pipe(quietly(threadId, false)),
    ),
    wake: Effect.fn("BudgetMessages.wake")(
      function* (threadId, message) {
        const runId = yield* steerableRunId(threadId);
        if (yield* send(threadId, message, runId)) return true;
        return (
          runId !== null &&
          (yield* send(threadId, { ...message, key: `${message.key}:queued` }, null))
        );
      },
      (effect, threadId) => effect.pipe(quietly(threadId, false)),
    ),
    line: Effect.fn("BudgetMessages.line")(
      function* (threadId, { key, title, text, level, notice }) {
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const run = latestExecutedRun(runs);
        if (run === null) return;
        yield* writeSystemNotice({
          threadId,
          run,
          signal: key,
          title,
          message: text,
          level,
          budget: notice,
        }).pipe(
          Effect.provideService(EventSink.EventSinkV2, eventSink),
          Effect.provideService(IdAllocator.IdAllocatorV2, ids),
        );
      },
      (effect, threadId) => effect.pipe(quietly(threadId, undefined)),
    ),
    lastWords: Effect.fn("BudgetMessages.lastWords")(
      function* (threadId) {
        const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
          messageRoles: ["assistant"],
        });
        const text = messages.findLast((message) => message.text.trim() !== "")?.text.trim();
        if (text === undefined) return null;
        return text.length > LAST_WORDS_CHARS ? `${text.slice(0, LAST_WORDS_CHARS)}…` : text;
      },
      (effect, threadId) => effect.pipe(quietly(threadId, null)),
    ),
  });
});

export const layer = Layer.effect(BudgetMessages, make);
