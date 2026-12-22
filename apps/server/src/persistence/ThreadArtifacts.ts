import { ThreadId, ThreadRecord } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type ThreadArtifactsError = PersistenceSqlError | PersistenceDecodeError;

export const ThreadArtifact = Schema.Struct({
  threadId: ThreadId,
  /** Null until the thread has enough in it to be worth a record. */
  record: Schema.NullOr(Schema.fromJsonString(ThreadRecord)),
  /** Counts every change to the record or its notes. */
  revision: Schema.Int,
  writtenRevision: Schema.Int,
  savedRevision: Schema.Int,
  saveError: Schema.NullOr(Schema.String),
  /** Counts what happened in the thread, so an update can tell whether more came in meanwhile. */
  activity: Schema.Int,
  dueAt: Schema.NullOr(Schema.Int),
  updatedAt: Schema.String,
});
export type ThreadArtifact = typeof ThreadArtifact.Type;

export const ThreadArtifactNote = Schema.Struct({ name: Schema.String, text: Schema.String });
export type ThreadArtifactNote = typeof ThreadArtifactNote.Type;

const ListedArtifact = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  record: Schema.fromJsonString(ThreadRecord),
  updatedAt: Schema.String,
});

export class ThreadArtifacts extends Context.Service<
  ThreadArtifacts,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadArtifact>, ThreadArtifactsError>;
    readonly notes: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadArtifactNote>, ThreadArtifactsError>;
    /** Records of threads that still exist, last changed first. */
    readonly list: (input: {
      readonly query: string | undefined;
      readonly offset: number;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<typeof ListedArtifact.Type>, ThreadArtifactsError>;
    /** Marks new activity. Only `attach` gives a thread its artifact; otherwise it must have one. */
    readonly touch: (input: {
      readonly threadId: ThreadId;
      readonly attach: boolean;
      readonly dueAt: number;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    /** Takes the thread that waited longest. It comes up again at `leaseUntil` if no `finish` follows. */
    readonly takeDue: (input: {
      readonly now: number;
      readonly leaseUntil: number;
    }) => Effect.Effect<Option.Option<ThreadArtifact>, ThreadArtifactsError>;
    /** Stores an update that read the thread up to `activity`; anything newer stays due. */
    readonly finish: (input: {
      readonly threadId: ThreadId;
      readonly activity: number;
      readonly record: ThreadRecord | null;
      readonly changed: boolean;
      /** When to go on even without new activity: the rest of a long history, or a retry. */
      readonly dueAt: number | null;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    readonly setNote: (input: {
      readonly threadId: ThreadId;
      readonly name: string;
      readonly text: string;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    readonly unwritten: Effect.Effect<ReadonlyArray<ThreadArtifact>, ThreadArtifactsError>;
    readonly unsaved: (
      now: number,
    ) => Effect.Effect<ReadonlyArray<ThreadArtifact>, ThreadArtifactsError>;
    readonly written: (
      threadId: ThreadId,
      revision: number,
    ) => Effect.Effect<void, ThreadArtifactsError>;
    readonly saved: (
      threadId: ThreadId,
      revision: number,
    ) => Effect.Effect<void, ThreadArtifactsError>;
    readonly saveFailed: (input: {
      readonly threadId: ThreadId;
      readonly error: string;
      readonly retryAt: number;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    /** Takes a newer copy from Cloudflare after this database was restored from an older one. */
    readonly adopt: (input: {
      readonly threadId: ThreadId;
      readonly record: ThreadRecord;
      readonly notes: ReadonlyArray<ThreadArtifactNote>;
      readonly revision: number;
      readonly dueAt: number;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
  }
>()("t3/persistence/ThreadArtifacts") {}

const toError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError(operation, cause)
    : new PersistenceSqlError({ operation, cause });

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(ThreadRecord));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Fork-only tables: a numbered migration would collide with main's next migration id.
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_artifacts (
      thread_id TEXT PRIMARY KEY,
      record_json TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      written_revision INTEGER NOT NULL DEFAULT 0,
      saved_revision INTEGER NOT NULL DEFAULT 0,
      save_error TEXT,
      save_retry_at INTEGER,
      activity INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_artifact_notes (
      thread_id TEXT NOT NULL,
      name TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (thread_id, name)
    )
  `;

  const columns = sql.literal(`
    thread_id AS "threadId", record_json AS "record", revision AS "revision",
    written_revision AS "writtenRevision", saved_revision AS "savedRevision",
    save_error AS "saveError", activity AS "activity", due_at AS "dueAt",
    updated_at AS "updatedAt"
  `);
  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: ThreadArtifact,
    execute: (threadId) =>
      sql`SELECT ${columns} FROM thread_artifacts WHERE thread_id = ${threadId}`,
  });
  const findNotes = SqlSchema.findAll({
    Request: ThreadId,
    Result: ThreadArtifactNote,
    execute: (threadId) =>
      sql`SELECT name, text FROM thread_artifact_notes WHERE thread_id = ${threadId} ORDER BY name`,
  });
  const findDue = SqlSchema.findOneOption({
    Request: Schema.Int,
    Result: ThreadArtifact,
    execute: (now) =>
      sql`SELECT ${columns} FROM thread_artifacts WHERE due_at <= ${now} ORDER BY due_at LIMIT 1`,
  });
  const findUnwritten = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ThreadArtifact,
    execute: () =>
      sql`SELECT ${columns} FROM thread_artifacts WHERE written_revision < revision LIMIT 20`,
  });
  const findUnsaved = SqlSchema.findAll({
    Request: Schema.Int,
    Result: ThreadArtifact,
    execute: (now) => sql`
      SELECT ${columns} FROM thread_artifacts
      WHERE saved_revision < written_revision AND COALESCE(save_retry_at, 0) <= ${now}
      ORDER BY updated_at DESC LIMIT 5
    `,
  });
  const findListed = SqlSchema.findAll({
    Request: Schema.Struct({ query: Schema.String, offset: Schema.Int, limit: Schema.Int }),
    Result: ListedArtifact,
    execute: ({ query, offset, limit }) => sql`
      SELECT artifact.thread_id AS "threadId", thread.title AS "title",
        artifact.record_json AS "record", artifact.updated_at AS "updatedAt"
      FROM thread_artifacts AS artifact
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = artifact.thread_id
      WHERE artifact.record_json IS NOT NULL AND thread.deleted_at IS NULL
        AND (${query} = '' OR instr(lower(thread.title), ${query}) > 0
          OR instr(lower(artifact.record_json), ${query}) > 0)
      ORDER BY artifact.updated_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `,
  });

  const replaceNotes = Effect.fnUntraced(function* (
    threadId: ThreadId,
    notes: ReadonlyArray<ThreadArtifactNote>,
  ) {
    yield* sql`DELETE FROM thread_artifact_notes WHERE thread_id = ${threadId}`;
    for (const { name, text } of notes) {
      yield* sql`INSERT INTO thread_artifact_notes (thread_id, name, text) VALUES (${threadId}, ${name}, ${text})`;
    }
  });

  return ThreadArtifacts.of({
    get: Effect.fn("ThreadArtifacts.get")(
      (threadId) => find(threadId),
      Effect.mapError(toError("ThreadArtifacts.get")),
    ),
    notes: Effect.fn("ThreadArtifacts.notes")(
      (threadId) => findNotes(threadId),
      Effect.mapError(toError("ThreadArtifacts.notes")),
    ),
    list: Effect.fn("ThreadArtifacts.list")(
      ({ query, offset, limit }) =>
        findListed({ query: query?.trim().toLowerCase() ?? "", offset, limit }),
      Effect.mapError(toError("ThreadArtifacts.list")),
    ),
    touch: Effect.fn("ThreadArtifacts.touch")(
      function* ({ threadId, attach, dueAt, now }) {
        if (attach) {
          yield* sql`
          INSERT INTO thread_artifacts (thread_id, created_at, updated_at)
          VALUES (${threadId}, ${now}, ${now})
          ON CONFLICT (thread_id) DO NOTHING
        `;
        }
        yield* sql`
        UPDATE thread_artifacts
        SET activity = activity + 1, due_at = MIN(COALESCE(due_at, ${dueAt}), ${dueAt})
        WHERE thread_id = ${threadId}
      `;
      },
      Effect.mapError(toError("ThreadArtifacts.touch")),
    ),
    takeDue: Effect.fn("ThreadArtifacts.takeDue")(
      function* ({ now, leaseUntil }) {
        const due = yield* findDue(now);
        if (Option.isSome(due)) {
          yield* sql`
          UPDATE thread_artifacts SET due_at = ${leaseUntil}
          WHERE thread_id = ${due.value.threadId}
        `;
        }
        return due;
      },
      Effect.mapError(toError("ThreadArtifacts.takeDue")),
    ),
    finish: Effect.fn("ThreadArtifacts.finish")(
      function* (input) {
        const record = input.record === null ? null : yield* encodeRecord(input.record);
        yield* sql`
        UPDATE thread_artifacts
        SET record_json = ${record},
          revision = revision + ${input.changed ? 1 : 0},
          updated_at = CASE WHEN ${input.changed ? 1 : 0} = 1 THEN ${input.now} ELSE updated_at END,
          due_at = CASE WHEN activity = ${input.activity} THEN ${input.dueAt}
            ELSE MIN(due_at, COALESCE(${input.dueAt}, due_at)) END
        WHERE thread_id = ${input.threadId}
      `;
      },
      Effect.mapError(toError("ThreadArtifacts.finish")),
    ),
    setNote: Effect.fn("ThreadArtifacts.setNote")(
      function* ({ threadId, name, text, now }) {
        yield* sql`
          INSERT INTO thread_artifacts (thread_id, created_at, updated_at)
          VALUES (${threadId}, ${now}, ${now})
          ON CONFLICT (thread_id) DO NOTHING
        `;
        yield* text === ""
          ? sql`DELETE FROM thread_artifact_notes WHERE thread_id = ${threadId} AND name = ${name}`
          : sql`
              INSERT INTO thread_artifact_notes (thread_id, name, text)
              VALUES (${threadId}, ${name}, ${text})
              ON CONFLICT (thread_id, name) DO UPDATE SET text = excluded.text
            `;
        yield* sql`
          UPDATE thread_artifacts SET revision = revision + 1, updated_at = ${now}
          WHERE thread_id = ${threadId}
        `;
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.setNote")),
    ),
    unwritten: findUnwritten(undefined).pipe(
      Effect.mapError(toError("ThreadArtifacts.unwritten")),
      Effect.withSpan("ThreadArtifacts.unwritten"),
    ),
    unsaved: Effect.fn("ThreadArtifacts.unsaved")(
      (now) => findUnsaved(now),
      Effect.mapError(toError("ThreadArtifacts.unsaved")),
    ),
    written: Effect.fn("ThreadArtifacts.written")(
      function* (threadId, revision) {
        yield* sql`UPDATE thread_artifacts SET written_revision = ${revision} WHERE thread_id = ${threadId}`;
      },
      Effect.mapError(toError("ThreadArtifacts.written")),
    ),
    saved: Effect.fn("ThreadArtifacts.saved")(
      function* (threadId, revision) {
        yield* sql`
        UPDATE thread_artifacts
        SET saved_revision = ${revision}, save_error = NULL, save_retry_at = NULL
        WHERE thread_id = ${threadId}
      `;
      },
      Effect.mapError(toError("ThreadArtifacts.saved")),
    ),
    saveFailed: Effect.fn("ThreadArtifacts.saveFailed")(
      function* ({ threadId, error, retryAt }) {
        yield* sql`
        UPDATE thread_artifacts SET save_error = ${error}, save_retry_at = ${retryAt}
        WHERE thread_id = ${threadId}
      `;
      },
      Effect.mapError(toError("ThreadArtifacts.saveFailed")),
    ),
    adopt: Effect.fn("ThreadArtifacts.adopt")(
      function* (input) {
        const record = yield* encodeRecord(input.record);
        yield* sql`
          UPDATE thread_artifacts
          SET record_json = ${record}, revision = ${input.revision}, written_revision = 0,
            saved_revision = ${input.revision}, save_error = NULL, save_retry_at = NULL,
            due_at = ${input.dueAt}, updated_at = ${input.now}
          WHERE thread_id = ${input.threadId}
        `;
        yield* replaceNotes(input.threadId, input.notes);
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.adopt")),
    ),
  });
});

export const layer = Layer.effect(ThreadArtifacts, make);
