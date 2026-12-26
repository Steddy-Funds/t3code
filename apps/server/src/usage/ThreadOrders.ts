import { EnvironmentId, RunId, ThreadId, threadMoveMessageId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { LOAD_PAUSE_CONTINUATION_ID_PREFIX } from "../orchestration-v2/LoadPausePolicy.ts";
import { ensurePurgedThreadUsage, senderThreadId } from "../orchestration-v2/purgedThreadUsage.ts";

export interface ThreadAddress {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
}

export interface ThreadOrder {
  readonly from: ThreadAddress;
  readonly threadId: ThreadId;
  readonly firstAt: string;
  readonly startedThread: boolean;
  readonly runIds: ReadonlyArray<RunId>;
}

export interface OrderSenders {
  readonly environmentId: EnvironmentId | null;
  readonly threadIds: ReadonlyArray<ThreadId>;
}

export interface ThreadManagers {
  readonly here: ReadonlySet<ThreadId>;
  readonly elsewhere: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>;
}

const RunIds = Schema.fromJsonString(Schema.Array(RunId));
const decodeRunIds = Schema.decodeUnknownEffect(RunIds);
const encodeRunIds = Schema.encodeEffect(RunIds);

const OWN_BACKGROUND_WORK = ["background_task", "background_command", "command", "subagent"];

const messageField = (sql: SqlClient.SqlClient, path: string, table = "m") =>
  sql.literal(
    `CASE WHEN json_valid(${table}.payload_json) THEN json_extract(${table}.payload_json, '${path}') END`,
  );

const SENDER_HERE = "$.senderThreadId";
const SENDER_ELSEWHERE = "$.linkedSender.threadId";

const ensureThreadOrders = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* ensurePurgedThreadUsage(sql);
  yield* sql`
    CREATE TABLE IF NOT EXISTS purged_thread_orders (
      thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      first_at TEXT NOT NULL,
      started_thread INTEGER NOT NULL,
      run_ids_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, environment_id, sender_thread_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS purged_thread_orders_sender_idx
    ON purged_thread_orders(sender_thread_id, environment_id)
  `;
  for (const [name, path] of [
    ["orchestration_v2_projection_messages_sender_idx", SENDER_HERE],
    ["orchestration_v2_projection_messages_linked_sender_idx", SENDER_ELSEWHERE],
  ] as const) {
    const sender = sql.literal(
      `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '${path}') END`,
    );
    yield* sql`
      CREATE INDEX IF NOT EXISTS ${sql.literal(name)}
      ON orchestration_v2_projection_messages(${sender}, thread_id)
      WHERE ${sender} IS NOT NULL
    `;
  }
});

interface OrderRow {
  readonly thread_id: string;
  readonly environment_id: string | null;
  readonly sender_id: string;
  readonly at: string;
  readonly started_thread: number;
  readonly run_id: string | null;
}

const messageOrders = (
  sql: SqlClient.SqlClient,
  path: typeof SENDER_HERE | typeof SENDER_ELSEWHERE,
  threadIds: ReadonlyArray<ThreadId>,
  from: OrderSenders | undefined,
) => {
  const sender = messageField(sql, path);
  const environment =
    path === SENDER_HERE ? sql`NULL` : messageField(sql, "$.linkedSender.environmentId");
  return sql<OrderRow>`
    SELECT m.thread_id, ${sender} AS sender_id, ${environment} AS environment_id,
      m.created_at AS at, run.run_id,
      m.message_id = (
        SELECT first.message_id FROM orchestration_v2_projection_messages first
        WHERE first.thread_id = m.thread_id AND first.role = 'user'
        ORDER BY first.created_at, first.message_id
        LIMIT 1
      ) AND NOT EXISTS (
        SELECT 1 FROM purged_thread_orders purged WHERE purged.thread_id = m.thread_id
      ) AS started_thread
    FROM orchestration_v2_projection_messages m
    LEFT JOIN orchestration_v2_projection_runs run
      ON run.run_id = m.run_id
      AND json_extract(run.payload_json, '$.userMessageId') = m.message_id
    WHERE m.thread_id IN ${sql.in(threadIds)}
      AND ${sender} ${from === undefined ? sql`IS NOT NULL` : sql`IN ${sql.in(from.threadIds)}`}
      AND ${sender} <> m.thread_id
      AND m.role = 'user'
      ${
        from === undefined || from.environmentId === null
          ? sql``
          : sql`AND ${environment} = ${from.environmentId}`
      }
  `;
};

const continuedRuns = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<ThreadId>) => sql<{
  readonly run_id: string;
  readonly continues: string;
}>`
  SELECT run_id, continues FROM (
    SELECT run.run_id,
      COALESCE(
        json_extract(run.payload_json, '$.restartContinuationOfRunId'),
        json_extract(run.payload_json, '$.manualContinuationOfRunId'),
        json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'),
        json_extract(opener.payload_json, '$.delegatedCompletion.parentRunId'),
        json_extract(opener.payload_json, '$.notification.sourceRunId'),
        CASE WHEN json_extract(opener.payload_json, '$.notification.source.kind')
            IN ${sql.in(OWN_BACKGROUND_WORK)}
          OR (
            json_extract(opener.payload_json, '$.notification.source.kind') = 'monitor'
            AND json_extract(opener.payload_json, '$.notification.source.pullRequest') IS NULL
          )
          OR substr(
            json_extract(run.payload_json, '$.userMessageId'),
            1,
            ${LOAD_PAUSE_CONTINUATION_ID_PREFIX.length}
          ) = ${LOAD_PAUSE_CONTINUATION_ID_PREFIX}
        THEN (
          SELECT paused.run_id FROM orchestration_v2_projection_runs paused
          WHERE paused.thread_id = run.thread_id AND paused.ordinal < run.ordinal
            AND json_extract(paused.payload_json, '$.startedAt') IS NOT NULL
          ORDER BY paused.ordinal DESC
          LIMIT 1
        ) END
      ) AS continues
    FROM orchestration_v2_projection_runs run
    LEFT JOIN orchestration_v2_projection_messages opener
      ON opener.message_id = json_extract(run.payload_json, '$.userMessageId')
    WHERE run.thread_id IN ${sql.in(threadIds)}
  )
  WHERE continues IS NOT NULL
`;

const purgedOrders = (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
  from: OrderSenders | undefined,
) => sql<{
  readonly thread_id: string;
  readonly environment_id: string;
  readonly sender_id: string;
  readonly at: string;
  readonly started_thread: number;
  readonly run_ids_json: string;
}>`
  SELECT thread_id, environment_id, sender_thread_id AS sender_id, first_at AS at, started_thread,
    run_ids_json
  FROM purged_thread_orders
  WHERE thread_id IN ${sql.in(threadIds)}
    ${
      from === undefined
        ? sql``
        : sql`AND environment_id = ${from.environmentId ?? ""}
              AND sender_thread_id IN ${sql.in(from.threadIds)}`
    }
`;

const readOrders = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
  from?: OrderSenders,
  timesOnly = false,
) {
  if (threadIds.length === 0 || from?.threadIds.length === 0) return [];
  const isFromHere = from === undefined || from.environmentId === null;
  const isFromElsewhere = from === undefined || from.environmentId !== null;
  const messages = [
    ...(isFromHere ? yield* messageOrders(sql, SENDER_HERE, threadIds, from) : []),
    ...(isFromElsewhere ? yield* messageOrders(sql, SENDER_ELSEWHERE, threadIds, from) : []),
  ];
  const purged = yield* purgedOrders(sql, threadIds, from);
  const orders = new Map<string, ThreadOrder & { readonly runs: Set<RunId> }>();
  const orderOf = (row: {
    readonly thread_id: string;
    readonly environment_id: string | null;
    readonly sender_id: string;
    readonly at: string;
    readonly started_thread: number;
  }) => {
    const key = `${row.thread_id} ${row.environment_id ?? ""} ${row.sender_id}`;
    const same = orders.get(key);
    const runs = same?.runs ?? new Set<RunId>();
    orders.set(key, {
      from: {
        environmentId: row.environment_id ? EnvironmentId.make(row.environment_id) : null,
        threadId: ThreadId.make(row.sender_id),
      },
      threadId: ThreadId.make(row.thread_id),
      firstAt: same !== undefined && same.firstAt < row.at ? same.firstAt : row.at,
      startedThread: same?.startedThread === true || row.started_thread === 1,
      runIds: [],
      runs,
    });
    return runs;
  };
  const openerOf = new Map<RunId, Set<RunId>>();
  for (const row of messages) {
    const runs = orderOf(row);
    if (row.run_id !== null) openerOf.set(RunId.make(row.run_id), runs);
  }
  if (openerOf.size > 0 && !timesOnly) {
    const continued = new Map(
      (yield* continuedRuns(sql, [
        ...new Set([...orders.values()].map((one) => one.threadId)),
      ])).map((row) => [RunId.make(row.run_id), RunId.make(row.continues)] as const),
    );
    for (const runId of new Set([...openerOf.keys(), ...continued.keys()])) {
      const seen = new Set<RunId>();
      let first = runId;
      for (let of = continued.get(first); of !== undefined && !seen.has(of);) {
        seen.add(of);
        first = of;
        of = continued.get(first);
      }
      openerOf.get(first)?.add(runId);
    }
  }
  for (const row of purged)
    for (const runId of yield* decodeRunIds(row.run_ids_json)) orderOf(row).add(runId);
  for (const row of purged) orderOf(row);
  return [...orders.values()].map(({ runs, ...order }): ThreadOrder => ({
    ...order,
    runIds: [...runs],
  }));
});

export const savePurgedThreadOrders = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  yield* ensureThreadOrders(sql);
  const orders = yield* readOrders(sql, [ThreadId.make(threadId)]);
  yield* Effect.forEach(
    orders,
    Effect.fnUntraced(function* (order) {
      yield* sql`
        INSERT OR REPLACE INTO purged_thread_orders (
          thread_id, environment_id, sender_thread_id, first_at, started_thread, run_ids_json
        ) VALUES (
          ${order.threadId}, ${order.from.environmentId ?? ""}, ${order.from.threadId},
          ${order.firstAt}, ${order.startedThread ? 1 : 0}, ${yield* encodeRunIds(order.runIds)}
        )
      `;
    }),
    { discard: true },
  );
});

export class ThreadOrders extends Context.Service<
  ThreadOrders,
  {
    readonly placesOf: (
      from: OrderSenders,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly from: ThreadId; readonly threadId: ThreadId }>,
      SqlError
    >;
    readonly read: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly from: OrderSenders;
    }) => Effect.Effect<ReadonlyArray<ThreadOrder>, SqlError | Schema.SchemaError>;
    readonly timesOf: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly from: OrderSenders;
    }) => Effect.Effect<ReadonlyArray<Omit<ThreadOrder, "runIds">>, SqlError | Schema.SchemaError>;
    readonly turnsOf: (
      runIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyMap<RunId, ReadonlyArray<string>>, SqlError>;
    readonly managersOf: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyMap<ThreadId, ThreadManagers>, SqlError>;
  }
>()("t3/usage/ThreadOrders") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureThreadOrders(sql).pipe(Effect.orDie);

  const placesOf = Effect.fn("ThreadOrders.placesOf")(function* (from: OrderSenders) {
    if (from.threadIds.length === 0) return [];
    const sender = messageField(sql, from.environmentId === null ? SENDER_HERE : SENDER_ELSEWHERE);
    const rows = yield* sql<{ readonly sender_id: string; readonly thread_id: string }>`
      SELECT ${sender} AS sender_id, m.thread_id
      FROM orchestration_v2_projection_messages m
      WHERE ${sender} IN ${sql.in(from.threadIds)} AND ${sender} <> m.thread_id
        ${
          from.environmentId === null
            ? sql``
            : sql`AND ${messageField(sql, "$.linkedSender.environmentId")} = ${from.environmentId}`
        }
      UNION
      SELECT sender_thread_id, thread_id FROM purged_thread_orders
      WHERE sender_thread_id IN ${sql.in(from.threadIds)}
        AND environment_id = ${from.environmentId ?? ""}
    `;
    return rows.map((row) => ({
      from: ThreadId.make(row.sender_id),
      threadId: ThreadId.make(row.thread_id),
    }));
  }, NodeSqliteClient.readOnly);

  const turnsOf = Effect.fn("ThreadOrders.turnsOf")(function* (runIds: ReadonlyArray<RunId>) {
    if (runIds.length === 0) return new Map<RunId, ReadonlyArray<string>>();
    const rows = yield* sql<{ readonly run_id: string; readonly turn_id: string }>`
      SELECT attempt.run_id, turn.provider_turn_id AS turn_id
      FROM orchestration_v2_projection_run_attempts attempt
      JOIN orchestration_v2_projection_provider_turns turn
        ON turn.run_attempt_id = attempt.attempt_id AND turn.thread_id = attempt.thread_id
      WHERE attempt.run_id IN ${sql.in(runIds)}
    `;
    const byRun = Map.groupBy(rows, (row) => RunId.make(row.run_id));
    return new Map([...byRun].map(([runId, turns]) => [runId, turns.map((row) => row.turn_id)]));
  }, NodeSqliteClient.readOnly);

  const managersOf = Effect.fn("ThreadOrders.managersOf")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    const above = new Map<ThreadId, ThreadAddress | null>();
    const departedTo = new Map<ThreadId, ThreadManagers["elsewhere"][number]>();
    let frontier = threadIds;
    while (frontier.length > 0) {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly parent_id: string | null;
        readonly sender_id: string | null;
        readonly from_environment: string | null;
        readonly from_thread: string | null;
        readonly to_environment: string | null;
        readonly to_thread: string | null;
      }>`
        SELECT t.thread_id,
          json_extract(t.payload_json, '$.handoff.environmentId') AS to_environment,
          CASE WHEN json_extract(t.payload_json, '$.handoff.state') = 'departed'
            THEN json_extract(t.payload_json, '$.handoff.threadId') END AS to_thread,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_id,
          ${senderThreadId(sql)} AS sender_id,
          json_extract(t.payload_json, '$.delegatedFrom.environmentId') AS from_environment,
          json_extract(t.payload_json, '$.delegatedFrom.threadId') AS from_thread
        FROM orchestration_v2_projection_threads t
        WHERE t.thread_id IN ${sql.in(frontier)}
      `;
      const started = yield* readOrdersFromElsewhere(
        rows.flatMap((row) =>
          row.parent_id === null && row.sender_id === null && row.from_thread === null
            ? [ThreadId.make(row.thread_id)]
            : [],
        ),
      );
      for (const id of frontier) above.set(id, null);
      for (const row of rows) {
        const id = ThreadId.make(row.thread_id);
        if (row.to_environment !== null && row.to_thread !== null)
          departedTo.set(id, {
            environmentId: EnvironmentId.make(row.to_environment),
            threadId: ThreadId.make(row.to_thread),
          });
        const manager = row.parent_id ?? row.sender_id;
        above.set(
          id,
          manager !== null
            ? { environmentId: null, threadId: ThreadId.make(manager) }
            : row.from_environment !== null && row.from_thread !== null
              ? {
                  environmentId: EnvironmentId.make(row.from_environment),
                  threadId: ThreadId.make(row.from_thread),
                }
              : (started.get(id) ?? null),
        );
      }
      frontier = [
        ...new Set(
          [...above.values()].flatMap((at) =>
            at !== null && at.environmentId === null && !above.has(at.threadId)
              ? [at.threadId]
              : [],
          ),
        ),
      ];
    }
    return new Map(
      threadIds.map((id): readonly [ThreadId, ThreadManagers] => {
        const here = new Set<ThreadId>();
        let at = above.get(id) ?? null;
        while (at !== null && at.environmentId === null && at.threadId !== id) {
          if (here.has(at.threadId)) break;
          here.add(at.threadId);
          at = above.get(at.threadId) ?? null;
        }
        const elsewhere =
          at === null || at.environmentId === null
            ? []
            : [{ environmentId: at.environmentId, threadId: at.threadId }];
        const departed = [...here].flatMap((manager) => departedTo.get(manager) ?? []);
        return [id, { here, elsewhere: [...elsewhere, ...departed] }];
      }),
    );
  }, NodeSqliteClient.readOnly);

  const readOrdersFromElsewhere = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    if (threadIds.length === 0) return new Map<ThreadId, ThreadAddress>();
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly environment_id: string | null;
      readonly sender_id: string | null;
    }>`
      SELECT t.thread_id,
        COALESCE(
          ${messageField(sql, "$.linkedSender.environmentId", "arrival")},
          purged.environment_id,
          ${messageField(sql, "$.linkedSender.environmentId", "first")}
        ) AS environment_id,
        COALESCE(
          ${messageField(sql, SENDER_ELSEWHERE, "arrival")},
          purged.sender_thread_id,
          ${messageField(sql, SENDER_ELSEWHERE, "first")}
        ) AS sender_id
      FROM orchestration_v2_projection_threads t
      LEFT JOIN purged_thread_orders purged
        ON purged.thread_id = t.thread_id AND purged.started_thread = 1
          AND purged.environment_id <> ''
      LEFT JOIN orchestration_v2_projection_messages arrival
        ON arrival.thread_id = t.thread_id
          AND arrival.message_id IN ${sql.in(threadIds.map(threadMoveMessageId))}
      LEFT JOIN orchestration_v2_projection_messages first ON first.message_id = (
        SELECT message_id FROM orchestration_v2_projection_messages
        WHERE thread_id = t.thread_id AND role = 'user'
        ORDER BY created_at, message_id
        LIMIT 1
      )
      WHERE t.thread_id IN ${sql.in(threadIds)}
    `;
    return new Map(
      rows.flatMap((row) =>
        row.environment_id === null || row.sender_id === null
          ? []
          : [
              [
                ThreadId.make(row.thread_id),
                {
                  environmentId: EnvironmentId.make(row.environment_id),
                  threadId: ThreadId.make(row.sender_id),
                },
              ] as const,
            ],
      ),
    );
  });

  return ThreadOrders.of({
    placesOf,
    read: Effect.fn("ThreadOrders.read")(function* ({ threadIds, from }) {
      return yield* readOrders(sql, threadIds, from);
    }, NodeSqliteClient.readOnly),
    timesOf: Effect.fn("ThreadOrders.timesOf")(function* ({ threadIds, from }) {
      return yield* readOrders(sql, threadIds, from, true);
    }, NodeSqliteClient.readOnly),
    turnsOf,
    managersOf,
  });
});

export const layer = Layer.effect(ThreadOrders, make);
