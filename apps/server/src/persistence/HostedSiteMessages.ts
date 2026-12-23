import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type HostedSiteMessagesRepositoryError = PersistenceSqlError | PersistenceDecodeError;

/** What was said on a page, for one thread. */
export interface HostedSiteMessage {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly site: string;
  readonly url: string;
  readonly text: string;
}

const WaitingMessage = Schema.Struct({
  key: Schema.String,
  threadId: ThreadId,
  site: Schema.String,
  url: Schema.String,
  text: Schema.String,
  /** How many of its commands the thread refused; each send needs a command id of its own. */
  refusals: Schema.Int,
});
export type WaitingMessage = typeof WaitingMessage.Type;

export class HostedSiteMessagesRepository extends Context.Service<
  HostedSiteMessagesRepository,
  {
    /** The feed position everything up to which is saved here; null before the first answer. */
    readonly position: Effect.Effect<number | null, HostedSiteMessagesRepositoryError>;
    /**
     * Saves an answer's messages and its position together, or neither. A message that this
     * server already has for that thread is left as it is.
     */
    readonly save: (input: {
      readonly messages: ReadonlyArray<HostedSiteMessage>;
      readonly position: number;
      readonly nowMs: number;
    }) => Effect.Effect<void, HostedSiteMessagesRepositoryError>;
    /** Messages no thread has yet, in the order they were said. */
    readonly waiting: Effect.Effect<
      ReadonlyArray<WaitingMessage>,
      HostedSiteMessagesRepositoryError
    >;
    readonly countRefusal: (
      message: Pick<HostedSiteMessage, "key" | "threadId">,
    ) => Effect.Effect<void, HostedSiteMessagesRepositoryError>;
    /** Keeps only that the thread had the message, so its key stays taken. */
    readonly finish: (
      message: Pick<HostedSiteMessage, "key" | "threadId">,
    ) => Effect.Effect<void, HostedSiteMessagesRepositoryError>;
  }
>()("t3/persistence/HostedSiteMessages/HostedSiteMessagesRepository") {}

// Longer than the 30 days the feed keeps, so a key is forgotten only after it cannot come again.
const KEEP_MS = Duration.toMillis(Duration.days(45));

const toSqlOrDecodeError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError(operation, cause)
    : new PersistenceSqlError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Fork-only tables: a numbered migration would collide with main's next migration id.
  yield* sql`
    CREATE TABLE IF NOT EXISTS hosted_site_feed (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      position INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hosted_site_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      site TEXT NOT NULL,
      url TEXT NOT NULL,
      text TEXT NOT NULL,
      refusals INTEGER NOT NULL DEFAULT 0,
      received_at_ms INTEGER NOT NULL,
      finished INTEGER NOT NULL DEFAULT 0,
      UNIQUE (key, thread_id)
    )
  `;

  const waitingRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: WaitingMessage,
    execute: () => sql`
      SELECT key AS "key", thread_id AS "threadId", site AS "site", url AS "url", text AS "text",
        refusals AS "refusals"
      FROM hosted_site_messages
      WHERE finished = 0
      ORDER BY seq
    `,
  });

  return HostedSiteMessagesRepository.of({
    position: sql<{ readonly position: number }>`
      SELECT position AS "position" FROM hosted_site_feed WHERE id = 1
    `.pipe(
      Effect.map((rows) => rows[0]?.position ?? null),
      Effect.mapError(toSqlOrDecodeError("HostedSiteMessagesRepository.position")),
    ),
    save: Effect.fn("HostedSiteMessagesRepository.save")(
      function* ({ messages, position, nowMs }) {
        yield* sql`
          DELETE FROM hosted_site_messages
          WHERE finished = 1 AND received_at_ms < ${nowMs - KEEP_MS}
        `;
        for (const message of messages) {
          yield* sql`
            INSERT INTO hosted_site_messages (key, thread_id, site, url, text, received_at_ms)
            VALUES (
              ${message.key}, ${message.threadId}, ${message.site}, ${message.url},
              ${message.text}, ${nowMs}
            )
            ON CONFLICT (key, thread_id) DO NOTHING
          `;
        }
        yield* sql`
          INSERT INTO hosted_site_feed (id, position) VALUES (1, ${position})
          ON CONFLICT (id) DO UPDATE SET position = excluded.position
        `;
      },
      sql.withTransaction,
      Effect.mapError(toSqlOrDecodeError("HostedSiteMessagesRepository.save")),
    ),
    waiting: waitingRows(undefined).pipe(
      Effect.mapError(toSqlOrDecodeError("HostedSiteMessagesRepository.waiting")),
    ),
    countRefusal: Effect.fn("HostedSiteMessagesRepository.countRefusal")(function* (message) {
      yield* sql`
        UPDATE hosted_site_messages SET refusals = refusals + 1
        WHERE key = ${message.key} AND thread_id = ${message.threadId}
      `.pipe(Effect.mapError(toSqlOrDecodeError("HostedSiteMessagesRepository.countRefusal")));
    }),
    finish: Effect.fn("HostedSiteMessagesRepository.finish")(function* (message) {
      yield* sql`
        UPDATE hosted_site_messages SET finished = 1, text = ''
        WHERE key = ${message.key} AND thread_id = ${message.threadId}
      `.pipe(Effect.mapError(toSqlOrDecodeError("HostedSiteMessagesRepository.finish")));
    }),
  });
});

export const layer = Layer.effect(HostedSiteMessagesRepository, make);
