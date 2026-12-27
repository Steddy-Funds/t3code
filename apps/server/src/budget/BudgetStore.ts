import {
  budgetStopReasonOf,
  EnvironmentId,
  ForwardCompatibleArray,
  isMovedThreadId,
  ProviderInstanceId,
  StoredThreadTags,
  ThreadBudget,
  ThreadBudgetAbove,
  ThreadBudgetError,
  ThreadBudgetId,
  ThreadId,
  ThreadManagedFrom,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { BUDGET_GO_ON_ACTION } from "@t3tools/shared/threadBudgetGoOn";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as ThreadAppUsage from "../appKeys/ThreadAppUsage.ts";
import { replacedLinkSessions } from "../auth/peerLinkSessions.ts";
import { onOneLine } from "../mailbox/mailReplyMessage.ts";
import type { PersistenceSqlError } from "../persistence/Errors.ts";
import { ensurePurgedThreadUsage, senderThreadId } from "../orchestration-v2/purgedThreadUsage.ts";
import { budgetResumeOrder, compareBudgetResumes } from "./budgetPolicy.ts";
import type { BudgetPausedThread } from "./BudgetPauses.ts";
import {
  type BudgetThread,
  type BudgetTree,
  childrenOf,
  managersOf,
  threadsUnder,
} from "./budgetTree.ts";

export class BudgetStore extends Context.Service<
  BudgetStore,
  {
    readonly withBudget: Effect.Effect<ReadonlyArray<ThreadId>, ThreadBudgetError>;
    readonly stopped: Effect.Effect<ReadonlyArray<BudgetPausedThread>, ThreadBudgetError>;
    readonly treeOf: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<BudgetTree, ThreadBudgetError>;
    readonly userWroteSince: (
      threadId: ThreadId,
      since: DateTime.Utc,
    ) => Effect.Effect<boolean, ThreadBudgetError>;
    readonly linkSessionsBehind: (
      sessionId: string,
    ) => Effect.Effect<ReadonlySet<string>, ThreadBudgetError>;
  }
>()("t3/budget/BudgetStore") {}

const APP_CALLS_STILL_RUN = { minutes: 2 } as const;

interface ThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly instance_id: string;
  readonly parent_id: string | null;
  readonly root_id: string;
  readonly from_environment: string | null;
  readonly from_thread: string | null;
  readonly link_session: string | null;
  readonly link_label: string | null;
  readonly launched_over_link: number;
  readonly launched_from: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly settled: number;
  readonly has_turn: number;
  readonly awaits_work: number;
  readonly budget: string | null;
  readonly budgets_above: string | null;
}

const decodeTags = Schema.decodeUnknownOption(Schema.fromJsonString(StoredThreadTags));
const decodeBudget = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadBudget));
const decodeAbove = Schema.decodeUnknownOption(
  Schema.fromJsonString(ForwardCompatibleArray(ThreadBudgetAbove)),
);

const decodeLauncher = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadManagedFrom));

const ensureIndexes = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_budget_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.budget.id') END IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pause_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pause.causes') END IS NOT NULL
  `;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appUsage = yield* ThreadAppUsage.ThreadAppUsage;
  yield* ensurePurgedThreadUsage(sql).pipe(Effect.orDie);
  yield* ensureIndexes(sql).pipe(Effect.orDie);

  const field = (path: string) =>
    sql.literal(
      `CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '${path}') END`,
    );

  const unreadable = (cause: SqlError | PersistenceSqlError) =>
    new ThreadBudgetError({ reason: "failed", detail: "The budgets could not be read.", cause });

  const launches = sql<{ readonly thread_id: string; readonly sender: string | null }>`
    SELECT t.thread_id, ${senderThreadId(sql)} AS sender
    FROM orchestration_v2_projection_threads t
    WHERE ${field("$.lineage.parentThreadId")} IS NULL
      AND ${field("$.createdBy")} = 'agent'
      AND ${field("$.creationSource")} = 'mcp'
  `;

  const lineagesOf = (threadIds: ReadonlyArray<ThreadId>) => sql<ThreadRow>`
    SELECT t.thread_id, t.title, t.archived_at, t.deleted_at,
      json_extract(t.payload_json, '$.providerInstanceId') AS instance_id,
      json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_id,
      json_extract(t.payload_json, '$.lineage.rootThreadId') AS root_id,
      COALESCE(
        json_extract(t.payload_json, '$.delegatedFrom.environmentId'),
        json_extract(t.payload_json, '$.managedFrom.environmentId')
      ) AS from_environment,
      COALESCE(
        json_extract(t.payload_json, '$.delegatedFrom.threadId'),
        json_extract(t.payload_json, '$.managedFrom.threadId')
      ) AS from_thread,
      json_extract(t.payload_json, '$.linkOrigin.sessionId') AS link_session,
      json_extract(t.payload_json, '$.linkOrigin.label') AS link_label,
      json_extract(t.payload_json, '$.linkOrigin.sessionId') IS NOT NULL
        AND json_extract(t.payload_json, '$.linkOrigin.adopted') IS NOT 1
        AND json_extract(t.payload_json, '$.createdBy') = 'agent' AS launched_over_link,
      (
        SELECT json_extract(message.payload_json, '$.linkedSender')
        FROM orchestration_v2_projection_messages message
        WHERE message.thread_id = t.thread_id AND message.role = 'user'
        ORDER BY message.created_at, message.message_id
        LIMIT 1
      ) AS launched_from,
      json_extract(t.payload_json, '$.settledOverride') IS 'settled' AS settled,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = t.thread_id
          AND (
            run.status IN ('preparing', 'starting', 'running', 'waiting')
            OR (run.status = 'queued' AND json_extract(run.payload_json, '$.queueHeld') IS NOT 1)
          )
      ) AS has_turn,
      EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_provider_threads provider_thread,
          json_each(provider_thread.payload_json, '$.pendingBackgroundTasks') task
        WHERE provider_thread.thread_id = t.thread_id
          AND (
            json_extract(task.value, '$.awaited') IS 1
            OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
          )
      ) AS awaits_work,
      json_extract(t.payload_json, '$.budget') AS budget,
      json_extract(t.payload_json, '$.budgetsAbove') AS budgets_above
    FROM orchestration_v2_projection_threads t
    WHERE ${field("$.lineage.rootThreadId")} IN (
      SELECT json_extract(payload_json, '$.lineage.rootThreadId')
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(threadIds)}
    )
  `;

  const remoteManagerOf = (row: ThreadRow, isLaunchedOverLink: boolean) => {
    if (row.from_environment !== null && row.from_thread !== null)
      return {
        environmentId: EnvironmentId.make(row.from_environment),
        threadId: ThreadId.make(row.from_thread),
      };
    if (!isLaunchedOverLink || row.parent_id !== null) return null;
    return Option.getOrNull(decodeLauncher(row.launched_from));
  };

  const threadOf = (
    row: ThreadRow,
    launcher: ThreadId | undefined,
    hasAppCalls: boolean,
  ): BudgetThread => {
    const isLaunchedOverLink = row.launched_over_link === 1 && !isMovedThreadId(row.thread_id);
    return {
      id: ThreadId.make(row.thread_id),
      title: row.title,
      providerInstanceId: ProviderInstanceId.make(row.instance_id),
      managerId: row.parent_id === null ? (launcher ?? null) : ThreadId.make(row.parent_id),
      remoteManager: remoteManagerOf(row, isLaunchedOverLink),
      linkSessionId: row.link_session,
      linkLabel: row.link_label,
      isLaunchedOverLink,
      isArchived: row.archived_at !== null,
      isDeleted: row.deleted_at !== null,
      isSettled: row.settled === 1,
      hasTurn: row.has_turn === 1,
      awaitsWork: row.awaits_work === 1,
      isAtWork: row.has_turn === 1 || hasAppCalls,
      budget: Option.getOrNull(decodeBudget(row.budget)),
      budgetsAbove: Option.getOrElse(decodeAbove(row.budgets_above), () => []),
    };
  };

  const treeOf = Effect.fn("BudgetStore.treeOf")(function* (threadIds: ReadonlyArray<ThreadId>) {
    const tree = new Map<ThreadId, BudgetThread>();
    if (threadIds.length === 0) return tree;
    const launcherOf = new Map(
      (yield* launches).flatMap(({ thread_id, sender }) =>
        sender === null || sender === thread_id
          ? []
          : [[ThreadId.make(thread_id), ThreadId.make(sender)] as const],
      ),
    );
    const asked = new Set<ThreadId>();
    const load = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
      const missing = [...new Set(ids)].filter((id) => !tree.has(id) && !asked.has(id));
      if (missing.length === 0) return false;
      for (const id of missing) asked.add(id);
      const rows = yield* lineagesOf(missing);
      const appCalls = yield* appUsage.forThreads(
        rows.flatMap(({ thread_id, has_turn }) =>
          has_turn === 1 ? [] : [ThreadId.make(thread_id)],
        ),
        DateTime.subtract(yield* DateTime.now, APP_CALLS_STILL_RUN),
      );
      for (const row of rows) {
        const id = ThreadId.make(row.thread_id);
        tree.set(id, threadOf(row, launcherOf.get(id), appCalls.has(id)));
      }
      return true;
    });
    const highestManagers = () =>
      threadIds.flatMap((id) => {
        const { managerId } = managersOf(tree, id, { withDeleted: true }).at(-1) ??
          tree.get(id) ?? { managerId: null };
        return managerId === null ? [] : [managerId];
      });
    const launchedUnder = () => {
      const children = childrenOf(tree);
      const under = new Set(
        threadIds.flatMap((id) => [id, ...threadsUnder(children, id).map((child) => child.id)]),
      );
      return [...launcherOf].flatMap(([launched, launcher]) =>
        under.has(launcher) ? [launched] : [],
      );
    };
    yield* load(threadIds);
    while (yield* load(highestManagers()));
    while (yield* load(launchedUnder()));
    return tree;
  });

  const withBudget = sql<{ readonly thread_id: string }>`
    SELECT t.thread_id FROM orchestration_v2_projection_threads t
    WHERE ${field("$.budget.id")} IS NOT NULL
  `.pipe(Effect.map((rows) => rows.map(({ thread_id }) => ThreadId.make(thread_id))));

  const stopped = sql<{
    readonly thread_id: string;
    readonly budget_id: string;
    readonly tags: string | null;
    readonly budget: string | null;
    readonly held_by_load: number;
    readonly at_due_date: number | null;
    readonly used_up_too: number | null;
  }>`
    SELECT t.thread_id, json_extract(cause.value, '$.id') AS budget_id,
      json_extract(t.payload_json, '$.tags') AS tags, json_extract(t.payload_json, '$.budget') AS budget,
      json_extract(cause.value, '$.stoppedAtDueDate') AS at_due_date,
      json_extract(cause.value, '$.isUsedUpToo') AS used_up_too,
      EXISTS (
        SELECT 1 FROM json_each(${field("$.pause.causes")}) other
        WHERE json_extract(other.value, '$.type') = 'load'
      ) AS held_by_load
    FROM orchestration_v2_projection_threads t, json_each(${field("$.pause.causes")}) cause
    WHERE ${field("$.pause.causes")} IS NOT NULL
      AND t.deleted_at IS NULL
      AND json_extract(cause.value, '$.type') = 'budget'
  `.pipe(
    Effect.map((rows) =>
      rows
        .map((row) => ({
          row,
          order: budgetResumeOrder({
            tags: Option.getOrUndefined(decodeTags(row.tags)),
            budget: Option.getOrNull(decodeBudget(row.budget)),
          }),
        }))
        .sort((a, b) => compareBudgetResumes(a.order, b.order))
        .map(({ row: { thread_id, budget_id, held_by_load, at_due_date, used_up_too } }) => ({
          threadId: ThreadId.make(thread_id),
          budgetId: ThreadBudgetId.make(budget_id),
          isHeldByLoad: held_by_load === 1,
          reason: budgetStopReasonOf({
            ...(at_due_date === 1 && { stoppedAtDueDate: true }),
            ...(used_up_too === 1 && { isUsedUpToo: true }),
          }),
        })),
    ),
  );

  const userWroteSince = Effect.fn("BudgetStore.userWroteSince")(function* (
    threadId: ThreadId,
    since: DateTime.Utc,
  ) {
    const rows = yield* sql<{
      readonly typed: number | null;
      readonly action: string | null;
      readonly mail_label: string | null;
    }>`
      SELECT json_extract(payload_json, '$.context.typedLength') AS typed,
        json_extract(payload_json, '$.context.quickAction.id') AS action,
        CASE WHEN json_extract(payload_json, '$.context.quickAction.mailId') IS NOT NULL
          THEN json_extract(payload_json, '$.context.quickAction.label')
        END AS mail_label
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId}
        AND created_at > ${DateTime.formatIso(since)}
        AND role = 'user'
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
        AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
    `;
    return rows.some(({ typed, action, mail_label }) => {
      if (!action?.startsWith(BUDGET_GO_ON_ACTION)) return true;
      if (mail_label === null) return typed !== 0;
      return typed !== null && typed > onOneLine(mail_label).length;
    });
  });

  const linkSessionsBehind = Effect.fnUntraced(function* (sessionId: string) {
    const replaced = yield* replacedLinkSessions(sql, sessionId);
    return new Set<string>([sessionId, ...replaced.map((one) => one.sessionId)]);
  });

  return BudgetStore.of({
    withBudget: withBudget.pipe(Effect.mapError(unreadable), NodeSqliteClient.readOnly),
    stopped: stopped.pipe(Effect.mapError(unreadable), NodeSqliteClient.readOnly),
    treeOf: flow(treeOf, Effect.mapError(unreadable), NodeSqliteClient.readOnly),
    userWroteSince: flow(userWroteSince, Effect.mapError(unreadable), NodeSqliteClient.readOnly),
    linkSessionsBehind: flow(linkSessionsBehind, Effect.mapError(unreadable)),
  });
});

export const layer = Layer.effect(BudgetStore, make);
