import { CommandId, type OrchestrationV2Run, type ThreadId } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DelegateLaunches from "../orchestration-v2/DelegateLaunches.ts";
import { GatewayKeys } from "./GatewayKeys.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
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
  timeGivenIn,
} from "./budgetPauseText.ts";

const AFTER_FIRST_TIME_GIVEN_MS = 60 * 60_000;
const ASK_AGAIN_MS = 60_000;
const REFUSED_AT_ONCE_MS = 2 * 60_000;

interface PauseNotice extends PausedTask {
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly key: string;
  readonly firstRun: OrchestrationV2Run;
}

const wasRefusedAtOnce = ({ startedAt, completedAt }: OrchestrationV2Run) =>
  startedAt === null ||
  completedAt === null ||
  DateTime.toEpochMillis(completedAt) - DateTime.toEpochMillis(startedAt) <= REFUSED_AT_ONCE_MS;

const firstRunOf = (runs: ReadonlyArray<OrchestrationV2Run>, latest: OrchestrationV2Run) => {
  const byId = new Map(runs.map((run) => [run.id, run]));
  let first = latest;
  for (let hops = 0; hops < runs.length && wasRefusedAtOnce(first); hops++) {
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
  const projects = yield* ProjectStore.ProjectStoreV2;
  const gatewayKeys = yield* GatewayKeys;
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
    const project = yield* projects.get(parent.projectId, { includeDeleted: true });
    const { name: gatewayKey } = yield* gatewayKeys.choiceOf(
      instanceId,
      yield* gatewayKeys.nameFor(parentThreadId),
      parent.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot,
    );
    if (yield* launches.isBudgetClosed(instanceId, model, gatewayKey)) return false;
    return (yield* launches.check(instanceId, model, options, gatewayKey)) === undefined;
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
    const { runs } = yield* projections.getThreadRecords(childThreadId, ["runs"]);
    const latest = latestExecutedRun(runs);
    if (latest === null) return nothing;
    const first = firstRunOf(runs, latest);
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
    const notice: PauseNotice = {
      parentThreadId,
      childThreadId,
      task,
      until: stop.until,
      key: `${task.id}:${first.id}`,
      firstRun: first,
    };
    return { dueAt: Infinity, notices: [notice] };
  });

  const secondAts = new Map<string, number>();

  const tell = Effect.fn("BudgetPauseNotices.tell")(function* (
    parentThreadId: ThreadId,
    kind: NoticeKind,
    notices: ReadonlyArray<PauseNotice>,
  ) {
    const [lead] = notices;
    if (lead === undefined) return;
    const lastUntilMs = Math.max(...notices.map(({ until }) => Date.parse(until)));
    const messageId = budgetPauseMessageId(kind, lead.task.id, lead.firstRun.id, lastUntilMs);
    const { title } = lead.task;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${messageId}`),
      threadId: parentThreadId,
      messageId,
      text: budgetPauseText(notices, kind),
      notification: {
        source: {
          kind: "delegated_task",
          taskIds: notices.map(({ task }) => task.id),
          ...(notices.length === 1 && { childThreadId: lead.childThreadId }),
        },
        outcome: "updated",
        summary:
          notices.length === 1
            ? `Delegated task${title == null ? "" : ` "${title}"`} is paused`
            : `${notices.length} delegated tasks are paused`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const tellParent = Effect.fn("BudgetPauseNotices.tellParent")(function* (
    parentThreadId: ThreadId,
    notices: ReadonlyArray<PauseNotice>,
    nowMs: number,
  ) {
    const secondAtOf = ({ key }: PauseNotice) => secondAts.get(key);
    if (notices.some((notice) => secondAtOf(notice) === undefined)) {
      if (!(yield* canRun(parentThreadId))) return nowMs + ASK_AGAIN_MS;
      const { messages } = yield* projections.getThreadRecords(parentThreadId, ["messages"], {
        messageRoles: ["user"],
      });
      for (const notice of notices) {
        const toldIds = messages.flatMap(({ id, createdAt, notification }) =>
          isBudgetPauseMessage(id) &&
          notification?.source.kind === "delegated_task" &&
          notification.source.taskIds.includes(notice.task.id) &&
          DateTime.isGreaterThanOrEqualTo(createdAt, notice.firstRun.requestedAt)
            ? [id]
            : [],
        );
        const first = toldIds.find((id) => isBudgetPauseMessage(id, "first"));
        if (toldIds.some((id) => isBudgetPauseMessage(id, "still")))
          secondAts.set(notice.key, Infinity);
        else if (first !== undefined)
          secondAts.set(notice.key, timeGivenIn(first) + AFTER_FIRST_TIME_GIVEN_MS);
      }
    }
    const first = notices.filter((notice) => secondAtOf(notice) === undefined);
    const still = notices.filter((notice) => (secondAtOf(notice) ?? Infinity) <= nowMs);
    if (first.length + still.length > 0) {
      if (!(yield* canRun(parentThreadId))) return nowMs + ASK_AGAIN_MS;
      yield* tell(parentThreadId, "first", first);
      yield* tell(parentThreadId, "still", still);
      for (const { key, until } of first)
        secondAts.set(key, Date.parse(until) + AFTER_FIRST_TIME_GIVEN_MS);
      for (const { key } of still) secondAts.set(key, Infinity);
    }
    return Math.min(Infinity, ...notices.map((notice) => secondAtOf(notice) ?? Infinity));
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
    const byParent = Map.groupBy(
      looks.flatMap(({ notices }) => notices),
      ({ parentThreadId }) => parentThreadId,
    );
    const answers = yield* Effect.forEach(byParent, ([parentThreadId, notices]) =>
      tellParent(parentThreadId, notices, nowMs).pipe(
        Effect.map((dueAt) => ({ dueAt })),
        Effect.catchCause(askAgainAt(parentThreadId)),
      ),
    );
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
