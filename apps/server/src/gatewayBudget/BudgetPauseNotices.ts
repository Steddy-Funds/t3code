import { CommandId, type OrchestrationV2Run, type ThreadId } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import type * as Cause from "effect/Cause";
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
import {
  budgetPauseMessageId,
  budgetPauseText,
  isBudgetPauseMessage,
  type NoticeKind,
  type PausedTask,
} from "./budgetPauseText.ts";

const AFTER_FIRST_TIME_GIVEN_MS = 60 * 60_000;
const ASK_AGAIN_MS = 60_000;

interface PauseNotice extends PausedTask {
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly kind: NoticeKind;
  readonly firstRun: OrchestrationV2Run;
}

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

  const lookAt = Effect.fn("BudgetPauseNotices.lookAt")(function* (
    childThreadId: ThreadId,
    nowMs: number,
    waitMs: number,
  ) {
    const nothing = { dueAt: Infinity, notices: [] };
    const shell = yield* projections.getThreadShell(childThreadId);
    const { budgetStop: stop, lineage } = shell ?? {};
    if (
      stop?.state !== "paused" ||
      stop.until === undefined ||
      lineage?.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null
    )
      return nothing;
    const { parentThreadId } = lineage;
    if (Date.parse(stop.until) - nowMs <= waitMs) return nothing;
    const { runs, turnItems } = yield* projections.getThreadRecords(
      childThreadId,
      ["runs", "turnItems"],
      { turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
    );
    const latest = latestExecutedRun(runs);
    if (latest === null) return nothing;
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
    const dueAt = isStill ? Infinity : secondAtMs;
    const toldWhenDelegated = runs.length === 1 && latest.status === "starting";
    if (toldWhenDelegated && !isStill) return { dueAt, notices: [] };
    const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadIds: [childThreadId],
    });
    const task = subagents.findLast(
      (candidate) =>
        candidate.origin === "app_owned" &&
        candidate.result === null &&
        candidate.cancelledRunId === undefined,
    );
    if (task === undefined) return nothing;
    const kind: NoticeKind = isStill ? "still" : "first";
    const notice: PauseNotice = {
      parentThreadId,
      childThreadId,
      task,
      kind,
      until: stop.until,
      firstRun: first,
    };
    return { dueAt, notices: [notice] };
  });

  const told = new Set<string>();
  const keyOf = ({ kind, task, firstRun }: PauseNotice) => `${kind}:${task.id}:${firstRun.id}`;

  const tell = Effect.fn("BudgetPauseNotices.tell")(function* (
    parentThreadId: ThreadId,
    kind: NoticeKind,
    notices: ReadonlyArray<PauseNotice>,
  ) {
    const { messages } = yield* projections.getThreadRecords(parentThreadId, ["messages"], {
      messageRoles: ["user"],
    });
    const isTold = ({ task, firstRun }: PauseNotice) =>
      messages.some(
        ({ id, createdAt, notification }) =>
          isBudgetPauseMessage(id, kind) &&
          notification?.source.kind === "delegated_task" &&
          notification.source.taskIds.includes(task.id) &&
          DateTime.isGreaterThanOrEqualTo(createdAt, firstRun.requestedAt),
      );
    for (const notice of notices) if (isTold(notice)) told.add(keyOf(notice));
    const untold = notices.filter((notice) => !told.has(keyOf(notice)));
    const [lead] = untold;
    if (lead === undefined) return true;
    if (!(yield* canRun(parentThreadId))) return false;
    const messageId = budgetPauseMessageId(lead.task.id, lead.firstRun.id, kind);
    const { title } = lead.task;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${messageId}`),
      threadId: parentThreadId,
      messageId,
      text: budgetPauseText(untold, kind),
      notification: {
        source: {
          kind: "delegated_task",
          taskIds: untold.map(({ task }) => task.id),
          ...(untold.length === 1 && { childThreadId: lead.childThreadId }),
        },
        outcome: "updated",
        summary:
          untold.length === 1
            ? `Delegated task${title == null ? "" : ` "${title}"`} is paused`
            : `${untold.length} delegated tasks are paused`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return true;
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
    const askAgainAt = (threadId: ThreadId) => (cause: Cause.Cause<unknown>) =>
      Effect.logWarning("gateway-budget.pause-not-told", { threadId, cause }).pipe(
        Effect.as({ dueAt: nowMs + ASK_AGAIN_MS, notices: [] }),
      );
    const looks = yield* Effect.forEach(paused, (threadId) =>
      lookAt(threadId, nowMs, delegateLimitWaitMinutes * 60_000).pipe(
        Effect.catchCause(askAgainAt(threadId)),
      ),
    );
    const byMessage = Map.groupBy(
      looks.flatMap(({ notices }) => notices.filter((notice) => !told.has(keyOf(notice)))),
      ({ parentThreadId, kind }) => `${kind} ${parentThreadId}`,
    );
    const answers = yield* Effect.forEach(byMessage.values(), (notices) => {
      const [{ parentThreadId, kind }] = notices as [PauseNotice, ...Array<PauseNotice>];
      return tell(parentThreadId, kind, notices).pipe(
        Effect.map((isTold) => ({ dueAt: isTold ? Infinity : nowMs + ASK_AGAIN_MS })),
        Effect.catchCause(askAgainAt(parentThreadId)),
      );
    });
    const dueAts = [...looks, ...answers].map(({ dueAt }) => dueAt);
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
