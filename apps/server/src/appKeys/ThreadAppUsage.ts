import { ThreadId, type ThreadUsageApp } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import type { ChildKey } from "./GatewayChildKeys.ts";

export interface CountedKey {
  readonly threadId: ThreadId;
  readonly label: string;
  readonly total: ChildKey;
}

export class ThreadAppUsage extends Context.Service<
  ThreadAppUsage,
  {
    readonly record: (
      keys: ReadonlyArray<CountedKey>,
      at: DateTime.Utc,
    ) => Effect.Effect<void, PersistenceSqlError>;
    readonly usedBy: (id: string) => Effect.Effect<number, PersistenceSqlError>;
    readonly forThreads: (
      threadIds: ReadonlyArray<ThreadId>,
      since?: DateTime.Utc,
    ) => Effect.Effect<ReadonlyMap<ThreadId, ReadonlyArray<ThreadUsageApp>>, PersistenceSqlError>;
  }
>()("t3/appKeys/ThreadAppUsage") {}

export const addAppCalls = (a: ThreadUsageApp, b: ThreadUsageApp): ThreadUsageApp => ({
  label: a.label,
  usd: a.usd + b.usd,
  calls: a.calls + b.calls,
  unpricedModels: [...new Set([...a.unpricedModels, ...b.unpricedModels])],
});

interface Totals {
  readonly used_usd: number;
  readonly calls: number;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_write_5m_tokens: number;
  readonly cache_write_1h_tokens: number;
  readonly output_tokens: number;
}

const NOTHING: Totals = {
  used_usd: 0,
  calls: 0,
  input_tokens: 0,
  cached_input_tokens: 0,
  cache_write_5m_tokens: 0,
  cache_write_1h_tokens: 0,
  output_tokens: 0,
};

const totalsOf = ({ used_usd, calls, tokens }: ChildKey): Totals => ({
  used_usd,
  calls,
  input_tokens: tokens.input,
  cached_input_tokens: tokens.cached_input,
  cache_write_5m_tokens: tokens.cache_write_5m,
  cache_write_1h_tokens: tokens.cache_write_1h,
  output_tokens: tokens.output,
});

const combine = (a: Totals, b: Totals, pick: (a: number, b: number) => number): Totals => ({
  used_usd: pick(a.used_usd, b.used_usd),
  calls: pick(a.calls, b.calls),
  input_tokens: pick(a.input_tokens, b.input_tokens),
  cached_input_tokens: pick(a.cached_input_tokens, b.cached_input_tokens),
  cache_write_5m_tokens: pick(a.cache_write_5m_tokens, b.cache_write_5m_tokens),
  cache_write_1h_tokens: pick(a.cache_write_1h_tokens, b.cache_write_1h_tokens),
  output_tokens: pick(a.output_tokens, b.output_tokens),
});

const ModelNames = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeModels = Schema.encodeSync(ModelNames);
const decodeModels = Schema.decodeSync(ModelNames);

const sqlError = (operation: string) =>
  Effect.mapError(
    (cause: unknown) =>
      new PersistenceSqlError({ operation: `ThreadAppUsage.${operation}`, cause }),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_app_usage (
      entry_id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      label TEXT NOT NULL,
      at TEXT NOT NULL,
      usd REAL NOT NULL,
      calls INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      cache_write_5m_tokens INTEGER NOT NULL,
      cache_write_1h_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      unpriced_models_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_app_usage_thread_idx ON thread_app_usage(thread_id, at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_app_usage_read (
      key_id TEXT NOT NULL,
      counting_since TEXT NOT NULL,
      used_usd REAL NOT NULL,
      calls INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      cache_write_5m_tokens INTEGER NOT NULL,
      cache_write_1h_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      PRIMARY KEY (key_id, counting_since)
    ) WITHOUT ROWID
  `;

  const recordKey = Effect.fnUntraced(function* (
    { threadId, label, total }: CountedKey,
    at: string,
  ) {
    const key = { key_id: total.id, counting_since: DateTime.formatIso(total.counting_since) };
    const rows = yield* sql<Totals>`
      SELECT used_usd, calls, input_tokens, cached_input_tokens, cache_write_5m_tokens,
        cache_write_1h_tokens, output_tokens
      FROM thread_app_usage_read
      WHERE key_id = ${key.key_id} AND counting_since = ${key.counting_since}
    `;
    const before = rows[0] ?? NOTHING;
    const seen = totalsOf(total);
    const highest = combine(before, seen, Math.max);
    const added = combine(highest, before, (now, then) => now - then);
    const fell = combine(highest, seen, (high, now) => high - now);
    if (Object.values(fell).some((by) => by > 0))
      yield* Effect.logWarning("app-keys.total-fell", {
        id: total.id,
        calls: seen.calls,
        before: before.calls,
      });
    if (!Object.values(added).some((by) => by > 0)) return;
    const { used_usd: usd, ...counts } = added;
    const unpriced = encodeModels(total.unpriced_models ?? []);
    yield* sql`INSERT INTO thread_app_usage ${sql.insert({
      thread_id: threadId,
      label,
      at,
      usd,
      ...counts,
      unpriced_models_json: unpriced,
    })}`;
    yield* sql`INSERT OR REPLACE INTO thread_app_usage_read ${sql.insert({ ...key, ...highest })}`;
  });

  return ThreadAppUsage.of({
    record: Effect.fn("ThreadAppUsage.record")(function* (keys, at) {
      if (keys.length === 0) return;
      const time = DateTime.formatIso(at);
      yield* sql
        .withTransaction(Effect.forEach(keys, (key) => recordKey(key, time), { discard: true }))
        .pipe(sqlError("record"));
    }),
    usedBy: Effect.fn("ThreadAppUsage.usedBy")(function* (id) {
      const rows = yield* sql<{ readonly used_usd: number }>`
        SELECT COALESCE(SUM(used_usd), 0) AS used_usd FROM thread_app_usage_read
        WHERE key_id = ${id}
      `.pipe(sqlError("usedBy"));
      return rows[0]?.used_usd ?? 0;
    }),
    forThreads: Effect.fn("ThreadAppUsage.forThreads")(function* (threadIds, since) {
      if (threadIds.length === 0) return new Map();
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly label: string;
        readonly usd: number;
        readonly calls: number;
        readonly unpriced: string;
      }>`
        SELECT thread_id, label, SUM(usd) AS usd, SUM(calls) AS calls, unpriced_models_json AS unpriced
        FROM thread_app_usage
        WHERE thread_id IN ${sql.in(threadIds)}
          AND ${since === undefined ? sql`TRUE` : sql`at > ${DateTime.formatIso(since)}`}
        GROUP BY thread_id, label, unpriced_models_json
        ORDER BY label
      `.pipe(NodeSqliteClient.readOnly, sqlError("forThreads"));
      const sums = new Map<ThreadId, Map<string, ThreadUsageApp>>();
      for (const row of rows) {
        const threadId = ThreadId.make(row.thread_id);
        const labels = sums.get(threadId) ?? new Map<string, ThreadUsageApp>();
        const { label, usd, calls } = row;
        const added = { label, usd, calls, unpricedModels: decodeModels(row.unpriced) };
        const same = labels.get(label);
        labels.set(label, same === undefined ? added : addAppCalls(same, added));
        sums.set(threadId, labels);
      }
      return new Map([...sums].map(([threadId, labels]) => [threadId, [...labels.values()]]));
    }),
  });
});

export const layer = Layer.effect(ThreadAppUsage, make.pipe(Effect.orDie));
