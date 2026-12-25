import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import type { ChildKeyTerms } from "./GatewayChildKeys.ts";

export type ParentName = "own" | "spare";

export interface AppKeyRow {
  readonly gateway: string;
  readonly id: string;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly parent: ParentName;
  readonly instanceId: ProviderInstanceId;
  readonly ownCapUsd: number | null;
  readonly budgetCapUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
  readonly usedBeforeUsd: number;
  readonly sent: ChildKeyTerms | null;
  readonly refusedAt: DateTime.Utc | null;
  readonly isThreadOver: boolean;
}

export type AppKeyRef = Pick<AppKeyRow, "gateway" | "id">;

interface StoredRow {
  readonly gateway: string;
  readonly id: string;
  readonly thread_id: string;
  readonly label: string;
  readonly parent: ParentName;
  readonly instance_id: string;
  readonly own_cap_usd: number | null;
  readonly budget_cap_usd: number | null;
  readonly stop_at: string | null;
  readonly used_before_usd: number;
  readonly sent_cap_usd: number | null;
  readonly sent_expires_at: string | null;
  readonly sent_ended: number;
  readonly refused_at: string | null;
}

const sqlError = (operation: string) =>
  Effect.mapError(
    (cause: unknown) => new PersistenceSqlError({ operation: `AppKeys.${operation}`, cause }),
  );

const encodeList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const timeOf = (text: string | null) =>
  text === null ? null : Option.getOrNull(DateTime.make(text));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_app_keys (
      gateway TEXT NOT NULL,
      id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      label TEXT NOT NULL,
      parent TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      own_cap_usd REAL,
      budget_cap_usd REAL,
      stop_at TEXT,
      used_before_usd REAL NOT NULL DEFAULT 0,
      sent_cap_usd REAL,
      sent_expires_at TEXT,
      sent_ended INTEGER NOT NULL DEFAULT 0,
      refused_at TEXT,
      PRIMARY KEY (gateway, id)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS thread_app_keys_thread_idx ON thread_app_keys(thread_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS thread_app_keys_id_idx ON thread_app_keys(id)`;

  const overThreads = Effect.fnUntraced(function* (threadIds: ReadonlyArray<string>) {
    if (threadIds.length === 0) return new Set<string>();
    const field = (path: string) => sql.literal(`json_extract(t.payload_json, '${path}')`);
    const rows = yield* sql<{ readonly asked: string }>`
      WITH RECURSIVE above(asked, thread_id) AS (
        SELECT value, value FROM json_each(${encodeList([...new Set(threadIds)])})
        UNION
        SELECT above.asked, ${field("$.lineage.parentThreadId")}
        FROM above JOIN orchestration_v2_projection_threads t ON t.thread_id = above.thread_id
        WHERE ${field("$.lineage.relationshipToParent")} = 'subagent'
          AND ${field("$.promotedAt")} IS NULL
          AND ${field("$.lineage.parentThreadId")} IS NOT NULL
      )
      SELECT DISTINCT above.asked
      FROM above LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = above.thread_id
      WHERE t.thread_id IS NULL OR t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL
        OR (above.asked = above.thread_id AND ${field("$.handoff.state")} = 'departed')
    `;
    return new Set(rows.map((row) => row.asked));
  });

  const load = Effect.fnUntraced(function* (rows: ReadonlyArray<StoredRow>) {
    const over = yield* overThreads(rows.map((row) => row.thread_id));
    return rows.map((row): AppKeyRow => {
      const expiresAt = timeOf(row.sent_expires_at);
      return {
        gateway: row.gateway,
        id: row.id,
        threadId: ThreadId.make(row.thread_id),
        label: row.label,
        parent: row.parent,
        instanceId: ProviderInstanceId.make(row.instance_id),
        ownCapUsd: row.own_cap_usd,
        budgetCapUsd: row.budget_cap_usd,
        stopAt: timeOf(row.stop_at),
        usedBeforeUsd: row.used_before_usd,
        sent:
          expiresAt === null
            ? null
            : { capUsd: row.sent_cap_usd, expiresAt, ended: row.sent_ended === 1 },
        refusedAt: timeOf(row.refused_at),
        isThreadOver: over.has(row.thread_id),
      };
    });
  });

  const find = Effect.fnUntraced(function* ({ gateway, id }: AppKeyRef) {
    const rows = yield* sql<StoredRow>`
      SELECT * FROM thread_app_keys WHERE gateway = ${gateway} AND id = ${id}
    `;
    return (yield* load(rows))[0];
  }, sqlError("find"));

  return {
    find,
    isThreadOver: (threadId: ThreadId) =>
      overThreads([threadId]).pipe(
        Effect.map((over) => over.has(threadId)),
        sqlError("isThreadOver"),
      ),
    hasTaken: Effect.fnUntraced(function* (gateway: string) {
      const rows = yield* sql`
        SELECT 1 FROM thread_app_keys
        WHERE gateway = ${gateway} AND sent_expires_at IS NOT NULL LIMIT 1
      `;
      return rows.length > 0;
    }, sqlError("hasTaken")),
    enroll: Effect.fnUntraced(function* (
      row: Pick<
        AppKeyRow,
        "gateway" | "id" | "threadId" | "label" | "parent" | "instanceId" | "ownCapUsd"
      >,
      limits: Pick<AppKeyRow, "budgetCapUsd" | "stopAt">,
    ) {
      yield* sql`
        INSERT INTO thread_app_keys ${sql.insert({
          gateway: row.gateway,
          id: row.id,
          thread_id: row.threadId,
          label: row.label,
          parent: row.parent,
          instance_id: row.instanceId,
          own_cap_usd: row.ownCapUsd,
          budget_cap_usd: limits.budgetCapUsd,
          stop_at: limits.stopAt === null ? null : DateTime.formatIso(limits.stopAt),
        })}
        ON CONFLICT (gateway, id) DO UPDATE SET own_cap_usd = excluded.own_cap_usd
        WHERE own_cap_usd IS NOT excluded.own_cap_usd
      `;
    }, sqlError("enroll")),
    ofThread: Effect.fnUntraced(function* (threadId: ThreadId) {
      const rows = yield* sql<StoredRow>`
        SELECT * FROM thread_app_keys WHERE thread_id = ${threadId}
      `;
      return yield* load(rows);
    }, sqlError("ofThread")),
    remembered: Effect.fnUntraced(function* (now: DateTime.Utc) {
      const rows = yield* sql<StoredRow>`
        SELECT * FROM thread_app_keys
        WHERE sent_ended = 0 OR sent_expires_at > ${DateTime.formatIso(now)}
      `;
      return yield* load(rows);
    }, sqlError("remembered")),
    owners: Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
      const rows = yield* sql<{
        readonly id: string;
        readonly thread_id: string;
        readonly label: string;
      }>`
        SELECT DISTINCT id, thread_id, label FROM thread_app_keys
        WHERE id IN (SELECT value FROM json_each(${encodeList(ids)}))
      `;
      return new Map(
        rows.map((row) => [row.id, { threadId: ThreadId.make(row.thread_id), label: row.label }]),
      );
    }, sqlError("owners")),
    limit: Effect.fnUntraced(function* (
      { gateway, id }: AppKeyRef,
      { budgetCapUsd, stopAt }: Pick<AppKeyRow, "budgetCapUsd" | "stopAt">,
    ) {
      yield* sql`
        UPDATE thread_app_keys
        SET budget_cap_usd = ${budgetCapUsd},
          stop_at = ${stopAt === null ? null : DateTime.formatIso(stopAt)}
        WHERE gateway = ${gateway} AND id = ${id}
      `;
    }, sqlError("limit")),
    taken: Effect.fnUntraced(function* (
      { gateway, id }: AppKeyRef,
      terms: ChildKeyTerms,
      usedBeforeUsd: number,
    ) {
      yield* sql`
        UPDATE thread_app_keys
        SET sent_cap_usd = ${terms.capUsd},
          sent_expires_at = ${DateTime.formatIso(terms.expiresAt)},
          sent_ended = ${terms.ended ? 1 : 0},
          used_before_usd = ${usedBeforeUsd},
          refused_at = NULL
        WHERE gateway = ${gateway} AND id = ${id}
      `;
    }, sqlError("taken")),
    forgottenBut: Effect.fnUntraced(function* (
      known: ReadonlyArray<string>,
      {
        gateway,
        parent,
        instanceIds,
        now,
      }: Pick<AppKeyRow, "gateway" | "parent"> & {
        readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
        readonly now: DateTime.Utc;
      },
    ) {
      yield* sql`
        UPDATE thread_app_keys SET sent_cap_usd = NULL, sent_expires_at = NULL
        WHERE gateway = ${gateway} AND parent = ${parent} AND sent_ended = 0
          AND sent_expires_at > ${DateTime.formatIso(now)}
          AND instance_id IN (SELECT value FROM json_each(${encodeList(instanceIds)}))
          AND id NOT IN (SELECT value FROM json_each(${encodeList(known)}))
      `;
    }, sqlError("forgottenBut")),
    refused: Effect.fnUntraced(function* ({ gateway, id }: AppKeyRef, at: DateTime.Utc) {
      yield* sql`
        UPDATE thread_app_keys SET refused_at = ${DateTime.formatIso(at)}
        WHERE gateway = ${gateway} AND id = ${id}
      `;
    }, sqlError("refused")),
  };
});
