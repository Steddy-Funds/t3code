import { ThreadId, ThreadRecord } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type ThreadArtifactsError = PersistenceSqlError | PersistenceDecodeError;

/** A Cloudflare repository that may hold this record. */
const SavedRepo = Schema.Struct({ account: Schema.String, repo: Schema.String });
export type SavedRepo = typeof SavedRepo.Type;

export const ThreadArtifact = Schema.Struct({
  threadId: ThreadId,
  /** Null until the thread has enough in it to be worth a record. */
  record: Schema.NullOr(ThreadRecord),
  /** Counts every change to the record or its notes. */
  revision: Schema.Int,
  writtenRevision: Schema.Int,
  savedRevision: Schema.Int,
  /** The commit this database last wrote. The folder on another one holds something else. */
  writtenCommit: Schema.NullOr(Schema.String),
  /** The commit Cloudflare is known to hold. Another one there means a newer copy. */
  savedCommit: Schema.NullOr(Schema.String),
  /** The commit a push last tried to send. Cloudflare may hold it even when no answer came. */
  pushingCommit: Schema.NullOr(Schema.String),
  /** Counts how often the user removed the record. */
  generation: Schema.Int,
  savedRepos: Schema.Array(SavedRepo),
  saveError: Schema.NullOr(Schema.String),
  /** Counts what happened in the thread, so an update can tell whether more came in meanwhile. */
  activity: Schema.Int,
  dueAt: Schema.NullOr(Schema.Int),
  /** Updates in a row that no writer could finish. */
  failures: Schema.Int,
  /** What a deleted thread was called. T3 clears the thread's own title. */
  deletedTitle: Schema.NullOr(Schema.String),
  deletedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type ThreadArtifact = typeof ThreadArtifact.Type;

/** Rows decode their record one by one, so a damaged one cannot fail a query over many. */
const StoredArtifact = Schema.Struct({
  ...ThreadArtifact.fields,
  record: Schema.NullOr(Schema.String),
  savedRepos: Schema.fromJsonString(Schema.Array(SavedRepo)),
});

export const ThreadArtifactNote = Schema.Struct({ name: Schema.String, text: Schema.String });
export type ThreadArtifactNote = typeof ThreadArtifactNote.Type;

/**
 * One change, stored with it. Versions are only ever added; one leaves this table once Cloudflare
 * holds it, and stays for good without Cloudflare.
 */
export const ThreadArtifactVersion = Schema.Struct({
  id: Schema.Int,
  revision: Schema.Int,
  /** The note it changed, or null for the record. */
  note: Schema.NullOr(Schema.String),
  /** The note's text or the record's JSON, or null for a deleted note. */
  content: Schema.NullOr(Schema.String),
  summary: Schema.String,
  at: Schema.String,
});
export type ThreadArtifactVersion = typeof ThreadArtifactVersion.Type;

export interface ThreadArtifactSnapshot {
  readonly artifact: ThreadArtifact;
  readonly notes: ReadonlyArray<ThreadArtifactNote>;
  /** Versions the folder has not committed yet, oldest first. */
  readonly versions: ReadonlyArray<ThreadArtifactVersion>;
}

const StoredListing = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  record: Schema.NullOr(Schema.String),
  matchedNotes: Schema.fromJsonString(Schema.Array(Schema.String)),
  updatedAt: Schema.String,
  deletedAt: Schema.NullOr(Schema.String),
});
type ListedArtifact = Omit<typeof StoredListing.Type, "record"> & Pick<ThreadArtifact, "record">;

export class ThreadArtifacts extends Context.Service<
  ThreadArtifacts,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadArtifact>, ThreadArtifactsError>;
    readonly notes: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadArtifactNote>, ThreadArtifactsError>;
    readonly noteNames: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<string>, ThreadArtifactsError>;
    /**
     * Records and notes of all threads, deleted ones too, last changed first. Each word of `query`
     * is somewhere in them.
     */
    readonly list: (input: {
      readonly query: string | undefined;
      readonly offset: number;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<ListedArtifact>, ThreadArtifactsError>;
    /** Marks new activity. Only `attach` gives a thread its artifact; otherwise it must have one. */
    readonly touch: (input: {
      readonly threadId: ThreadId;
      readonly attach: boolean;
      readonly dueAt: number;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    /** Finds threads deleted since the last call: keeps their titles and makes the rest due now. */
    readonly noticeDeleted: (now: number) => Effect.Effect<void, ThreadArtifactsError>;
    /** Deleted threads whose last part is read, or with `all`, those where nobody will read it. */
    readonly readDeleted: (
      all: boolean,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadArtifactsError>;
    readonly releaseDeleted: (threadId: ThreadId) => Effect.Effect<void, ThreadArtifactsError>;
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
      /** What a reader sees changed. Null stores progress only, with no new version. */
      readonly change: string | null;
      /** When to go on even without new activity: the rest of a long history, or a retry. */
      readonly dueAt: number | null;
      readonly failed?: boolean;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    readonly setNote: (input: {
      readonly threadId: ThreadId;
      readonly name: string;
      readonly text: string;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    readonly unwritten: (
      now: number,
    ) => Effect.Effect<ReadonlyArray<ThreadArtifact>, ThreadArtifactsError>;
    readonly unsaved: (
      now: number,
    ) => Effect.Effect<ReadonlyArray<ThreadArtifact>, ThreadArtifactsError>;
    /** One consistent view of the artifact with what its folder still has to commit. */
    readonly snapshot: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ThreadArtifactSnapshot>, ThreadArtifactsError>;
    readonly written: (input: {
      readonly threadId: ThreadId;
      readonly revision: number;
      readonly commit: string;
      readonly throughVersion: number;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    /** The folder is gone: commit every version still here again, and join what Cloudflare has. */
    readonly rebuild: (threadId: ThreadId) => Effect.Effect<void, ThreadArtifactsError>;
    /** Forgets everything stored for the thread and starts over from `record`. */
    readonly startOver: (input: {
      readonly threadId: ThreadId;
      readonly record: ThreadRecord;
      readonly generation: number;
      /** Repositories elsewhere that still hold the removed record. */
      readonly savedRepos: ReadonlyArray<SavedRepo>;
      /** Digests of files that T3 must not copy into the record again. */
      readonly removed: ReadonlyArray<string>;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    /** What the user removed from the record that may still be in the thread's sandbox. */
    readonly removed: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlySet<string>, ThreadArtifactsError>;
    readonly writeFailed: (
      threadId: ThreadId,
      retryAt: number,
    ) => Effect.Effect<void, ThreadArtifactsError>;
    /** Notes every repository the record may be in, before anything is sent there. */
    readonly savingTo: (
      threadId: ThreadId,
      savedRepos: ReadonlyArray<SavedRepo>,
    ) => Effect.Effect<void, ThreadArtifactsError>;
    /** `arrived` is a commit an earlier push did deliver, though nothing could record it then. */
    readonly pushing: (
      threadId: ThreadId,
      commit: string,
      arrived: string | null,
    ) => Effect.Effect<void, ThreadArtifactsError>;
    readonly saved: (input: {
      readonly threadId: ThreadId;
      readonly revision: number;
      readonly commit: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    readonly saveFailed: (input: {
      readonly threadId: ThreadId;
      readonly error: string;
      readonly retryAt: number;
    }) => Effect.Effect<void, ThreadArtifactsError>;
    /**
     * Goes on from a copy on Cloudflare that this database does not know, as after a restore from
     * a backup. Notes changed or deleted here since the last save stay so. A null record keeps the
     * one here.
     */
    readonly adopt: (input: {
      readonly threadId: ThreadId;
      readonly record: ThreadRecord | null;
      readonly notes: ReadonlyArray<ThreadArtifactNote>;
      readonly revision: number;
      readonly commit: string;
      readonly dueAt: number;
      readonly now: string;
    }) => Effect.Effect<void, ThreadArtifactsError>;
  }
>()("t3/persistence/ThreadArtifacts") {}

const toError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError(operation, cause)
    : new PersistenceSqlError({ operation, cause });

/** A lowercase word as SQLite's `lower` leaves it, which only knows A to Z: `Écran`, `ÉCRAN`. */
const formsOf = (word: string) => [
  ...new Set(
    [word, word.charAt(0).toUpperCase() + word.slice(1), word.toUpperCase()].map((form) =>
      form.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase()),
    ),
  ),
];

const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(ThreadRecord));
const decodeArtifact = Effect.fnUntraced(function* <Row extends { readonly record: string | null }>(
  row: Row,
) {
  return { ...row, record: row.record === null ? null : yield* decodeRecord(row.record) };
});
/** The rows that decode; a damaged one is logged and left as it is. */
const readable = <Row extends { readonly threadId: ThreadId }, A, E>(
  rows: ReadonlyArray<Row>,
  decode: (row: Row) => Effect.Effect<A, E>,
) =>
  Effect.forEach(rows, (row) =>
    decode(row).pipe(
      Effect.tapError(() =>
        Effect.logWarning("A stored thread record could not be read", { threadId: row.threadId }),
      ),
      Effect.option,
    ),
  ).pipe(Effect.map(Arr.getSomes));

const DAY_MS = 24 * 60 * 60_000;

/**
 * Deleted threads whose messages a record still has to read, for a day at most. Creates no tables,
 * since an offline repair asks before it holds the database; a failure keeps no thread.
 */
export const awaitedDeletedThreads = Effect.fn("ThreadArtifacts.awaitedDeletedThreads")(
  function* (sql: SqlClient.SqlClient, now: number) {
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN ('thread_artifacts', 'thread_artifact_deletions')
    `;
    const has = (name: string) => tables.some((table) => table.name === name);
    if (!has("thread_artifacts")) return new Set<string>();
    const since = DateTime.formatIso(DateTime.makeUnsafe(now - DAY_MS));
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT artifact.thread_id
      FROM thread_artifacts AS artifact
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = artifact.thread_id
      WHERE thread.deleted_at > ${since} ${
        has("thread_artifact_deletions")
          ? sql`AND NOT EXISTS (
              SELECT 1 FROM thread_artifact_deletions AS deletion
              WHERE deletion.thread_id = artifact.thread_id AND deletion.released = 1
                AND deletion.deleted_at = thread.deleted_at
            )`
          : sql``
      }
    `;
    return new Set(rows.map(({ thread_id }) => thread_id));
  },
  Effect.catch((cause) =>
    Effect.logWarning("Could not tell which deleted threads a record still reads", { cause }).pipe(
      Effect.as(new Set<string>()),
    ),
  ),
);

const encodeRepos = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(SavedRepo)));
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
      written_commit TEXT,
      saved_commit TEXT,
      pushing_commit TEXT,
      generation INTEGER NOT NULL DEFAULT 0,
      saved_repos TEXT NOT NULL DEFAULT '[]',
      save_error TEXT,
      save_retry_at INTEGER,
      write_retry_at INTEGER,
      failures INTEGER NOT NULL DEFAULT 0,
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
      revision INTEGER NOT NULL,
      PRIMARY KEY (thread_id, name)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_artifact_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      note TEXT,
      content TEXT,
      summary TEXT NOT NULL,
      at TEXT NOT NULL,
      committed INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_artifact_deletions (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      released INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_artifact_removed_files (
      thread_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      PRIMARY KEY (thread_id, digest)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_artifact_versions_by_thread
    ON thread_artifact_versions (thread_id, id)
  `;

  const columns = sql.literal(`
    thread_id AS "threadId", record_json AS "record", revision AS "revision",
    written_revision AS "writtenRevision", saved_revision AS "savedRevision",
    written_commit AS "writtenCommit", saved_commit AS "savedCommit",
    pushing_commit AS "pushingCommit", generation AS "generation", saved_repos AS "savedRepos",
    save_error AS "saveError", failures AS "failures", activity AS "activity", due_at AS "dueAt",
    updated_at AS "updatedAt",
    (SELECT title FROM thread_artifact_deletions AS deletion
      WHERE deletion.thread_id = thread_artifacts.thread_id) AS "deletedTitle",
    (SELECT deleted_at FROM orchestration_v2_projection_threads AS thread
      WHERE thread.thread_id = thread_artifacts.thread_id) AS "deletedAt"
  `);
  const findIds = SqlSchema.findAll({
    Request: Schema.Boolean,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: (all) => sql`
      SELECT deletion.thread_id AS "threadId"
      FROM thread_artifact_deletions AS deletion
      LEFT JOIN thread_artifacts AS artifact ON artifact.thread_id = deletion.thread_id
      WHERE deletion.released = 0 AND (${all ? 1 : 0} = 1 OR artifact.due_at IS NULL)
    `,
  });
  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: StoredArtifact,
    execute: (threadId) =>
      sql`SELECT ${columns} FROM thread_artifacts WHERE thread_id = ${threadId}`,
  });
  const findNotes = SqlSchema.findAll({
    Request: ThreadId,
    Result: ThreadArtifactNote,
    execute: (threadId) =>
      sql`SELECT name, text FROM thread_artifact_notes WHERE thread_id = ${threadId} ORDER BY name`,
  });
  const findNoteNames = SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ name: Schema.String }),
    execute: (threadId) =>
      sql`SELECT name FROM thread_artifact_notes WHERE thread_id = ${threadId} ORDER BY name`,
  });
  const findVersions = SqlSchema.findAll({
    Request: ThreadId,
    Result: ThreadArtifactVersion,
    execute: (threadId) => sql`
      SELECT id, revision, note, content, summary, at FROM thread_artifact_versions
      WHERE thread_id = ${threadId} AND committed = 0 ORDER BY id
    `,
  });
  /** Call it inside the transaction that made the change, after its revision went up. */
  const addVersion = (input: {
    readonly threadId: ThreadId;
    readonly note: string | null;
    readonly content: string | null;
    readonly summary: string;
    readonly now: string;
  }) => sql`
    INSERT INTO thread_artifact_versions (thread_id, revision, note, content, summary, at)
    SELECT thread_id, revision, ${input.note}, ${input.content}, ${input.summary}, ${input.now}
    FROM thread_artifacts WHERE thread_id = ${input.threadId}
  `;
  const findDue = SqlSchema.findOneOption({
    Request: Schema.Int,
    Result: StoredArtifact,
    execute: (now) =>
      // Deleting a project makes many threads due at once. Those the user still works in go first.
      sql`
        SELECT ${columns} FROM thread_artifacts WHERE due_at <= ${now}
        ORDER BY thread_id IN (SELECT thread_id FROM thread_artifact_deletions), due_at LIMIT 1
      `,
  });
  const findUnwritten = SqlSchema.findAll({
    Request: Schema.Int,
    Result: StoredArtifact,
    execute: (now) => sql`
      SELECT ${columns} FROM thread_artifacts
      WHERE written_revision < revision AND COALESCE(write_retry_at, 0) <= ${now}
      ORDER BY updated_at LIMIT 20
    `,
  });
  const findUnsaved = SqlSchema.findAll({
    Request: Schema.Int,
    Result: StoredArtifact,
    execute: (now) => sql`
      SELECT ${columns} FROM thread_artifacts
      WHERE written_commit IS NOT NULL
        AND (written_commit IS NOT saved_commit OR saved_revision < written_revision)
        AND written_revision = revision AND COALESCE(save_retry_at, 0) <= ${now}
      ORDER BY updated_at DESC LIMIT 5
    `,
  });
  const findListed = SqlSchema.findAll({
    Request: Schema.Struct({
      words: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
      offset: Schema.Int,
      limit: Schema.Int,
    }),
    Result: StoredListing,
    execute: ({ words, offset, limit }) => sql`
      WITH form AS (
        SELECT word.key AS word, form.value AS text
        FROM json_each(${words}) AS word, json_each(word.value) AS form
      ),
      held AS (
        SELECT DISTINCT note.thread_id, note.name, form.word
        FROM thread_artifact_notes AS note
        JOIN form ON instr(note.name, form.text) > 0 OR instr(lower(note.text), form.text) > 0
      ),
      matched AS (
        SELECT thread_id, json_group_array(name ORDER BY words DESC, name) AS names
        FROM (SELECT thread_id, name, COUNT(*) AS words FROM held GROUP BY thread_id, name)
        GROUP BY thread_id
      )
      SELECT artifact.thread_id AS "threadId", COALESCE(deletion.title, thread.title) AS "title",
        artifact.record_json AS "record", COALESCE(matched.names, '[]') AS "matchedNotes",
        artifact.updated_at AS "updatedAt", thread.deleted_at AS "deletedAt"
      FROM thread_artifacts AS artifact
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = artifact.thread_id
      LEFT JOIN thread_artifact_deletions AS deletion
        ON deletion.thread_id = artifact.thread_id AND thread.deleted_at IS NOT NULL
      LEFT JOIN matched ON matched.thread_id = artifact.thread_id
      WHERE artifact.revision > 0
        AND (artifact.record_json IS NOT NULL OR EXISTS (
          SELECT 1 FROM thread_artifact_notes AS note WHERE note.thread_id = artifact.thread_id
        ))
        AND NOT EXISTS (
          SELECT 1 FROM json_each(${words}) AS word
          WHERE NOT EXISTS (
            SELECT 1 FROM form
            WHERE form.word = word.key AND (instr(lower(COALESCE(deletion.title, thread.title)), form.text) > 0
              OR EXISTS (
                SELECT 1 FROM json_tree(
                  CASE WHEN json_valid(artifact.record_json) THEN artifact.record_json END
                ) AS part
                WHERE part.key IN ('goal', 'summary', 'quote', 'note', 'text', 'answer')
                  AND instr(lower(part.atom), form.text) > 0
              ))
          )
          AND NOT EXISTS (
            SELECT 1 FROM held
            WHERE held.thread_id = artifact.thread_id AND held.word = word.key
          )
        )
      ORDER BY artifact.updated_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `,
  });

  return ThreadArtifacts.of({
    get: Effect.fn("ThreadArtifacts.get")(
      function* (threadId) {
        const row = yield* find(threadId);
        return Option.isNone(row) ? Option.none() : Option.some(yield* decodeArtifact(row.value));
      },
      Effect.mapError(toError("ThreadArtifacts.get")),
    ),
    notes: Effect.fn("ThreadArtifacts.notes")(
      (threadId) => findNotes(threadId),
      Effect.mapError(toError("ThreadArtifacts.notes")),
    ),
    noteNames: Effect.fn("ThreadArtifacts.noteNames")(
      (threadId) =>
        findNoteNames(threadId).pipe(Effect.map((rows) => rows.map(({ name }) => name))),
      Effect.mapError(toError("ThreadArtifacts.noteNames")),
    ),
    list: Effect.fn("ThreadArtifacts.list")(
      function* ({ query, offset, limit }) {
        const rows = yield* findListed({
          words: [...new Set(query?.toLowerCase().match(/\S+/gu))].map(formsOf),
          offset,
          limit,
        });
        return yield* readable(rows, decodeArtifact);
      },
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
    noticeDeleted: Effect.fn("ThreadArtifacts.noticeDeleted")(
      function* (now) {
        // One that was imported anew lives again, or was deleted a second time since.
        yield* sql`
          DELETE FROM thread_artifact_deletions AS deletion WHERE EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS thread
            WHERE thread.thread_id = deletion.thread_id
              AND thread.deleted_at IS NOT deletion.deleted_at
          )
        `;
        const found = yield* sql<{ readonly thread_id: string }>`
          INSERT INTO thread_artifact_deletions (thread_id, title, deleted_at)
          SELECT thread.thread_id, thread.title, thread.deleted_at
          FROM thread_artifacts AS artifact
          JOIN orchestration_v2_projection_threads AS thread
            ON thread.thread_id = artifact.thread_id
          WHERE thread.deleted_at IS NOT NULL AND thread.thread_id NOT IN (
            SELECT thread_id FROM thread_artifact_deletions
          )
          RETURNING thread_id
        `;
        if (found.length === 0) return;
        yield* sql`
          UPDATE thread_artifacts SET activity = activity + 1, due_at = ${now}
          WHERE thread_id IN ${sql.in(found.map(({ thread_id }) => thread_id))}
        `;
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.noticeDeleted")),
    ),
    readDeleted: Effect.fn("ThreadArtifacts.readDeleted")(
      function* (all) {
        return (yield* findIds(all)).map(({ threadId }) => threadId);
      },
      Effect.mapError(toError("ThreadArtifacts.readDeleted")),
    ),
    releaseDeleted: Effect.fn("ThreadArtifacts.releaseDeleted")(
      function* (threadId) {
        yield* sql`
          UPDATE thread_artifact_deletions
          SET released = 1, title = CASE
            WHEN EXISTS (
              SELECT 1 FROM thread_artifacts WHERE thread_id = ${threadId} AND revision > 0
            ) THEN title ELSE 'Deleted thread' END
          WHERE thread_id = ${threadId}
        `;
      },
      Effect.mapError(toError("ThreadArtifacts.releaseDeleted")),
    ),
    takeDue: Effect.fn("ThreadArtifacts.takeDue")(
      function* ({ now, leaseUntil }) {
        const due = yield* findDue(now);
        if (Option.isNone(due)) return Option.none();
        // Before decoding, so a damaged row steps aside for the others.
        yield* sql`
          UPDATE thread_artifacts SET due_at = ${leaseUntil}
          WHERE thread_id = ${due.value.threadId}
        `;
        return Option.some(yield* decodeArtifact(due.value));
      },
      Effect.mapError(toError("ThreadArtifacts.takeDue")),
    ),
    finish: Effect.fn("ThreadArtifacts.finish")(
      function* (input) {
        const record = input.record === null ? null : yield* encodeRecord(input.record);
        const changed = input.change === null ? 0 : 1;
        yield* sql`
          UPDATE thread_artifacts
          SET record_json = ${record},
            failures = ${input.failed === true ? sql`failures + 1` : sql`0`},
            revision = revision + ${changed},
            updated_at = CASE WHEN ${changed} = 1 THEN ${input.now} ELSE updated_at END,
            due_at = CASE WHEN activity = ${input.activity} THEN ${input.dueAt}
              ELSE MIN(due_at, COALESCE(${input.dueAt}, due_at)) END
          WHERE thread_id = ${input.threadId}
        `;
        if (input.change === null) return;
        yield* addVersion({
          threadId: input.threadId,
          note: null,
          content: record,
          summary: input.change,
          now: input.now,
        });
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.finish")),
    ),
    setNote: Effect.fn("ThreadArtifacts.setNote")(
      function* ({ threadId, name, text, now }) {
        const current = (yield* findNotes(threadId)).find((note) => note.name === name);
        if ((current?.text ?? "") === text) return;
        yield* sql`
          INSERT INTO thread_artifacts (thread_id, created_at, updated_at)
          VALUES (${threadId}, ${now}, ${now})
          ON CONFLICT (thread_id) DO NOTHING
        `;
        yield* sql`
          UPDATE thread_artifacts SET revision = revision + 1, updated_at = ${now}
          WHERE thread_id = ${threadId}
        `;
        yield* text === ""
          ? sql`DELETE FROM thread_artifact_notes WHERE thread_id = ${threadId} AND name = ${name}`
          : sql`
              INSERT INTO thread_artifact_notes (thread_id, name, text, revision)
              SELECT thread_id, ${name}, ${text}, revision FROM thread_artifacts
              WHERE thread_id = ${threadId}
              ON CONFLICT (thread_id, name)
              DO UPDATE SET text = excluded.text, revision = excluded.revision
            `;
        const did = text === "" ? "deleted" : current === undefined ? "added" : "changed";
        yield* addVersion({
          threadId,
          note: name,
          content: text === "" ? null : text,
          summary: `note ${name} ${did}`,
          now,
        });
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.setNote")),
    ),
    snapshot: Effect.fn("ThreadArtifacts.snapshot")(
      function* (threadId) {
        const row = yield* find(threadId);
        if (Option.isNone(row)) return Option.none();
        return Option.some({
          artifact: yield* decodeArtifact(row.value),
          notes: yield* findNotes(threadId),
          versions: yield* findVersions(threadId),
        });
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.snapshot")),
    ),
    rebuild: Effect.fn("ThreadArtifacts.rebuild")(
      function* (threadId) {
        yield* sql`UPDATE thread_artifact_versions SET committed = 0 WHERE thread_id = ${threadId}`;
        yield* sql`
          UPDATE thread_artifacts
          SET written_revision = -1, write_retry_at = NULL, save_retry_at = NULL
          WHERE thread_id = ${threadId}
        `;
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.rebuild")),
    ),
    startOver: Effect.fn("ThreadArtifacts.startOver")(
      function* ({ threadId, record, generation, savedRepos, removed, now }) {
        yield* sql`DELETE FROM thread_artifact_versions WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM thread_artifact_notes WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM thread_artifacts WHERE thread_id = ${threadId}`;
        yield* sql`
          UPDATE thread_artifact_deletions SET title = 'Deleted thread' WHERE thread_id = ${threadId}
        `;
        yield* sql`
          INSERT INTO thread_artifacts
            (thread_id, record_json, generation, saved_repos, created_at, updated_at)
          VALUES (${threadId}, ${yield* encodeRecord(record)}, ${generation},
            ${yield* encodeRepos(savedRepos)}, ${now}, ${now})
        `;
        for (const digest of removed)
          yield* sql`
            INSERT INTO thread_artifact_removed_files (thread_id, digest)
            VALUES (${threadId}, ${digest}) ON CONFLICT DO NOTHING
          `;
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.startOver")),
    ),
    removed: Effect.fn("ThreadArtifacts.removed")(
      function* (threadId) {
        const rows = yield* sql<{ readonly digest: string }>`
          SELECT digest FROM thread_artifact_removed_files WHERE thread_id = ${threadId}
        `;
        return new Set(rows.map(({ digest }) => digest));
      },
      Effect.mapError(toError("ThreadArtifacts.removed")),
    ),
    unwritten: Effect.fn("ThreadArtifacts.unwritten")(
      function* (now) {
        return yield* readable(yield* findUnwritten(now), decodeArtifact);
      },
      Effect.mapError(toError("ThreadArtifacts.unwritten")),
    ),
    unsaved: Effect.fn("ThreadArtifacts.unsaved")(
      function* (now) {
        return yield* readable(yield* findUnsaved(now), decodeArtifact);
      },
      Effect.mapError(toError("ThreadArtifacts.unsaved")),
    ),
    written: Effect.fn("ThreadArtifacts.written")(
      function* ({ threadId, revision, commit, throughVersion }) {
        yield* sql`
          UPDATE thread_artifacts SET written_revision = ${revision}, written_commit = ${commit},
            write_retry_at = NULL
          WHERE thread_id = ${threadId}
        `;
        yield* sql`
          UPDATE thread_artifact_versions SET committed = 1
          WHERE thread_id = ${threadId} AND id <= ${throughVersion}
        `;
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.written")),
    ),
    writeFailed: Effect.fn("ThreadArtifacts.writeFailed")(
      function* (threadId, retryAt) {
        yield* sql`
          UPDATE thread_artifacts SET write_retry_at = ${retryAt} WHERE thread_id = ${threadId}
        `;
      },
      Effect.mapError(toError("ThreadArtifacts.writeFailed")),
    ),
    savingTo: Effect.fn("ThreadArtifacts.savingTo")(
      function* (threadId, savedRepos) {
        yield* sql`
          UPDATE thread_artifacts SET saved_repos = ${yield* encodeRepos(savedRepos)}
          WHERE thread_id = ${threadId}
        `;
      },
      Effect.mapError(toError("ThreadArtifacts.savingTo")),
    ),
    pushing: Effect.fn("ThreadArtifacts.pushing")(
      function* (threadId, commit, arrived) {
        yield* sql`
          UPDATE thread_artifacts
          SET pushing_commit = ${commit}, saved_commit = COALESCE(${arrived}, saved_commit)
          WHERE thread_id = ${threadId}
        `;
      },
      Effect.mapError(toError("ThreadArtifacts.pushing")),
    ),
    saved: Effect.fn("ThreadArtifacts.saved")(
      function* ({ threadId, revision, commit }) {
        yield* sql`
          UPDATE thread_artifacts
          SET saved_revision = ${revision}, saved_commit = ${commit}, written_commit = ${commit},
            pushing_commit = NULL, save_error = NULL, save_retry_at = NULL
          WHERE thread_id = ${threadId}
        `;
        yield* sql`
          DELETE FROM thread_artifact_versions WHERE thread_id = ${threadId} AND committed = 1
        `;
      },
      sql.withTransaction,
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
        const record = input.record === null ? null : yield* encodeRecord(input.record);
        yield* sql`
          DELETE FROM thread_artifact_notes
          WHERE thread_id = ${input.threadId} AND revision <= (
            SELECT saved_revision FROM thread_artifacts WHERE thread_id = ${input.threadId}
          )
        `;
        // One revision past both copies, so the merged result is written and pushed.
        yield* sql`
          UPDATE thread_artifacts
          SET record_json = COALESCE(${record}, record_json),
            revision = MAX(revision, ${input.revision}) + 1,
            written_revision = -1, saved_commit = ${input.commit}, pushing_commit = NULL,
            save_error = NULL, save_retry_at = NULL,
            activity = activity + 1, due_at = ${input.dueAt}, updated_at = ${input.now}
          WHERE thread_id = ${input.threadId}
        `;
        for (const { name, text } of input.notes) {
          yield* sql`
            INSERT INTO thread_artifact_notes (thread_id, name, text, revision)
            SELECT thread_id, ${name}, ${text}, 0 FROM thread_artifacts
            WHERE thread_id = ${input.threadId} AND NOT EXISTS (
              SELECT 1 FROM thread_artifact_versions AS change
              WHERE change.thread_id = ${input.threadId} AND change.note = ${name}
                AND change.revision > saved_revision
            )
            ON CONFLICT (thread_id, name) DO NOTHING
          `;
        }
      },
      sql.withTransaction,
      Effect.mapError(toError("ThreadArtifacts.adopt")),
    ),
  });
});

export const layer = Layer.effect(ThreadArtifacts, make);
