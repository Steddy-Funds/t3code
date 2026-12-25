import {
  IsoDateTime,
  ProgressCheckpoint,
  ProjectId,
  RoadmapInitiativeId,
  RoadmapInitiativeRecord,
  RoadmapInitiativeStatus,
  ThreadId,
  ThreadProgressRecord,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type RoadmapStoreError = PersistenceSqlError | PersistenceDecodeError;

export interface ThreadLineageNode {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId | null;
  readonly parentThreadId: ThreadId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class RoadmapStore extends Context.Service<
  RoadmapStore,
  {
    readonly listThreadProgress: Effect.Effect<
      ReadonlyArray<ThreadProgressRecord>,
      RoadmapStoreError
    >;
    readonly getThreadProgress: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadProgressRecord>, RoadmapStoreError>;
    readonly upsertThreadProgress: (
      record: ThreadProgressRecord,
    ) => Effect.Effect<void, RoadmapStoreError>;
    readonly deleteThreadProgress: (threadId: ThreadId) => Effect.Effect<void, RoadmapStoreError>;
    readonly pruneDeletedThread: (threadId: ThreadId) => Effect.Effect<void, RoadmapStoreError>;
    readonly listInitiatives: Effect.Effect<
      ReadonlyArray<RoadmapInitiativeRecord>,
      RoadmapStoreError
    >;
    readonly getInitiative: (
      id: RoadmapInitiativeId,
    ) => Effect.Effect<Option.Option<RoadmapInitiativeRecord>, RoadmapStoreError>;
    readonly upsertInitiative: (
      initiative: RoadmapInitiativeRecord,
    ) => Effect.Effect<void, RoadmapStoreError>;
    readonly deleteInitiative: (
      id: RoadmapInitiativeId,
    ) => Effect.Effect<boolean, RoadmapStoreError>;
    readonly setInitiativeThreads: (
      id: RoadmapInitiativeId,
      threadIds: ReadonlyArray<ThreadId>,
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, RoadmapStoreError>;
    readonly listThreadLineageNodes: Effect.Effect<
      ReadonlyArray<ThreadLineageNode>,
      RoadmapStoreError
    >;
  }
>()("t3/persistence/RoadmapStore") {}

const BooleanFromSqliteInt = Schema.Number.pipe(
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (value) => value !== 0,
      encode: (value) => (value ? 1 : 0),
    }),
  ),
);

const ThreadProgressHeaderRow = Schema.Struct({
  threadId: ThreadProgressRecord.fields.threadId,
  managed: BooleanFromSqliteInt,
  pointsTotal: ThreadProgressRecord.fields.pointsTotal,
  pointsCompleted: ThreadProgressRecord.fields.pointsCompleted,
  scoreLabel: ThreadProgressRecord.fields.scoreLabel,
  status: ThreadProgressRecord.fields.status,
  checkpoints: Schema.fromJsonString(Schema.Array(ProgressCheckpoint)),
  startDate: ThreadProgressRecord.fields.startDate,
  targetDate: ThreadProgressRecord.fields.targetDate,
  updatedAt: ThreadProgressRecord.fields.updatedAt,
});

const ThreadDependencyRow = Schema.Struct({
  threadId: ThreadId,
  dependsOnThreadId: ThreadId,
});

const InitiativeHeaderRow = Schema.Struct({
  id: RoadmapInitiativeId,
  title: RoadmapInitiativeRecord.fields.title,
  description: RoadmapInitiativeRecord.fields.description,
  startDate: RoadmapInitiativeRecord.fields.startDate,
  targetDate: RoadmapInitiativeRecord.fields.targetDate,
  status: RoadmapInitiativeStatus,
  scoreLabel: RoadmapInitiativeRecord.fields.scoreLabel,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const InitiativeThreadRow = Schema.Struct({
  initiativeId: RoadmapInitiativeId,
  threadId: ThreadId,
});

const InitiativeDependencyRow = Schema.Struct({
  initiativeId: RoadmapInitiativeId,
  dependsOnInitiativeId: RoadmapInitiativeId,
});

const ThreadLineageRow = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  parentThreadId: Schema.NullOr(ThreadId),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const toSqlOrDecodeError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError(operation, cause)
    : new PersistenceSqlError({ operation, cause });

export const migrateRoadmapSchema = Effect.fn("RoadmapStore.migrateSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_progress (
      thread_id TEXT PRIMARY KEY,
      managed INTEGER NOT NULL DEFAULT 1,
      points_total REAL NOT NULL DEFAULT 0,
      points_completed REAL NOT NULL DEFAULT 0,
      score_label TEXT,
      status TEXT NOT NULL,
      checkpoints_json TEXT NOT NULL DEFAULT '[]',
      start_date TEXT,
      target_date TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS roadmap_initiatives (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      start_date TEXT NOT NULL,
      target_date TEXT NOT NULL,
      status TEXT NOT NULL,
      score_label TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS roadmap_initiative_threads (
      initiative_id TEXT NOT NULL REFERENCES roadmap_initiatives(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (initiative_id, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS roadmap_initiative_threads_thread_idx
    ON roadmap_initiative_threads (thread_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS roadmap_thread_dependencies (
      thread_id TEXT NOT NULL,
      depends_on_thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, depends_on_thread_id),
      CHECK (thread_id <> depends_on_thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS roadmap_thread_dependencies_dep_idx
    ON roadmap_thread_dependencies (depends_on_thread_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS roadmap_initiative_dependencies (
      initiative_id TEXT NOT NULL REFERENCES roadmap_initiatives(id) ON DELETE CASCADE,
      depends_on_initiative_id TEXT NOT NULL REFERENCES roadmap_initiatives(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (initiative_id, depends_on_initiative_id),
      CHECK (initiative_id <> depends_on_initiative_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS roadmap_initiative_dependencies_dep_idx
    ON roadmap_initiative_dependencies (depends_on_initiative_id)
  `;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrateRoadmapSchema(sql);

  const listProgressRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadProgressHeaderRow,
    execute: () => sql`
      SELECT
        thread_id AS "threadId",
        managed AS "managed",
        points_total AS "pointsTotal",
        points_completed AS "pointsCompleted",
        score_label AS "scoreLabel",
        status AS "status",
        checkpoints_json AS "checkpoints",
        start_date AS "startDate",
        target_date AS "targetDate",
        updated_at AS "updatedAt"
      FROM thread_progress
      ORDER BY updated_at DESC, thread_id ASC
    `,
  });

  const getProgressRow = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: ThreadProgressHeaderRow,
    execute: (threadId) => sql`
      SELECT
        thread_id AS "threadId",
        managed AS "managed",
        points_total AS "pointsTotal",
        points_completed AS "pointsCompleted",
        score_label AS "scoreLabel",
        status AS "status",
        checkpoints_json AS "checkpoints",
        start_date AS "startDate",
        target_date AS "targetDate",
        updated_at AS "updatedAt"
      FROM thread_progress
      WHERE thread_id = ${threadId}
    `,
  });

  const listAllThreadDependencyRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadDependencyRow,
    execute: () => sql`
      SELECT
        thread_id AS "threadId",
        depends_on_thread_id AS "dependsOnThreadId"
      FROM roadmap_thread_dependencies
      ORDER BY created_at ASC, depends_on_thread_id ASC
    `,
  });

  const listThreadDependencyRowsForId = SqlSchema.findAll({
    Request: ThreadId,
    Result: ThreadDependencyRow,
    execute: (threadId) => sql`
      SELECT
        thread_id AS "threadId",
        depends_on_thread_id AS "dependsOnThreadId"
      FROM roadmap_thread_dependencies
      WHERE thread_id = ${threadId}
      ORDER BY created_at ASC, depends_on_thread_id ASC
    `,
  });

  const listInitiativeHeaderRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: InitiativeHeaderRow,
    execute: () => sql`
      SELECT
        id AS "id",
        title AS "title",
        description AS "description",
        start_date AS "startDate",
        target_date AS "targetDate",
        status AS "status",
        score_label AS "scoreLabel",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM roadmap_initiatives
      ORDER BY start_date ASC, title ASC, id ASC
    `,
  });

  const getInitiativeHeaderRow = SqlSchema.findOneOption({
    Request: RoadmapInitiativeId,
    Result: InitiativeHeaderRow,
    execute: (id) => sql`
      SELECT
        id AS "id",
        title AS "title",
        description AS "description",
        start_date AS "startDate",
        target_date AS "targetDate",
        status AS "status",
        score_label AS "scoreLabel",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM roadmap_initiatives
      WHERE id = ${id}
    `,
  });

  const listAllInitiativeThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: InitiativeThreadRow,
    execute: () => sql`
      SELECT
        initiative_id AS "initiativeId",
        thread_id AS "threadId"
      FROM roadmap_initiative_threads
      ORDER BY added_at ASC, thread_id ASC
    `,
  });

  const listInitiativeThreadRowsForId = SqlSchema.findAll({
    Request: RoadmapInitiativeId,
    Result: InitiativeThreadRow,
    execute: (id) => sql`
      SELECT
        initiative_id AS "initiativeId",
        thread_id AS "threadId"
      FROM roadmap_initiative_threads
      WHERE initiative_id = ${id}
      ORDER BY added_at ASC, thread_id ASC
    `,
  });

  const listAllInitiativeDependencyRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: InitiativeDependencyRow,
    execute: () => sql`
      SELECT
        initiative_id AS "initiativeId",
        depends_on_initiative_id AS "dependsOnInitiativeId"
      FROM roadmap_initiative_dependencies
      ORDER BY created_at ASC, depends_on_initiative_id ASC
    `,
  });

  const listInitiativeDependencyRowsForId = SqlSchema.findAll({
    Request: RoadmapInitiativeId,
    Result: InitiativeDependencyRow,
    execute: (id) => sql`
      SELECT
        initiative_id AS "initiativeId",
        depends_on_initiative_id AS "dependsOnInitiativeId"
      FROM roadmap_initiative_dependencies
      WHERE initiative_id = ${id}
      ORDER BY created_at ASC, depends_on_initiative_id ASC
    `,
  });

  const listLineageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadLineageRow,
    execute: () => sql`
      SELECT
        thread_id AS "threadId",
        title AS "title",
        project_id AS "projectId",
        CASE
          WHEN json_valid(payload_json)
            AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_type(payload_json, '$.lineage.parentThreadId') = 'text'
          THEN json_extract(payload_json, '$.lineage.parentThreadId')
          ELSE NULL
        END AS "parentThreadId",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
      ORDER BY created_at ASC, thread_id ASC
    `,
  });

  const encodeProgressRow = Schema.encodeEffect(ThreadProgressHeaderRow);

  const replaceThreadsUnlocked = Effect.fnUntraced(function* (
    id: RoadmapInitiativeId,
    threadIds: ReadonlyArray<ThreadId>,
    addedAt: IsoDateTime,
  ) {
    yield* sql`DELETE FROM roadmap_initiative_threads WHERE initiative_id = ${id}`;
    const unique = [...new Set(threadIds)];
    for (const threadId of unique) {
      yield* sql`
        INSERT INTO roadmap_initiative_threads (initiative_id, thread_id, added_at)
        VALUES (${id}, ${threadId}, ${addedAt})
        ON CONFLICT (initiative_id, thread_id) DO NOTHING
      `;
    }
  });

  const replaceThreadDependenciesUnlocked = Effect.fnUntraced(function* (
    threadId: ThreadId,
    dependsOnThreadIds: ReadonlyArray<ThreadId>,
    createdAt: IsoDateTime,
  ) {
    yield* sql`DELETE FROM roadmap_thread_dependencies WHERE thread_id = ${threadId}`;
    const unique = [...new Set(dependsOnThreadIds)].filter((depId) => depId !== threadId);
    for (const depId of unique) {
      yield* sql`
        INSERT INTO roadmap_thread_dependencies (thread_id, depends_on_thread_id, created_at)
        VALUES (${threadId}, ${depId}, ${createdAt})
        ON CONFLICT (thread_id, depends_on_thread_id) DO NOTHING
      `;
    }
  });

  const replaceInitiativeDependenciesUnlocked = Effect.fnUntraced(function* (
    initiativeId: RoadmapInitiativeId,
    dependsOnInitiativeIds: ReadonlyArray<RoadmapInitiativeId>,
    createdAt: IsoDateTime,
  ) {
    yield* sql`
      DELETE FROM roadmap_initiative_dependencies
      WHERE initiative_id = ${initiativeId}
    `;
    const unique = [...new Set(dependsOnInitiativeIds)].filter((depId) => depId !== initiativeId);
    for (const depId of unique) {
      yield* sql`
        INSERT INTO roadmap_initiative_dependencies (
          initiative_id, depends_on_initiative_id, created_at
        )
        VALUES (${initiativeId}, ${depId}, ${createdAt})
        ON CONFLICT (initiative_id, depends_on_initiative_id) DO NOTHING
      `;
    }
  });

  return RoadmapStore.of({
    listThreadProgress: Effect.gen(function* () {
      const rows = yield* listProgressRows(undefined);
      const depRows = yield* listAllThreadDependencyRows(undefined);
      const depsByThread = new Map<ThreadId, Array<ThreadId>>();
      for (const dep of depRows) {
        const existing = depsByThread.get(dep.threadId);
        if (existing === undefined) {
          depsByThread.set(dep.threadId, [dep.dependsOnThreadId]);
        } else {
          existing.push(dep.dependsOnThreadId);
        }
      }
      return rows.map((row) => ({
        ...row,
        dependsOnThreadIds: depsByThread.get(row.threadId) ?? [],
      }));
    }).pipe(
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.listThreadProgress")),
      Effect.withSpan("RoadmapStore.listThreadProgress"),
    ),
    getThreadProgress: Effect.fn("RoadmapStore.getThreadProgress")(
      function* (threadId) {
        const row = yield* getProgressRow(threadId);
        if (Option.isNone(row)) return Option.none();
        const deps = yield* listThreadDependencyRowsForId(threadId);
        return Option.some({
          ...row.value,
          dependsOnThreadIds: deps.map((dep) => dep.dependsOnThreadId),
        });
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.getThreadProgress")),
    ),
    upsertThreadProgress: Effect.fn("RoadmapStore.upsertThreadProgress")(
      function* (record) {
        const row = yield* encodeProgressRow({
          threadId: record.threadId,
          managed: record.managed,
          pointsTotal: record.pointsTotal,
          pointsCompleted: record.pointsCompleted,
          scoreLabel: record.scoreLabel,
          status: record.status,
          checkpoints: record.checkpoints,
          startDate: record.startDate,
          targetDate: record.targetDate,
          updatedAt: record.updatedAt,
        });
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO thread_progress (
                thread_id, managed, points_total, points_completed, score_label,
                status, checkpoints_json, start_date, target_date, updated_at
              )
              VALUES (
                ${row.threadId}, ${row.managed}, ${row.pointsTotal}, ${row.pointsCompleted},
                ${row.scoreLabel}, ${row.status}, ${row.checkpoints}, ${row.startDate},
                ${row.targetDate}, ${row.updatedAt}
              )
              ON CONFLICT (thread_id) DO UPDATE SET
                managed = excluded.managed,
                points_total = excluded.points_total,
                points_completed = excluded.points_completed,
                score_label = excluded.score_label,
                status = excluded.status,
                checkpoints_json = excluded.checkpoints_json,
                start_date = excluded.start_date,
                target_date = excluded.target_date,
                updated_at = excluded.updated_at
            `;
            yield* replaceThreadDependenciesUnlocked(
              record.threadId,
              record.dependsOnThreadIds,
              record.updatedAt,
            );
          }),
        );
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.upsertThreadProgress")),
    ),
    deleteThreadProgress: Effect.fn("RoadmapStore.deleteThreadProgress")(
      function* (threadId) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM thread_progress WHERE thread_id = ${threadId}`;
            yield* sql`
              DELETE FROM roadmap_thread_dependencies
              WHERE thread_id = ${threadId} OR depends_on_thread_id = ${threadId}
            `;
          }),
        );
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.deleteThreadProgress")),
    ),
    pruneDeletedThread: Effect.fn("RoadmapStore.pruneDeletedThread")(
      function* (threadId) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM thread_progress WHERE thread_id = ${threadId}`;
            yield* sql`DELETE FROM roadmap_initiative_threads WHERE thread_id = ${threadId}`;
            yield* sql`
              DELETE FROM roadmap_thread_dependencies
              WHERE thread_id = ${threadId} OR depends_on_thread_id = ${threadId}
            `;
          }),
        );
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.pruneDeletedThread")),
    ),
    listInitiatives: Effect.gen(function* () {
      const headers = yield* listInitiativeHeaderRows(undefined);
      const links = yield* listAllInitiativeThreadRows(undefined);
      const deps = yield* listAllInitiativeDependencyRows(undefined);
      const threadIdsByInitiative = new Map<RoadmapInitiativeId, Array<ThreadId>>();
      for (const link of links) {
        const existing = threadIdsByInitiative.get(link.initiativeId);
        if (existing === undefined) {
          threadIdsByInitiative.set(link.initiativeId, [link.threadId]);
        } else {
          existing.push(link.threadId);
        }
      }
      const depIdsByInitiative = new Map<RoadmapInitiativeId, Array<RoadmapInitiativeId>>();
      for (const dep of deps) {
        const existing = depIdsByInitiative.get(dep.initiativeId);
        if (existing === undefined) {
          depIdsByInitiative.set(dep.initiativeId, [dep.dependsOnInitiativeId]);
        } else {
          existing.push(dep.dependsOnInitiativeId);
        }
      }
      return headers.map((header) => ({
        ...header,
        registeredThreadIds: threadIdsByInitiative.get(header.id) ?? [],
        dependsOnInitiativeIds: depIdsByInitiative.get(header.id) ?? [],
      }));
    }).pipe(
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.listInitiatives")),
      Effect.withSpan("RoadmapStore.listInitiatives"),
    ),
    getInitiative: Effect.fn("RoadmapStore.getInitiative")(
      function* (id) {
        const header = yield* getInitiativeHeaderRow(id);
        if (Option.isNone(header)) return Option.none();
        const links = yield* listInitiativeThreadRowsForId(id);
        const deps = yield* listInitiativeDependencyRowsForId(id);
        return Option.some({
          ...header.value,
          registeredThreadIds: links.map((link) => link.threadId),
          dependsOnInitiativeIds: deps.map((dep) => dep.dependsOnInitiativeId),
        });
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.getInitiative")),
    ),
    upsertInitiative: Effect.fn("RoadmapStore.upsertInitiative")(
      function* (initiative) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO roadmap_initiatives (
                id, title, description, start_date, target_date,
                status, score_label, created_at, updated_at
              )
              VALUES (
                ${initiative.id}, ${initiative.title}, ${initiative.description},
                ${initiative.startDate}, ${initiative.targetDate}, ${initiative.status},
                ${initiative.scoreLabel}, ${initiative.createdAt}, ${initiative.updatedAt}
              )
              ON CONFLICT (id) DO UPDATE SET
                title = excluded.title,
                description = excluded.description,
                start_date = excluded.start_date,
                target_date = excluded.target_date,
                status = excluded.status,
                score_label = excluded.score_label,
                updated_at = excluded.updated_at
            `;
            yield* replaceThreadsUnlocked(
              initiative.id,
              initiative.registeredThreadIds,
              initiative.updatedAt,
            );
            yield* replaceInitiativeDependenciesUnlocked(
              initiative.id,
              initiative.dependsOnInitiativeIds,
              initiative.updatedAt,
            );
          }),
        );
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.upsertInitiative")),
    ),
    deleteInitiative: Effect.fn("RoadmapStore.deleteInitiative")(
      function* (id) {
        const existing = yield* getInitiativeHeaderRow(id);
        if (Option.isNone(existing)) return false;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM roadmap_initiative_threads WHERE initiative_id = ${id}`;
            yield* sql`
              DELETE FROM roadmap_initiative_dependencies
              WHERE initiative_id = ${id} OR depends_on_initiative_id = ${id}
            `;
            yield* sql`DELETE FROM roadmap_initiatives WHERE id = ${id}`;
          }),
        );
        return true;
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.deleteInitiative")),
    ),
    setInitiativeThreads: Effect.fn("RoadmapStore.setInitiativeThreads")(
      function* (id, threadIds, updatedAt) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* replaceThreadsUnlocked(id, threadIds, updatedAt);
            yield* sql`
              UPDATE roadmap_initiatives
              SET updated_at = ${updatedAt}
              WHERE id = ${id}
            `;
          }),
        );
      },
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.setInitiativeThreads")),
    ),
    listThreadLineageNodes: Effect.gen(function* () {
      const tableExists = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
      `;
      if (tableExists.length === 0) return [];
      return yield* listLineageRows(undefined);
    }).pipe(
      Effect.mapError(toSqlOrDecodeError("RoadmapStore.listThreadLineageNodes")),
      Effect.withSpan("RoadmapStore.listThreadLineageNodes"),
    ),
  });
});

export const layer = Layer.effect(RoadmapStore, make);
