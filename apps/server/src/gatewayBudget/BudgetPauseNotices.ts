import {
  CommandId,
  type MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DelegateLaunches from "../orchestration-v2/DelegateLaunches.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { budgetPauseMessageId, budgetPauseText, type PauseNotice } from "./budgetPauseText.ts";

const AFTER_FIRST_TIME_GIVEN_MS = 60 * 60_000;
const ASK_AGAIN_MS = 60_000;

const firstRunOf = (runs: ReadonlyArray<OrchestrationV2Run>, latest: OrchestrationV2Run) => {
  const byId = new Map(runs.map((run) => [run.id, run]));
  let first = latest;
  for (let hops = 0; hops < runs.length; hops++) {
    const { usageLimitContinuationOfRunId: previousId } = first;
    const previous = previousId === undefined ? undefined : byId.get(previousId);
    if (previous === undefined) break;
    first = previous;
  }
  return first;
};

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const launches = yield* DelegateLaunches.DelegateLaunches;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      event.type === "run.updated" ||
      (event.type === "thread.metadata-updated" && event.payload.limitRecovery != null)
        ? due.invalidate
        : Effect.void,
    ),
  );

  const canRun = Effect.fn("BudgetPauseNotices.canRun")(function* (parentThreadId: ThreadId) {
    const parent = yield* projections.getThreadShell(parentThreadId);
    if (
      parent === null ||
      parent.archivedAt !== null ||
      parent.settledOverride === "settled" ||
      parent.budgetStop !== undefined ||
      parent.activityRunStatus === "preparing" ||
      parent.activityRunStatus === "starting"
    )
      return false;
    const { instanceId, model, options } = parent.modelSelection;
    if (yield* launches.isBudgetClosed(instanceId, model)) return false;
    return (yield* launches.check(instanceId, model, options)) === undefined;
  });

  const tell = Effect.fn("BudgetPauseNotices.tell")(function* (
    task: OrchestrationV2Subagent,
    childThreadId: ThreadId,
    messageId: MessageId,
    notice: PauseNotice,
  ) {
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${messageId}`),
      threadId: task.threadId,
      messageId,
      text: budgetPauseText(task, notice),
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId },
        outcome: "updated",
        summary: `Delegated task${task.title == null ? "" : ` "${task.title}"`} is paused`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const lookAt = Effect.fn("BudgetPauseNotices.lookAt")(function* (
    childThreadId: ThreadId,
    nowMs: number,
    waitMs: number,
  ) {
    const shell = yield* projections.getThreadShell(childThreadId);
    const { budgetStop: stop, lineage } = shell ?? {};
    if (
      stop?.state !== "paused" ||
      stop.until === undefined ||
      lineage?.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null
    )
      return Infinity;
    const untilMs = Date.parse(stop.until);
    if (untilMs - nowMs <= waitMs) return Infinity;
    const { runs, turnItems } = yield* projections.getThreadRecords(
      childThreadId,
      ["runs", "turnItems"],
      { turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
    );
    const latest = latestExecutedRun(runs);
    if (latest === null || (runs.length === 1 && latest.status === "starting")) return Infinity;
    const first = firstRunOf(runs, latest);
    const firstFailure = turnItems.findLast(
      (item) => item.type === "error" && item.runId === first.id,
    );
    const firstGivenMs =
      firstFailure?.type === "error" && firstFailure.failure.resetAt != null
        ? Date.parse(firstFailure.failure.resetAt)
        : DateTime.toEpochMillis(first.requestedAt) + AFTER_FIRST_TIME_GIVEN_MS;
    const secondAtMs = firstGivenMs + AFTER_FIRST_TIME_GIVEN_MS;
    const isStill = nowMs >= secondAtMs;
    const { subagents } = yield* projections.getThreadRecords(
      lineage.parentThreadId,
      ["subagents"],
      { subagentChildThreadIds: [childThreadId] },
    );
    const task = subagents.findLast(
      (candidate) =>
        candidate.origin === "app_owned" &&
        candidate.result === null &&
        candidate.cancelledRunId === undefined,
    );
    if (task === undefined) return Infinity;
    const messageId = budgetPauseMessageId(task.id, first.id, isStill ? "still" : "first");
    const { messages } = yield* projections.getThreadRecords(lineage.parentThreadId, ["messages"], {
      messageIds: [messageId],
    });
    if (messages.length > 0) return isStill ? Infinity : secondAtMs;
    if (!(yield* canRun(lineage.parentThreadId))) return nowMs + ASK_AGAIN_MS;
    yield* tell(task, childThreadId, messageId, { until: stop.until, isStill });
    return isStill ? Infinity : secondAtMs;
  });

  return Effect.fn("BudgetPauseNotices.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const version = yield* due.version;
    const { delegateLimitWaitMinutes } = yield* settings.getSettings;
    const armed = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: false,
      snooze: false,
      includePendingResumes: true,
    });
    const paused = new Set([
      ...armed.flatMap(({ id, isOurBudget }) => (isOurBudget ? [id] : [])),
      ...(yield* projections.getThreadsHeldByBudget),
    ]);
    const dueAts = yield* Effect.forEach(paused, (threadId) =>
      lookAt(threadId, nowMs, delegateLimitWaitMinutes * 60_000).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("gateway-budget.pause-not-told", { threadId, cause }).pipe(
            Effect.as(nowMs + ASK_AGAIN_MS),
          ),
        ),
      ),
    );
    yield* due.record(version, Math.min(Infinity, ...dueAts), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("gateway-budget-pause-notices", sweep());
  }),
);
