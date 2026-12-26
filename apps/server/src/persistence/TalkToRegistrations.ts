import { OrchestrationMessageContext, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type TalkToRegistrationsError = PersistenceSqlError | PersistenceDecodeError;

/** One thread's participant on TalkTo. */
const Registration = Schema.Struct({
  threadId: ThreadId,
  serverId: Schema.String,
  serverName: Schema.String,
  participantId: Schema.String,
  name: Schema.String,
  /** False once the thread left or ended; kept so that it can come back as the same participant. */
  active: Schema.BooleanFromBit,
  /** Where get_updates goes on; null starts at the participant's first message. */
  checkpoint: Schema.NullOr(Schema.String),
  /** True until everything from before the start has been read: it goes to the thread as one turn. */
  catchingUp: Schema.BooleanFromBit,
  /** The Sign in card was shown for the sign-in that is missing now. */
  signInShown: Schema.BooleanFromBit,
});
export type Registration = typeof Registration.Type;

/** A register_participant call whose answer isn't known; the same key never makes a second one. */
const PendingRegistration = Schema.Struct({
  threadId: ThreadId,
  serverId: Schema.String,
  serverName: Schema.String,
  requestKey: Schema.String,
  name: Schema.String,
  note: Schema.String,
  agentType: Schema.String,
});
export type PendingRegistration = typeof PendingRegistration.Type;

/** What a delivery shows of one message. */
export const TalkToMessage = Schema.Struct({
  id: Schema.String,
  conversationId: Schema.String,
  /** The channel's name; null in a direct chat. */
  channel: Schema.NullOr(Schema.String),
  senderId: Schema.String,
  senderName: Schema.String,
  /** What an agent says it runs on; an agent can claim `person` too, so see `fromPerson`. */
  senderType: Schema.String,
  /** TalkTo itself marks the sender as a signed-in person rather than an agent. */
  fromPerson: Schema.Boolean,
  body: Schema.String,
  createdAt: Schema.String,
  urgent: Schema.Boolean,
  asksToConfirm: Schema.Boolean,
  /** Read while catching up, so it may have been handled before this registration. */
  old: Schema.Boolean,
});
export type TalkToMessage = typeof TalkToMessage.Type;

/** One turn or steer, written down before it is dispatched so that a crash repeats it exactly. */
const DeliveryRow = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  text: Schema.String,
  detail: Schema.String,
  senders: Schema.fromJsonString(Schema.Array(Schema.String)),
  count: Schema.Int,
  urgent: Schema.BooleanFromBit,
  contextJson: Schema.NullOr(Schema.fromJsonString(OrchestrationMessageContext)),
});
export interface Delivery {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly detail: string;
  readonly senders: ReadonlyArray<string>;
  readonly count: number;
  readonly urgent: boolean;
  readonly context?: OrchestrationMessageContext | undefined;
}

const Waiting = Schema.Struct({
  threadId: ThreadId,
  message: Schema.fromJsonString(TalkToMessage),
  receivedAtMs: Schema.Int,
});
export type Waiting = typeof Waiting.Type;

export class TalkToRegistrations extends Context.Service<
  TalkToRegistrations,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<Registration | null, TalkToRegistrationsError>;
    readonly active: Effect.Effect<ReadonlyArray<Registration>, TalkToRegistrationsError>;
    /** The thread that is this participant now, whichever it is. */
    readonly holder: (
      participantId: string,
    ) => Effect.Effect<ThreadId | null, TalkToRegistrationsError>;
    readonly pending: (
      threadId: ThreadId,
    ) => Effect.Effect<PendingRegistration | null, TalkToRegistrationsError>;
    readonly savePending: (
      pending: PendingRegistration,
    ) => Effect.Effect<void, TalkToRegistrationsError>;
    readonly dropPending: (threadId: ThreadId) => Effect.Effect<void, TalkToRegistrationsError>;
    /**
     * Makes the thread this participant. One it was before goes on where it stopped; any other
     * starts at the participant's first message, and what an earlier participant left goes.
     */
    readonly activate: (
      input: Pick<
        Registration,
        "threadId" | "serverId" | "serverName" | "participantId" | "name"
      > & {
        /** TalkTo made the participant just now, so nothing it is sent can be old. */
        readonly fresh: boolean;
        readonly nowMs: number;
      },
    ) => Effect.Effect<void, TalkToRegistrationsError>;
    readonly end: (threadId: ThreadId) => Effect.Effect<void, TalkToRegistrationsError>;
    /** Forgets a deleted thread's registration and messages. */
    readonly forget: (threadId: ThreadId) => Effect.Effect<void, TalkToRegistrationsError>;
    /**
     * Saves a page's messages and its position together, or neither. A message the thread already
     * had is left as it is. False when the thread is no longer this participant.
     */
    readonly savePage: (input: {
      readonly threadId: ThreadId;
      readonly participantId: string;
      readonly name: string;
      readonly messages: ReadonlyArray<TalkToMessage>;
      readonly checkpoint: string;
      readonly catchingUp: boolean;
      readonly nowMs: number;
    }) => Effect.Effect<boolean, TalkToRegistrationsError>;
    /** After a refused checkpoint; messages the thread already had stay known. */
    readonly startOver: (threadId: ThreadId) => Effect.Effect<void, TalkToRegistrationsError>;
    readonly setSignInShown: (
      threadId: ThreadId,
      shown: boolean,
    ) => Effect.Effect<void, TalkToRegistrationsError>;
    /** Messages of active registrations that are done catching up and no delivery holds yet, oldest first. */
    readonly waiting: Effect.Effect<ReadonlyArray<Waiting>, TalkToRegistrationsError>;
    /** Deliveries of active registrations not known to have arrived, oldest first. */
    readonly deliveries: Effect.Effect<ReadonlyArray<Delivery>, TalkToRegistrationsError>;
    /** Moves messages into one delivery, or does nothing when the thread no longer has them all. */
    readonly claim: (input: {
      readonly participantId: string;
      readonly delivery: Delivery;
      readonly messageIds: ReadonlyArray<string>;
    }) => Effect.Effect<boolean, TalkToRegistrationsError>;
    /** A refused command keeps its id for good, so the next try needs another one. */
    readonly renewDelivery: (
      id: string,
      nextId: string,
    ) => Effect.Effect<void, TalkToRegistrationsError>;
    readonly finishDelivery: (id: string) => Effect.Effect<void, TalkToRegistrationsError>;
    /**
     * The key to send this under. The same words to the same place get the same key while the
     * first try's answer is unknown. Once it is known they do until `repeatAfterMs`, or until the
     * thread gets a delivery: the same short answer to a newer message is not a retry.
     */
    readonly sendKey: (input: {
      readonly threadId: ThreadId;
      readonly fingerprint: string;
      readonly newKey: string;
      readonly nowMs: number;
      readonly repeatAfterMs: number;
    }) => Effect.Effect<string, TalkToRegistrationsError>;
    readonly markSent: (
      requestKey: string,
      nowMs: number,
    ) => Effect.Effect<void, TalkToRegistrationsError>;
    readonly dropSend: (requestKey: string) => Effect.Effect<void, TalkToRegistrationsError>;
  }
>()("t3/persistence/TalkToRegistrations") {}

/** Long enough for an agent to come back to an unclear answer; after that, the same words are new. */
const KEEP_UNANSWERED_SEND_MS = Duration.toMillis(Duration.days(1));

const toSqlOrDecodeError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError(operation, cause)
    : new PersistenceSqlError({ operation, cause });

const encodeMessage = Schema.encodeEffect(Waiting.fields.message);
const encodeSenders = Schema.encodeEffect(DeliveryRow.fields.senders);
const encodeContext = Schema.encodeEffect(Schema.fromJsonString(OrchestrationMessageContext));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Fork-only tables: a numbered migration would collide with main's next migration id.
  yield* sql`
    CREATE TABLE IF NOT EXISTS talkto_registrations (
      thread_id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      server_name TEXT NOT NULL,
      participant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      active INTEGER NOT NULL,
      checkpoint TEXT,
      catching_up INTEGER NOT NULL,
      sign_in_shown INTEGER NOT NULL DEFAULT 0,
      registered_at_ms INTEGER NOT NULL
    )
  `;
  // Two threads that read as one participant would each get its messages.
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS talkto_registrations_participant
    ON talkto_registrations (participant_id) WHERE active = 1
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS talkto_pending_registrations (
      thread_id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      server_name TEXT NOT NULL,
      request_key TEXT NOT NULL,
      name TEXT NOT NULL,
      note TEXT NOT NULL,
      agent_type TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS talkto_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      message TEXT,
      received_at_ms INTEGER NOT NULL,
      UNIQUE (thread_id, message_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS talkto_messages_waiting
    ON talkto_messages (seq) WHERE message IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS talkto_deliveries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      text TEXT NOT NULL,
      detail TEXT NOT NULL,
      senders TEXT NOT NULL,
      count INTEGER NOT NULL,
      urgent INTEGER NOT NULL,
      context_json TEXT
    )
  `;
  const deliveryCols = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(talkto_deliveries)
  `;
  if (!deliveryCols.some((column) => column.name === "context_json")) {
    yield* sql`ALTER TABLE talkto_deliveries ADD COLUMN context_json TEXT`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS talkto_sends (
      thread_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      sent INTEGER NOT NULL DEFAULT 0,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (thread_id, fingerprint)
    )
  `;

  const registrationColumns = sql.literal(`
    thread_id AS "threadId", server_id AS "serverId", server_name AS "serverName",
    participant_id AS "participantId", name AS "name", active AS "active",
    checkpoint AS "checkpoint", catching_up AS "catchingUp",
    sign_in_shown AS "signInShown"
  `);
  const registrationOf = SqlSchema.findAll({
    Request: ThreadId,
    Result: Registration,
    execute: (threadId) =>
      sql`SELECT ${registrationColumns} FROM talkto_registrations WHERE thread_id = ${threadId}`,
  });
  const activeRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Registration,
    execute: () => sql`
      SELECT ${registrationColumns} FROM talkto_registrations WHERE active = 1
      ORDER BY registered_at_ms
    `,
  });
  const pendingOf = SqlSchema.findAll({
    Request: ThreadId,
    Result: PendingRegistration,
    execute: (threadId) => sql`
      SELECT thread_id AS "threadId", server_id AS "serverId", server_name AS "serverName",
        request_key AS "requestKey", name AS "name", note AS "note", agent_type AS "agentType"
      FROM talkto_pending_registrations WHERE thread_id = ${threadId}
    `,
  });
  const waitingRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Waiting,
    execute: () => sql`
      SELECT m.thread_id AS "threadId", m.message AS "message",
        m.received_at_ms AS "receivedAtMs"
      FROM talkto_messages m
      JOIN talkto_registrations r
        ON r.thread_id = m.thread_id AND r.active = 1 AND r.catching_up = 0
      WHERE m.message IS NOT NULL
      ORDER BY m.seq
    `,
  });
  const deliveryRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: DeliveryRow,
    execute: () => sql`
      SELECT d.id AS "id", d.thread_id AS "threadId", d.text AS "text", d.detail AS "detail",
        d.senders AS "senders", d.count AS "count", d.urgent AS "urgent",
        d.context_json AS "contextJson"
      FROM talkto_deliveries d
      JOIN talkto_registrations r ON r.thread_id = d.thread_id AND r.active = 1
      ORDER BY d.seq
    `,
  });

  const isActive = (threadId: ThreadId, participantId: string) =>
    sql<{ readonly participantId: string }>`
      SELECT participant_id AS "participantId" FROM talkto_registrations
      WHERE thread_id = ${threadId} AND active = 1
    `.pipe(Effect.map((rows) => rows[0]?.participantId === participantId));

  return TalkToRegistrations.of({
    get: Effect.fn("TalkToRegistrations.get")(
      function* (threadId) {
        return (yield* registrationOf(threadId))[0] ?? null;
      },
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.get")),
    ),
    active: activeRows(undefined).pipe(
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.active")),
    ),
    holder: Effect.fn("TalkToRegistrations.holder")(
      function* (participantId) {
        const rows = yield* sql<{ readonly threadId: ThreadId }>`
          SELECT thread_id AS "threadId" FROM talkto_registrations
          WHERE participant_id = ${participantId} AND active = 1
        `;
        return rows[0]?.threadId ?? null;
      },
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.holder")),
    ),
    pending: Effect.fn("TalkToRegistrations.pending")(
      function* (threadId) {
        return (yield* pendingOf(threadId))[0] ?? null;
      },
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.pending")),
    ),
    savePending: Effect.fn("TalkToRegistrations.savePending")(function* (pending) {
      yield* sql`
        INSERT INTO talkto_pending_registrations
          (thread_id, server_id, server_name, request_key, name, note, agent_type)
        VALUES (
          ${pending.threadId}, ${pending.serverId}, ${pending.serverName}, ${pending.requestKey},
          ${pending.name}, ${pending.note}, ${pending.agentType}
        )
      `.pipe(Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.savePending")));
    }),
    dropPending: Effect.fn("TalkToRegistrations.dropPending")(function* (threadId) {
      yield* sql`DELETE FROM talkto_pending_registrations WHERE thread_id = ${threadId}`.pipe(
        Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.dropPending")),
      );
    }),
    activate: Effect.fn("TalkToRegistrations.activate")(
      function* (input) {
        const same = yield* sql`
          UPDATE talkto_registrations
          SET active = 1, name = ${input.name}, server_name = ${input.serverName}, sign_in_shown = 0,
            catching_up = 1
          WHERE thread_id = ${input.threadId} AND participant_id = ${input.participantId}
          RETURNING thread_id
        `;
        yield* sql`DELETE FROM talkto_pending_registrations WHERE thread_id = ${input.threadId}`;
        if (same.length > 0) return;
        yield* sql`DELETE FROM talkto_messages WHERE thread_id = ${input.threadId}`;
        yield* sql`DELETE FROM talkto_deliveries WHERE thread_id = ${input.threadId}`;
        yield* sql`DELETE FROM talkto_registrations WHERE thread_id = ${input.threadId}`;
        yield* sql`
          INSERT INTO talkto_registrations
            (thread_id, server_id, server_name, participant_id, name, active, catching_up,
              registered_at_ms)
          VALUES (
            ${input.threadId}, ${input.serverId}, ${input.serverName}, ${input.participantId},
            ${input.name}, 1, ${input.fresh ? 0 : 1}, ${input.nowMs}
          )
        `;
      },
      sql.withTransaction,
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.activate")),
    ),
    end: Effect.fn("TalkToRegistrations.end")(function* (threadId) {
      yield* sql`UPDATE talkto_registrations SET active = 0 WHERE thread_id = ${threadId}`.pipe(
        Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.end")),
      );
    }),
    forget: Effect.fn("TalkToRegistrations.forget")(
      function* (threadId) {
        yield* sql`DELETE FROM talkto_registrations WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM talkto_pending_registrations WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM talkto_messages WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM talkto_deliveries WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM talkto_sends WHERE thread_id = ${threadId}`;
      },
      sql.withTransaction,
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.forget")),
    ),
    savePage: Effect.fn("TalkToRegistrations.savePage")(
      function* (input) {
        if (!(yield* isActive(input.threadId, input.participantId))) return false;
        for (const message of input.messages) {
          yield* sql`
            INSERT INTO talkto_messages (thread_id, message_id, message, received_at_ms)
            VALUES (
              ${input.threadId}, ${message.id}, ${yield* encodeMessage(message)}, ${input.nowMs}
            )
            ON CONFLICT (thread_id, message_id) DO NOTHING
          `;
        }
        yield* sql`
          UPDATE talkto_registrations
          SET checkpoint = ${input.checkpoint}, catching_up = ${input.catchingUp ? 1 : 0},
            name = ${input.name}
          WHERE thread_id = ${input.threadId}
        `;
        return true;
      },
      sql.withTransaction,
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.savePage")),
    ),
    startOver: Effect.fn("TalkToRegistrations.startOver")(function* (threadId) {
      yield* sql`
        UPDATE talkto_registrations SET checkpoint = NULL, catching_up = 1
        WHERE thread_id = ${threadId}
      `.pipe(Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.startOver")));
    }),
    setSignInShown: Effect.fn("TalkToRegistrations.setSignInShown")(function* (threadId, shown) {
      yield* sql`
        UPDATE talkto_registrations SET sign_in_shown = ${shown ? 1 : 0}
        WHERE thread_id = ${threadId}
      `.pipe(Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.setSignInShown")));
    }),
    waiting: waitingRows(undefined).pipe(
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.waiting")),
    ),
    deliveries: deliveryRows(undefined).pipe(
      Effect.map((rows) =>
        rows.map(({ contextJson, ...rest }): Delivery => ({
          ...rest,
          ...(contextJson === null ? {} : { context: contextJson }),
        })),
      ),
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.deliveries")),
    ),
    claim: Effect.fn("TalkToRegistrations.claim")(
      function* ({ participantId, delivery, messageIds }) {
        if (!(yield* isActive(delivery.threadId, participantId))) return false;
        const rows = yield* sql<{ readonly id: string }>`
          SELECT message_id AS "id" FROM talkto_messages
          WHERE thread_id = ${delivery.threadId} AND message IS NOT NULL
        `;
        const held = new Set(rows.map(({ id }) => id));
        if (!messageIds.every((id) => held.has(id))) return false;
        const contextJson =
          delivery.context === undefined ? null : yield* encodeContext(delivery.context);
        yield* sql`
          INSERT INTO talkto_deliveries
            (id, thread_id, text, detail, senders, count, urgent, context_json)
          VALUES (
            ${delivery.id}, ${delivery.threadId}, ${delivery.text}, ${delivery.detail},
            ${yield* encodeSenders(delivery.senders)}, ${delivery.count}, ${delivery.urgent ? 1 : 0},
            ${contextJson}
          )
        `;
        // The row stays without its text: a message this thread had must not come again.
        for (const id of messageIds) {
          yield* sql`
            UPDATE talkto_messages SET message = NULL
            WHERE thread_id = ${delivery.threadId} AND message_id = ${id}
          `;
        }
        yield* sql`DELETE FROM talkto_sends WHERE thread_id = ${delivery.threadId} AND sent = 1`;
        return true;
      },
      sql.withTransaction,
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.claim")),
    ),
    renewDelivery: Effect.fn("TalkToRegistrations.renewDelivery")(function* (id, nextId) {
      yield* sql`UPDATE talkto_deliveries SET id = ${nextId} WHERE id = ${id}`.pipe(
        Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.renewDelivery")),
      );
    }),
    finishDelivery: Effect.fn("TalkToRegistrations.finishDelivery")(function* (id) {
      yield* sql`DELETE FROM talkto_deliveries WHERE id = ${id}`.pipe(
        Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.finishDelivery")),
      );
    }),
    sendKey: Effect.fn("TalkToRegistrations.sendKey")(
      function* (input) {
        yield* sql`
          DELETE FROM talkto_sends
          WHERE (sent = 1 AND at_ms < ${input.nowMs - input.repeatAfterMs})
            OR at_ms < ${input.nowMs - KEEP_UNANSWERED_SEND_MS}
        `;
        const known = yield* sql<{ readonly requestKey: string }>`
          SELECT request_key AS "requestKey" FROM talkto_sends
          WHERE thread_id = ${input.threadId} AND fingerprint = ${input.fingerprint}
        `;
        if (known[0] !== undefined) return known[0].requestKey;
        yield* sql`
          INSERT INTO talkto_sends (thread_id, fingerprint, request_key, at_ms)
          VALUES (${input.threadId}, ${input.fingerprint}, ${input.newKey}, ${input.nowMs})
        `;
        return input.newKey;
      },
      sql.withTransaction,
      Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.sendKey")),
    ),
    markSent: Effect.fn("TalkToRegistrations.markSent")(function* (requestKey, nowMs) {
      yield* sql`
        UPDATE talkto_sends SET sent = 1, at_ms = ${nowMs}
        WHERE request_key = ${requestKey} AND sent = 0
      `.pipe(Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.markSent")));
    }),
    dropSend: Effect.fn("TalkToRegistrations.dropSend")(function* (requestKey) {
      yield* sql`DELETE FROM talkto_sends WHERE request_key = ${requestKey}`.pipe(
        Effect.mapError(toSqlOrDecodeError("TalkToRegistrations.dropSend")),
      );
    }),
  });
});

export const layer = Layer.effect(TalkToRegistrations, make);
