import {
  EnvironmentId,
  ForwardCompatibleArray,
  ProviderInstanceId,
  ThreadBudget,
  ThreadBudgetAbove,
  ThreadBudgetError,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { senderThreadId } from "../orchestration-v2/purgedThreadUsage.ts";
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
    readonly treeOf: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<BudgetTree, ThreadBudgetError>;
    readonly userWroteSince: (
      threadId: ThreadId,
      since: DateTime.Utc,
    ) => Effect.Effect<boolean, ThreadBudgetError>;
  }
>()("t3/budget/BudgetStore") {}

interface ThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly instance_id: string;
  readonly parent_id: string | null;
  readonly root_id: string;
  readonly from_environment: string | null;
  readonly from_thread: string | null;
  readonly link_session: string | null;
  readonly launched_over_link: number;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly settled: number;
  readonly at_work: number;
  readonly budget: string | null;
  readonly budgets_above: string | null;
}

const decodeBudget = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadBudget));
const decodeAbove = Schema.decodeUnknownOption(
  Schema.fromJsonString(ForwardCompatibleArray(ThreadBudgetAbove)),
);

const ensureBudgetIndex = (sql: SqlClient.SqlClient) => sql`
  CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_budget_idx
  ON orchestration_v2_projection_threads(thread_id)
  WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.budget.id') END IS NOT NULL
`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureBudgetIndex(sql).pipe(Effect.orDie);

  const field = (path: string) =>
    sql.literal(
      `CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '${path}') END`,
    );

  const unreadable = (cause: SqlError) =>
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
      json_extract(t.payload_json, '$.delegatedFrom.environmentId') AS from_environment,
      json_extract(t.payload_json, '$.delegatedFrom.threadId') AS from_thread,
      json_extract(t.payload_json, '$.linkOrigin.sessionId') AS link_session,
      json_extract(t.payload_json, '$.linkOrigin.sessionId') IS NOT NULL
        AND json_extract(t.payload_json, '$.linkOrigin.adopted') IS NOT 1
        AND json_extract(t.payload_json, '$.createdBy') = 'agent' AS launched_over_link,
      json_extract(t.payload_json, '$.settledOverride') IS 'settled' AS settled,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = t.thread_id
          AND (
            run.status IN ('preparing', 'starting', 'running', 'waiting')
            OR (run.status = 'queued' AND json_extract(run.payload_json, '$.queueHeld') IS NOT 1)
          )
      ) AS at_work,
      json_extract(t.payload_json, '$.budget') AS budget,
      json_extract(t.payload_json, '$.budgetsAbove') AS budgets_above
    FROM orchestration_v2_projection_threads t
    WHERE ${field("$.lineage.rootThreadId")} IN (
      SELECT json_extract(payload_json, '$.lineage.rootThreadId')
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(threadIds)}
    )
  `;

  const threadOf = (row: ThreadRow, launcher: ThreadId | undefined): BudgetThread => ({
    id: ThreadId.make(row.thread_id),
    title: row.title,
    providerInstanceId: ProviderInstanceId.make(row.instance_id),
    managerId: row.parent_id === null ? (launcher ?? null) : ThreadId.make(row.parent_id),
    remoteManager:
      row.from_environment === null || row.from_thread === null
        ? null
        : {
            environmentId: EnvironmentId.make(row.from_environment),
            threadId: ThreadId.make(row.from_thread),
          },
    linkSessionId: row.link_session,
    isLaunchedOverLink: row.launched_over_link === 1,
    isArchived: row.archived_at !== null,
    isDeleted: row.deleted_at !== null,
    isSettled: row.settled === 1,
    isAtWork: row.at_work === 1,
    budget: Option.getOrNull(decodeBudget(row.budget)),
    budgetsAbove: Option.getOrElse(decodeAbove(row.budgets_above), () => []),
  });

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
      for (const row of yield* lineagesOf(missing)) {
        const thread = threadOf(row, launcherOf.get(ThreadId.make(row.thread_id)));
        tree.set(thread.id, thread);
      }
      return true;
    });
    const highestManagers = () =>
      threadIds.flatMap((id) => {
        const { managerId } = managersOf(tree, id).at(-1) ?? tree.get(id) ?? {};
        return managerId == null ? [] : [managerId];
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

  const userWroteSince = Effect.fn("BudgetStore.userWroteSince")(function* (
    threadId: ThreadId,
    since: DateTime.Utc,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId}
        AND created_at > ${DateTime.formatIso(since)}
        AND role = 'user'
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
        AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
      LIMIT 1
    `;
    return rows.length > 0;
  });

  return BudgetStore.of({
    withBudget: withBudget.pipe(Effect.mapError(unreadable), NodeSqliteClient.readOnly),
    treeOf: (threadIds) =>
      treeOf(threadIds).pipe(Effect.mapError(unreadable), NodeSqliteClient.readOnly),
    userWroteSince: (threadId, since) =>
      userWroteSince(threadId, since).pipe(Effect.mapError(unreadable), NodeSqliteClient.readOnly),
  });
});

export const layer = Layer.effect(BudgetStore, make);
