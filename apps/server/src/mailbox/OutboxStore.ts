import {
  AuthSessionId,
  EnvironmentId,
  IsoDateTime,
  MailAgentMessage,
  type MailAnswersRequest,
  type MailAnswersResponse,
  MailArrival,
  MailClosing,
  MailEnvelope,
  MailFileHash,
  MailId,
  MailKey,
  MailMessageId,
  MailReplyDisposition,
  type MailStuck,
  MailUserMessage,
  MailWait,
  type MailWriteBackResponse,
  NonNegativeInt,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";

import { mailDatabase, type MailDatabase, type Rows } from "./mailDatabase.ts";
import type { MailFromT3Ref, OutboxCaller } from "./MailOutbox.ts";
import { firstMessageOf } from "./mailRecord.ts";

const OutgoingMessage = Schema.Struct({
  ...Struct.omit(MailAgentMessage.fields, ["seq"]),
  deliverAt: Schema.optionalKey(IsoDateTime),
});
export type OutgoingMessage = typeof OutgoingMessage.Type;

const AgentDone = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("pending"),
    after: NonNegativeInt,
    requestedAt: IsoDateTime,
  }),
  Schema.Struct({
    state: Schema.Literal("done"),
    after: NonNegativeInt,
    closedAt: IsoDateTime,
  }),
]);
export type AgentDone = typeof AgentDone.Type;

const MailRow = Schema.Struct({
  id: MailId,
  mailbox: EnvironmentId,
  mailboxName: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  sessionId: Schema.NullOr(AuthSessionId),
  client: Schema.NullOr(Schema.String),
  envelope: Schema.fromJsonString(MailEnvelope),
  key: MailKey,
  attemptedAt: Schema.NullOr(IsoDateTime),
  deliveredAt: Schema.NullOr(IsoDateTime),
  lostAt: Schema.NullOr(IsoDateTime),
  closing: Schema.NullOr(Schema.fromJsonString(MailClosing)),
  summarized: Schema.BooleanFromBit,
  readSeq: NonNegativeInt,
  handledSeq: NonNegativeInt,
  agentDone: Schema.NullOr(Schema.fromJsonString(AgentDone)),
});
export type OutgoingMail = typeof MailRow.Type;

const messageRow = { id: MailMessageId, mailId: MailId };
const AgentRow = Schema.Struct({
  ...messageRow,
  by: Schema.Literal("agent"),
  position: NonNegativeInt,
  seq: Schema.NullOr(Schema.Int),
  message: Schema.fromJsonString(OutgoingMessage),
  deliveredAt: Schema.NullOr(IsoDateTime),
  refusedAt: Schema.NullOr(IsoDateTime),
  disposition: Schema.NullOr(MailReplyDisposition),
});
const UserRow = Schema.Struct({
  ...messageRow,
  by: Schema.Literal("user"),
  message: Schema.fromJsonString(MailUserMessage),
  answered: Schema.BooleanFromBit,
  arrival: Schema.NullOr(Schema.fromJsonString(MailArrival)),
  wait: Schema.NullOr(Schema.fromJsonString(MailWait)),
  refusals: NonNegativeInt,
});
export type OutgoingSaid = typeof AgentRow.Type;
export type ReceivedSaid = typeof UserRow.Type;
export type OutboxSaid = OutgoingSaid | ReceivedSaid;

export const inConversation = (each: OutboxSaid) =>
  each.by === "user" ||
  (each.refusedAt === null && (each.seq !== null || each.message.deliverAt === undefined));

export const lastAgentMessage = (said: ReadonlyArray<OutboxSaid>) =>
  said.reduce<OutgoingSaid | undefined>(
    (latest, each) =>
      each.by === "agent" &&
      (each.refusedAt === null || each.disposition === "cancelled") &&
      (latest === undefined || each.position > latest.position)
        ? each
        : latest,
    undefined,
  );

export const waitingReplyOf = (said: ReadonlyArray<OutboxSaid>) => {
  const last = lastAgentMessage(said);
  return last !== undefined &&
    last.seq === null &&
    last.disposition !== "cancelled" &&
    last.message.deliverAt !== undefined
    ? {
        id: last.id,
        deliverAt: last.message.deliverAt,
        atMailbox: last.deliveredAt !== null,
        body: last.message.body,
      }
    : undefined;
};

const RequestRow = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  content: Schema.fromJsonString(Schema.Unknown),
});
const AskRow = Schema.Struct({
  mailId: MailId,
  key: MailKey,
  after: NonNegativeInt,
  closedAt: Schema.NullOr(IsoDateTime),
  waitingReplyId: Schema.NullOr(MailMessageId),
});
const ArrivalRow = Schema.Struct({
  mailId: MailId,
  key: MailKey,
  messageId: MailMessageId,
  arrival: Schema.fromJsonString(MailArrival),
});
const WaitRow = Schema.Struct({
  mailId: MailId,
  key: MailKey,
  messageId: MailMessageId,
  wait: Schema.fromJsonString(Schema.NullOr(MailWait)),
});
const FileRow = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  key: MailKey,
  sha256: MailFileHash,
  bytes: NonNegativeInt,
});
export type WaitingFile = typeof FileRow.Type;
const TurnRow = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  news: NonNegativeInt,
  lookAt: Schema.NullOr(IsoDateTime),
  reminder: Schema.NullOr(Schema.String),
  restoreAt: Schema.NullOr(IsoDateTime),
});
export type AwaitedTurn = typeof TurnRow.Type;

const decodeMails = Schema.decodeUnknownEffect(Schema.Array(MailRow));
const decodeSaid = Schema.decodeUnknownEffect(Schema.Array(Schema.Union([AgentRow, UserRow])));
const decodeAgentRows = Schema.decodeUnknownEffect(Schema.Array(AgentRow));
const decodeRequests = Schema.decodeUnknownEffect(Schema.Array(RequestRow));
const decodeAsks = Schema.decodeUnknownEffect(Schema.Array(AskRow));
const decodeArrivals = Schema.decodeUnknownEffect(Schema.Array(ArrivalRow));
const decodeWaits = Schema.decodeUnknownEffect(Schema.Array(WaitRow));
const decodeFiles = Schema.decodeUnknownEffect(Schema.Array(FileRow));
const decodeTurns = Schema.decodeUnknownEffect(Schema.Array(TurnRow));
const decodeFromT3 = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ threadId: Schema.NullOr(ThreadId), key: Schema.String })),
);
const decodeMailboxes = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ mailbox: EnvironmentId })),
);

const jsonOf = {
  envelope: Schema.encodeEffect(Schema.fromJsonString(MailEnvelope)),
  outgoing: Schema.encodeEffect(Schema.fromJsonString(OutgoingMessage)),
  received: Schema.encodeEffect(Schema.fromJsonString(MailUserMessage)),
  closing: Schema.encodeEffect(Schema.fromJsonString(MailClosing)),
  agentDone: Schema.encodeEffect(Schema.fromJsonString(AgentDone)),
  arrival: Schema.encodeEffect(Schema.fromJsonString(MailArrival)),
  wait: Schema.encodeEffect(Schema.fromJsonString(Schema.NullOr(MailWait))),
  unknown: Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown)),
};
const encodeKey = Schema.encodeEffect(MailKey);

export interface DailySchedule {
  readonly series: string;
  readonly day: string;
}

export interface OutboxRequest {
  readonly id: string;
  readonly content: unknown;
}

export interface ReturnToTell {
  readonly refusals: number;
}

export type OriginalPaths = ReadonlyMap<string, string>;

const callerKeyOf = (caller: OutboxCaller) => {
  switch (caller.origin) {
    case "internal":
      return `thread:${caller.threadId}`;
    case "external":
      return `session:${caller.sessionId}`;
    case "t3":
      return caller.threadId === null ? "t3" : `t3:${caller.threadId}`;
  }
};

export class OutboxStore extends Context.Service<
  OutboxStore,
  MailDatabase & {
    readonly changes: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
    readonly alone: KeyedLock.KeyedLock<MailId>["withLock"];

    readonly scheduled: (slot: DailySchedule) => Rows<OutgoingMail | null>;
    readonly superseded: (now: IsoDateTime) => Rows<{
      readonly ready: ReadonlyArray<MailId>;
      readonly nextAt: IsoDateTime | null;
    }>;
    readonly addMail: (input: {
      readonly schedule?: DailySchedule;
      readonly caller: OutboxCaller;
      readonly mailbox: { readonly environmentId: EnvironmentId; readonly name: string };
      readonly envelope: MailEnvelope;
      readonly key: MailKey;
      readonly paths: OriginalPaths;
      readonly request: OutboxRequest | null;
    }) => Rows<void>;
    readonly addReply: (input: {
      readonly caller: OutboxCaller;
      readonly mailId: MailId;
      readonly message: OutgoingMessage;
      readonly paths: OriginalPaths;
      readonly request: OutboxRequest | null;
    }) => Rows<void>;
    readonly requestOf: (
      caller: OutboxCaller,
      requestId: string,
    ) => Rows<typeof RequestRow.Type | null>;
    readonly mail: (mailId: MailId) => Rows<OutgoingMail | null>;
    readonly mailOf: (caller: OutboxCaller, mailId: MailId) => Rows<OutgoingMail | null>;
    readonly mailsOf: (caller: OutboxCaller) => Rows<ReadonlyArray<OutgoingMail>>;
    readonly openFromT3: Rows<ReadonlyArray<MailFromT3Ref>>;
    readonly said: (mailId: MailId) => Rows<ReadonlyArray<OutboxSaid>>;
    readonly originalPaths: (mailId: MailId) => Rows<ReadonlyMap<string, string>>;
    readonly close: (mailId: MailId, closing: MailClosing) => Rows<void>;
    readonly markRead: (mailId: MailId, seq: number) => Rows<void>;
    readonly queueAgentDone: (mailId: MailId, after: number, now: IsoDateTime) => Rows<void>;
    readonly finishAgentDone: (mailId: MailId, after: number, closedAt: IsoDateTime) => Rows<void>;
    readonly clearAgentDone: (mailId: MailId) => Rows<void>;
    readonly pendingDone: (mailbox: EnvironmentId) => Rows<ReadonlyArray<OutgoingMail>>;

    readonly mailboxes: Rows<ReadonlyArray<EnvironmentId>>;
    readonly toSay: (mailbox: EnvironmentId) => Rows<ReadonlyArray<OutgoingSaid>>;
    readonly startSending: (
      mailId: MailId,
      messageId: MailMessageId,
      now: IsoDateTime,
    ) => Rows<OutgoingMail | null>;
    readonly delivered: (
      messageId: MailMessageId,
      result: MailWriteBackResponse,
      now: IsoDateTime,
    ) => Rows<void>;
    readonly cancelWaiting: (
      mailId: MailId,
      now: IsoDateTime,
      cancelledReplyId?: MailMessageId,
    ) => Rows<void>;
    readonly refused: (messageId: MailMessageId, now: IsoDateTime) => Rows<void>;
    readonly lost: (
      mailbox: EnvironmentId,
      mailIds: ReadonlyArray<MailId>,
      now: IsoDateTime,
    ) => Rows<void>;

    readonly filesToSend: (mailbox: EnvironmentId) => Rows<ReadonlyArray<WaitingFile>>;
    readonly messagesWithWaitingFiles: Rows<ReadonlySet<MailMessageId>>;
    readonly fileDone: (
      mailId: MailId,
      sha256: MailFileHash,
      now: IsoDateTime,
    ) => Rows<ReadonlyArray<MailMessageId>>;

    readonly asks: (
      mailbox: EnvironmentId,
      sending: ReadonlySet<MailMessageId>,
    ) => Rows<MailAnswersRequest["asks"]>;
    readonly takeNews: (
      mailbox: EnvironmentId,
      news: MailAnswersResponse["mails"],
      now: IsoDateTime,
    ) => Rows<ReadonlyArray<MailMessageId>>;
    readonly mailsForThreads: Rows<ReadonlyArray<MailId>>;
    readonly recordArrival: (messageId: MailMessageId, arrival: MailArrival) => Rows<void>;
    readonly recordWait: (
      mailId: MailId,
      wait: MailWait | null,
      messageId?: MailMessageId,
    ) => Rows<void>;
    readonly claimClick: (
      mailId: MailId,
      messageId: MailMessageId,
      now: IsoDateTime,
    ) => Rows<boolean>;
    readonly countRefusal: (messageId: MailMessageId) => Rows<void>;
    readonly returnToTell: (mailId: MailId) => Rows<ReturnToTell | null>;
    readonly returnTold: (mailId: MailId, now: IsoDateTime) => Rows<void>;
    readonly countReturnRefusal: (mailId: MailId) => Rows<void>;

    readonly awaitTurn: (mailId: MailId, messageId: MailMessageId) => Rows<void>;
    readonly awaitsTurnIn: (threadId: ThreadId) => Rows<boolean>;
    readonly turnsMayHaveEnded: (threadId: ThreadId | null) => Rows<void>;
    readonly threadsWithTurnNews: (now: IsoDateTime) => Rows<{
      readonly ready: ReadonlyArray<ThreadId>;
      readonly nextAt: IsoDateTime | null;
    }>;
    readonly awaitedTurns: (threadId: ThreadId) => Rows<ReadonlyArray<AwaitedTurn>>;
    readonly turnGoesOn: (turn: AwaitedTurn, lookAt: IsoDateTime | null) => Rows<void>;
    readonly claimReminder: (
      turns: ReadonlyArray<AwaitedTurn>,
      reminder: string,
      restoreAt: IsoDateTime | null,
    ) => Rows<void>;
    readonly turnsSettled: (turns: ReadonlyArray<AwaitedTurn>) => Rows<void>;
    readonly agentRepliedSince: (mailId: MailId, messageId: MailMessageId) => Rows<boolean>;
    readonly pendingDoneCovers: (mailId: MailId, messageId: MailMessageId) => Rows<boolean>;

    readonly arrivals: (mailbox: EnvironmentId) => Rows<MailAnswersRequest["arrivals"]>;
    readonly arrivalsReported: (
      messageIds: ReadonlyArray<MailMessageId>,
      now: IsoDateTime,
    ) => Rows<void>;

    readonly waits: (mailbox: EnvironmentId) => Rows<NonNullable<MailAnswersRequest["waits"]>>;
    readonly waitsReported: (
      reported: NonNullable<MailAnswersRequest["waits"]>,
      now: IsoDateTime,
    ) => Rows<void>;

    readonly stuck: Rows<ReadonlyArray<MailStuck>>;
    readonly stuckReason: (mailbox: EnvironmentId) => MailStuck["reason"] | null;
    readonly reached: (
      mailbox: EnvironmentId,
      problem: MailStuck["reason"] | null,
    ) => Effect.Effect<void>;
  }
>()("t3/mailbox/OutboxStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.sliding<void>(1);
  const locks = yield* KeyedLock.make<MailId>();
  const problems = new Map<EnvironmentId, MailStuck["reason"]>();

  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox (
      mail_id TEXT PRIMARY KEY,
      mailbox TEXT NOT NULL,
      mailbox_name TEXT NOT NULL,
      origin TEXT NOT NULL,
      caller TEXT NOT NULL,
      thread_id TEXT,
      session_id TEXT,
      client TEXT,
      mail_key TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      moved_at TEXT NOT NULL,
      attempted_at TEXT,
      delivered_at TEXT,
      lost_at TEXT,
      closing_json TEXT,
      summarized INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_schedule (
      series TEXT NOT NULL,
      day TEXT NOT NULL,
      mail_id TEXT NOT NULL UNIQUE,
      deliver_at TEXT NOT NULL,
      PRIMARY KEY (series, day)
    )
  `;
  const outboxColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_outbox)`;
  if (!outboxColumns.some(({ name }) => name === "summarized")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN summarized INTEGER NOT NULL DEFAULT 0`;
  }
  if (!outboxColumns.some(({ name }) => name === "read_seq")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0`;
  }
  if (!outboxColumns.some(({ name }) => name === "handled_seq")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN handled_seq INTEGER NOT NULL DEFAULT 0`;
  }
  if (!outboxColumns.some(({ name }) => name === "agent_done_json")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN agent_done_json TEXT`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_caller ON mailbox_outbox (caller, sent_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_moved ON mailbox_outbox (mailbox, moved_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_thread ON mailbox_outbox (thread_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_message (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      mail_id TEXT NOT NULL,
      author TEXT NOT NULL,
      seq INTEGER,
      message_json TEXT NOT NULL,
      caller TEXT,
      request_id TEXT,
      request_json TEXT,
      delivered_at TEXT,
      refused_at TEXT,
      disposition TEXT,
      arrival_json TEXT,
      arrival_reported_at TEXT,
      refusals INTEGER NOT NULL DEFAULT 0
    )
  `;
  const messageColumns = yield* sql<{
    readonly name: string;
  }>`PRAGMA table_info(mailbox_outbox_message)`;
  if (!messageColumns.some(({ name }) => name === "disposition")) {
    yield* sql`ALTER TABLE mailbox_outbox_message ADD COLUMN disposition TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_outbox_message_mail
    ON mailbox_outbox_message (mail_id, position)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mailbox_outbox_message_request
    ON mailbox_outbox_message (caller, request_id) WHERE request_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_outbox_message_to_say
    ON mailbox_outbox_message (position)
    WHERE author = 'agent' AND delivered_at IS NULL AND refused_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_outbox_message_to_report
    ON mailbox_outbox_message (position)
    WHERE author = 'user' AND arrival_reported_at IS NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_file (
      message_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mail_id TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      original_path TEXT,
      sent_at TEXT,
      PRIMARY KEY (message_id, name)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_file_mail ON mailbox_outbox_file (mail_id)`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_outbox_file_waiting
    ON mailbox_outbox_file (message_id) WHERE sent_at IS NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_click (
      mail_id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_return (
      mail_id TEXT PRIMARY KEY,
      told_at TEXT,
      refusals INTEGER NOT NULL DEFAULT 0
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_wait (
      message_id TEXT PRIMARY KEY,
      wait_json TEXT NOT NULL,
      reported_at TEXT
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_outbox_turn (
      message_id TEXT PRIMARY KEY,
      mail_id TEXT NOT NULL,
      news INTEGER NOT NULL DEFAULT 1,
      looked INTEGER NOT NULL DEFAULT 0,
      look_at TEXT,
      reminder TEXT,
      restore_at TEXT
    )
  `;
  const turnColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_outbox_turn)`;
  if (!turnColumns.some(({ name }) => name === "reminder")) {
    yield* sql`ALTER TABLE mailbox_outbox_turn ADD COLUMN look_at TEXT`;
    yield* sql`ALTER TABLE mailbox_outbox_turn ADD COLUMN reminder TEXT`;
  }
  if (!turnColumns.some(({ name }) => name === "restore_at")) {
    yield* sql`ALTER TABLE mailbox_outbox_turn ADD COLUMN restore_at TEXT`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_turn_mail ON mailbox_outbox_turn (mail_id)`;

  const mailColumns = sql.literal(`
    mail_id AS "id", mailbox AS "mailbox", mailbox_name AS "mailboxName", thread_id AS "threadId",
    session_id AS "sessionId", client AS "client", envelope_json AS "envelope", mail_key AS "key",
    attempted_at AS "attemptedAt", delivered_at AS "deliveredAt", lost_at AS "lostAt",
    closing_json AS "closing", summarized AS "summarized", read_seq AS "readSeq",
    handled_seq AS "handledSeq", agent_done_json AS "agentDone"
  `);
  const agentColumns = sql.literal(`
    said.position AS "position",
    said.message_id AS "id", said.mail_id AS "mailId", said.author AS "by", said.seq AS "seq",
    said.message_json AS "message", said.delivered_at AS "deliveredAt",
    said.refused_at AS "refusedAt", said.disposition AS "disposition"
  `);
  const unsaid = sql.literal(`
    said.author = 'agent' AND said.delivered_at IS NULL AND said.refused_at IS NULL
    AND said.disposition IS NOT 'cancelled'
  `);
  const lastReplyPosition = (mailId: MailId) => sql`
    SELECT MAX(position) FROM mailbox_outbox_message
    WHERE mail_id = ${mailId} AND author = 'agent'
      AND disposition IS NOT 'cancelled' AND refused_at IS NULL
      AND (request_id IS NULL OR request_id NOT LIKE 'mail-turn:%')
  `;

  const addSaid = Effect.fn("OutboxStore.addSaid")(function* ({
    caller,
    mailId,
    message,
    seq,
    paths,
    request,
  }: Parameters<OutboxStore["Service"]["addReply"]>[0] & { readonly seq: number | null }) {
    yield* sql`
      INSERT INTO mailbox_outbox_message (
        message_id, mail_id, author, seq, message_json, caller, request_id, request_json
      ) VALUES (
        ${message.id}, ${mailId}, 'agent', ${seq}, ${yield* jsonOf.outgoing(message)},
        ${callerKeyOf(caller)}, ${request?.id ?? null},
        ${request === null ? null : yield* jsonOf.unknown(request.content)}
      )
    `;
    for (const { name, sha256, bytes } of message.files) {
      yield* sql`
        INSERT INTO mailbox_outbox_file (message_id, name, mail_id, sha256, bytes, original_path)
        VALUES (${message.id}, ${name}, ${mailId}, ${sha256}, ${bytes}, ${paths.get(name) ?? null})
      `;
    }
  });

  return OutboxStore.of({
    ...mailDatabase(sql, changes),
    changes: PubSub.subscribe(changes),
    alone: locks.withLock,

    scheduled: Effect.fn("OutboxStore.scheduled")(function* ({ series, day }) {
      const rows = yield* sql`
        SELECT ${mailColumns} FROM mailbox_outbox WHERE mail_id = (
          SELECT mail_id FROM mailbox_outbox_schedule WHERE series = ${series} AND day = ${day}
        )
      `.pipe(Effect.flatMap(decodeMails));
      return rows[0] ?? null;
    }),
    superseded: Effect.fn("OutboxStore.superseded")(function* (now) {
      const rows = yield* sql<{ readonly id: string; readonly at: string }>`
        SELECT older.mail_id AS id, MIN(newer.deliver_at) AS "at"
        FROM mailbox_outbox_schedule older
        JOIN mailbox_outbox previous ON previous.mail_id = older.mail_id
        JOIN mailbox_outbox_schedule newer
          ON newer.series = older.series AND newer.deliver_at > older.deliver_at
        JOIN mailbox_outbox replacement ON replacement.mail_id = newer.mail_id
        WHERE previous.caller = 't3' AND previous.closing_json IS NULL AND previous.lost_at IS NULL
          AND replacement.delivered_at IS NOT NULL AND replacement.lost_at IS NULL
          AND json_extract(replacement.closing_json, '$.outcome') IS NOT 'withdrawn'
          AND NOT EXISTS (
            SELECT 1 FROM mailbox_outbox_message answer
            WHERE answer.mail_id = older.mail_id AND answer.author = 'user'
          )
        GROUP BY older.mail_id ORDER BY "at"
      `;
      return {
        ready: rows.filter(({ at }) => at <= now).map(({ id }) => MailId.make(id)),
        nextAt: rows.find(({ at }) => at > now)?.at ?? null,
      };
    }),
    addMail: Effect.fn("OutboxStore.addMail")(function* ({
      schedule,
      caller,
      mailbox,
      envelope,
      key,
      paths,
      request,
    }) {
      const { id: mailId, sentAt, from } = envelope;
      const client = caller.origin === "external" ? caller : null;
      const threadId = caller.origin === "external" ? null : caller.threadId;
      yield* sql`
        INSERT INTO mailbox_outbox (
          mail_id, mailbox, mailbox_name, origin, caller, thread_id, session_id, client, mail_key,
          envelope_json, sent_at, moved_at
        ) VALUES (
          ${mailId}, ${mailbox.environmentId}, ${mailbox.name}, ${from.origin},
          ${callerKeyOf(caller)}, ${threadId}, ${client?.sessionId ?? null},
          ${client?.client ?? null},
          ${yield* encodeKey(key)}, ${yield* jsonOf.envelope(envelope)}, ${sentAt}, ${sentAt}
        )
      `;
      if (schedule && envelope.draft.deliverAt) {
        yield* sql`
          INSERT INTO mailbox_outbox_schedule (series, day, mail_id, deliver_at)
          VALUES (${schedule.series}, ${schedule.day}, ${mailId}, ${envelope.draft.deliverAt})
        `;
      }
      const { seq, ...message } = firstMessageOf(envelope);
      yield* addSaid({ caller, mailId, message, seq, paths, request });
    }),
    addReply: Effect.fn("OutboxStore.addReply")(function* (reply) {
      yield* sql`
        UPDATE mailbox_outbox_message SET disposition = 'cancelled', refused_at = ${reply.message.at}
        WHERE mail_id = ${reply.mailId} AND author = 'agent' AND delivered_at IS NULL AND refused_at IS NULL
          AND seq IS NULL AND json_extract(message_json, '$.deliverAt') IS NOT NULL
      `;
      yield* addSaid({ ...reply, seq: null });
      yield* sql`
        UPDATE mailbox_outbox SET agent_done_json = NULL, moved_at = ${reply.message.at}
        WHERE mail_id = ${reply.mailId}
      `;
    }),
    requestOf: Effect.fn("OutboxStore.requestOf")(function* (caller, requestId) {
      const rows = yield* sql`
        SELECT mail_id AS "mailId", message_id AS "messageId", request_json AS "content" FROM mailbox_outbox_message
        WHERE caller = ${callerKeyOf(caller)} AND request_id = ${requestId}
      `.pipe(Effect.flatMap(decodeRequests));
      return rows[0] ?? null;
    }),
    mail: Effect.fn("OutboxStore.mail")(function* (mailId) {
      const rows = yield* sql`
        SELECT ${mailColumns} FROM mailbox_outbox WHERE mail_id = ${mailId}
      `.pipe(Effect.flatMap(decodeMails));
      return rows[0] ?? null;
    }),
    mailOf: Effect.fn("OutboxStore.mailOf")(function* (caller, mailId) {
      const rows = yield* sql`
        SELECT ${mailColumns} FROM mailbox_outbox
        WHERE mail_id = ${mailId} AND caller = ${callerKeyOf(caller)}
      `.pipe(Effect.flatMap(decodeMails));
      return rows[0] ?? null;
    }),
    mailsOf: Effect.fn("OutboxStore.mailsOf")(function* (caller) {
      return yield* sql`
        SELECT ${mailColumns} FROM mailbox_outbox
        WHERE caller = ${callerKeyOf(caller)} ORDER BY sent_at DESC
      `.pipe(Effect.flatMap(decodeMails));
    }),
    openFromT3: sql`
      SELECT mail.thread_id AS "threadId", said.request_id AS "key"
      FROM mailbox_outbox mail
      JOIN mailbox_outbox_message said ON said.mail_id = mail.mail_id
      WHERE mail.origin = 't3' AND mail.closing_json IS NULL AND mail.lost_at IS NULL
        AND said.request_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM mailbox_outbox_message answer
          WHERE answer.mail_id = mail.mail_id AND answer.author = 'user'
        )
      ORDER BY mail.sent_at
    `.pipe(Effect.flatMap(decodeFromT3), Effect.withSpan("OutboxStore.openFromT3")),
    said: Effect.fn("OutboxStore.said")(function* (mailId) {
      return yield* sql`
        SELECT ${agentColumns}, said.arrival_json AS "arrival", said.refusals AS "refusals",
          COALESCE(
            said.position < (${lastReplyPosition(mailId)})
            OR (said.seq IS NOT NULL AND said.seq <= mail.handled_seq)
            OR (
              said.seq IS NOT NULL
              AND json_extract(mail.agent_done_json, '$.state') IN ('pending', 'done')
              AND said.seq <= json_extract(mail.agent_done_json, '$.after')
            ),
            0
          ) AS "answered",
          NULLIF(held.wait_json, 'null') AS "wait"
        FROM mailbox_outbox_message said
        JOIN mailbox_outbox mail ON mail.mail_id = said.mail_id
        LEFT JOIN mailbox_outbox_wait held ON held.message_id = said.message_id
        WHERE said.mail_id = ${mailId}
        ORDER BY said.seq IS NULL, said.seq, said.position
      `.pipe(Effect.flatMap(decodeSaid));
    }),
    originalPaths: Effect.fn("OutboxStore.originalPaths")(function* (mailId) {
      const rows = yield* sql<{
        readonly messageId: string;
        readonly name: string;
        readonly path: string;
      }>`
        SELECT message_id AS "messageId", name AS "name", original_path AS "path"
        FROM mailbox_outbox_file WHERE mail_id = ${mailId} AND original_path IS NOT NULL
      `;
      return new Map(rows.map(({ messageId, name, path }) => [`${messageId}/${name}`, path]));
    }),
    close: Effect.fn("OutboxStore.close")(function* (mailId, closing) {
      if (closing.outcome === "withdrawn") {
        yield* sql`
          DELETE FROM mailbox_outbox_schedule WHERE mail_id = ${mailId} AND deliver_at > ${closing.closedAt}
        `;
      }
      yield* sql`
        UPDATE mailbox_outbox SET closing_json = ${yield* jsonOf.closing(closing)}, agent_done_json = NULL
        WHERE mail_id = ${mailId}
      `;
    }),
    markRead: Effect.fn("OutboxStore.markRead")(function* (mailId, seq) {
      yield* sql`
        UPDATE mailbox_outbox SET read_seq = MAX(read_seq, ${seq}) WHERE mail_id = ${mailId}
      `;
    }),
    queueAgentDone: Effect.fn("OutboxStore.queueAgentDone")(function* (mailId, after, now) {
      yield* sql`
        UPDATE mailbox_outbox
        SET agent_done_json = ${yield* jsonOf.agentDone({ state: "pending", after, requestedAt: now })},
          moved_at = ${now}
        WHERE mail_id = ${mailId}
      `;
    }),
    finishAgentDone: Effect.fn("OutboxStore.finishAgentDone")(function* (mailId, after, closedAt) {
      yield* sql`
        UPDATE mailbox_outbox
        SET handled_seq = MAX(handled_seq, ${after}),
          agent_done_json = ${yield* jsonOf.agentDone({ state: "done", after, closedAt })},
          moved_at = ${closedAt}
        WHERE mail_id = ${mailId}
      `;
      yield* sql`
        UPDATE mailbox_outbox_turn SET news = news + 1 WHERE mail_id = ${mailId}
      `;
    }),
    clearAgentDone: Effect.fn("OutboxStore.clearAgentDone")(function* (mailId) {
      yield* sql`UPDATE mailbox_outbox SET agent_done_json = NULL WHERE mail_id = ${mailId}`;
      yield* sql`
        UPDATE mailbox_outbox_turn SET news = news + 1 WHERE mail_id = ${mailId}
      `;
    }),
    pendingDone: Effect.fn("OutboxStore.pendingDone")(function* (mailbox) {
      return yield* sql`
        SELECT ${mailColumns} FROM mailbox_outbox
        WHERE mailbox = ${mailbox} AND lost_at IS NULL AND closing_json IS NULL
          AND delivered_at IS NOT NULL
          AND json_extract(agent_done_json, '$.state') = 'pending'
        ORDER BY moved_at
      `.pipe(Effect.flatMap(decodeMails));
    }),

    mailboxes: sql`SELECT DISTINCT mailbox AS "mailbox" FROM mailbox_outbox`.pipe(
      Effect.flatMap(decodeMailboxes),
      Effect.map((rows) => rows.map(({ mailbox }) => mailbox)),
    ),
    toSay: Effect.fn("OutboxStore.toSay")(function* (mailbox) {
      return yield* sql`
        SELECT ${agentColumns}
        FROM mailbox_outbox_message said
        JOIN mailbox_outbox mail ON mail.mail_id = said.mail_id
        WHERE ${unsaid} AND mail.mailbox = ${mailbox} AND mail.lost_at IS NULL
          AND (mail.delivered_at IS NOT NULL OR mail.closing_json IS NULL)
        ORDER BY said.position
      `.pipe(Effect.flatMap(decodeAgentRows));
    }),
    startSending: Effect.fn("OutboxStore.startSending")(function* (mailId, messageId, now) {
      const rows = yield* sql`
        UPDATE mailbox_outbox SET attempted_at = COALESCE(attempted_at, ${now})
        WHERE mail_id = ${mailId} AND lost_at IS NULL
          AND (delivered_at IS NOT NULL OR closing_json IS NULL)
          AND EXISTS (SELECT 1 FROM mailbox_outbox_message said
            WHERE said.message_id = ${messageId} AND ${unsaid})
        RETURNING ${mailColumns}
      `.pipe(Effect.flatMap(decodeMails));
      return rows[0] ?? null;
    }),
    delivered: Effect.fn("OutboxStore.delivered")(function* (
      messageId,
      { seq, disposition, postedAt },
      now,
    ) {
      yield* sql`
        UPDATE mailbox_outbox_message SET seq = ${seq}, delivered_at = ${now}, refused_at = NULL,
          disposition = ${disposition ?? null},
          message_json = CASE WHEN ${postedAt ?? null} IS NOT NULL
            THEN json_set(message_json, '$.at', ${postedAt ?? null}) ELSE message_json END
        WHERE message_id = ${messageId}
      `;
      yield* sql`
        UPDATE mailbox_outbox SET delivered_at = COALESCE(delivered_at, ${now}),
          closing_json = CASE WHEN ${disposition ?? null} = 'open'
            AND json_extract(closing_json, '$.outcome') = 'done' THEN NULL ELSE closing_json END
        WHERE mail_id = (SELECT mail_id FROM mailbox_outbox_message WHERE message_id = ${messageId})
      `;
    }),
    cancelWaiting: Effect.fn("OutboxStore.cancelWaiting")(
      function* (mailId, now, cancelledReplyId) {
        yield* sql`
        UPDATE mailbox_outbox_message SET disposition = 'cancelled',
          refused_at = CASE WHEN delivered_at IS NULL THEN ${now} ELSE refused_at END
        WHERE mail_id = ${mailId} AND author = 'agent' AND seq IS NULL
          AND (message_id = ${cancelledReplyId ?? null} OR
            (delivered_at IS NULL AND refused_at IS NULL AND json_extract(message_json, '$.deliverAt') IS NOT NULL))
      `;
      },
    ),
    refused: Effect.fn("OutboxStore.refused")(function* (messageId, now) {
      yield* sql`
        UPDATE mailbox_outbox_message SET refused_at = ${now} WHERE message_id = ${messageId}
      `;
    }),
    lost: Effect.fn("OutboxStore.lost")(function* (mailbox, mailIds, now) {
      const ids = yield* jsonOf.unknown(mailIds);
      yield* sql`
        UPDATE mailbox_outbox SET lost_at = ${now}
        WHERE mailbox = ${mailbox} AND mail_id IN (SELECT value FROM json_each(${ids}))
      `;
      yield* sql`
        DELETE FROM mailbox_outbox_schedule
        WHERE deliver_at > ${now} AND mail_id IN (
          SELECT mail_id FROM mailbox_outbox
          WHERE mailbox = ${mailbox} AND mail_id IN (SELECT value FROM json_each(${ids}))
        )
      `;
    }),

    filesToSend: Effect.fn("OutboxStore.filesToSend")(function* (mailbox) {
      return yield* sql`
        SELECT file.mail_id AS "mailId", file.message_id AS "messageId", mail.mail_key AS "key",
          file.sha256 AS "sha256", file.bytes AS "bytes"
        FROM mailbox_outbox_file file
        JOIN mailbox_outbox_message said ON said.message_id = file.message_id
        JOIN mailbox_outbox mail ON mail.mail_id = file.mail_id
        WHERE file.sent_at IS NULL AND said.delivered_at IS NOT NULL
          AND said.disposition IS NOT 'cancelled'
          AND mail.mailbox = ${mailbox} AND mail.lost_at IS NULL
        ORDER BY file.bytes, said.position
      `.pipe(Effect.flatMap(decodeFiles));
    }),
    messagesWithWaitingFiles: sql<{ readonly messageId: string }>`
      SELECT DISTINCT file.message_id AS "messageId"
      FROM mailbox_outbox_file file
      JOIN mailbox_outbox_message said ON said.message_id = file.message_id
      JOIN mailbox_outbox mail ON mail.mail_id = file.mail_id
      WHERE file.sent_at IS NULL AND mail.lost_at IS NULL
        AND ((said.refused_at IS NULL AND said.disposition IS NOT 'cancelled')
          OR (said.disposition = 'cancelled' AND said.delivered_at IS NULL))
        AND (mail.delivered_at IS NOT NULL OR mail.closing_json IS NULL)
    `.pipe(
      Effect.map((rows) => new Set(rows.map(({ messageId }) => MailMessageId.make(messageId)))),
    ),
    fileDone: Effect.fn("OutboxStore.fileDone")(function* (mailId, sha256, now) {
      yield* sql`
        UPDATE mailbox_outbox_file SET sent_at = ${now}
        WHERE mail_id = ${mailId} AND sha256 = ${sha256} AND sent_at IS NULL
          AND message_id IN (
            SELECT message_id FROM mailbox_outbox_message
            WHERE mail_id = ${mailId} AND delivered_at IS NOT NULL
          )
      `;
      const rows = yield* sql<{ readonly messageId: string }>`
        SELECT message_id AS "messageId" FROM mailbox_outbox_file
        WHERE mail_id = ${mailId} GROUP BY message_id HAVING COUNT(*) = COUNT(sent_at)
      `;
      return rows.map(({ messageId }) => MailMessageId.make(messageId));
    }),

    asks: Effect.fn("OutboxStore.asks")(function* (mailbox, sending) {
      return yield* sql`
        SELECT mail.mail_id AS "mailId", mail.mail_key AS "key",
          COALESCE((
            SELECT MAX(said.seq) FROM mailbox_outbox_message said
            WHERE said.mail_id = mail.mail_id AND said.author = 'user'
          ), 0) AS "after",
          json_extract(mail.closing_json, '$.closedAt') AS "closedAt",
          (SELECT said.message_id FROM mailbox_outbox_message said
            WHERE said.mail_id = mail.mail_id AND (said.disposition = 'waiting'
              OR (said.disposition = 'cancelled' AND said.delivered_at IS NULL))
            ORDER BY said.position LIMIT 1) AS "waitingReplyId"
        FROM mailbox_outbox mail
        WHERE mail.mailbox = ${mailbox} AND mail.delivered_at IS NOT NULL AND mail.lost_at IS NULL
        ORDER BY mail.moved_at DESC, mail.mail_id
      `.pipe(
        Effect.flatMap(decodeAsks),
        Effect.map((rows) =>
          rows.map(({ waitingReplyId, ...ask }) =>
            waitingReplyId === null || sending.has(waitingReplyId)
              ? ask
              : { ...ask, waitingReplyId },
          ),
        ),
      );
    }),
    takeNews: Effect.fn("OutboxStore.takeNews")(function* (mailbox, news, now) {
      const cancelled: Array<MailMessageId> = [];
      for (const { mailId, messages, closing, summarized, settledReply } of news) {
        const asked = yield* sql`
          UPDATE mailbox_outbox
          SET moved_at = ${now},
            closing_json = ${closing === null ? null : yield* jsonOf.closing(closing)},
            agent_done_json = CASE WHEN ${messages.length > 0 || closing !== null ? 1 : 0} = 1
              THEN NULL ELSE agent_done_json END,
            summarized = CASE WHEN ${summarized === true ? 1 : 0} = 1 THEN 1 ELSE summarized END
          WHERE mail_id = ${mailId} AND mailbox = ${mailbox} AND delivered_at IS NOT NULL
          RETURNING mail_id
        `;
        if (asked.length === 0) continue;
        if (settledReply !== undefined) {
          const { id, seq, postedAt } = settledReply;
          const changed = yield* sql`
            UPDATE mailbox_outbox_message SET seq = ${seq},
              delivered_at = COALESCE(delivered_at, ${now}),
              refused_at = NULL,
              disposition = ${seq === null ? "cancelled" : null},
              message_json = CASE WHEN ${postedAt ?? null} IS NOT NULL
                THEN json_set(message_json, '$.at', ${postedAt ?? null}) ELSE message_json END
            WHERE mail_id = ${mailId} AND message_id = ${id}
              AND (disposition = 'waiting' OR (disposition = 'cancelled' AND delivered_at IS NULL))
            RETURNING message_id
          `;
          if (seq === null && changed.length > 0) cancelled.push(id);
        }
        if (closing?.outcome === "returned") {
          yield* sql`
            INSERT INTO mailbox_outbox_return (mail_id)
            SELECT mail_id FROM mailbox_outbox
            WHERE mail_id = ${mailId} AND thread_id IS NOT NULL
            ON CONFLICT (mail_id) DO NOTHING
          `;
        }
        for (const message of messages) {
          yield* sql`
            INSERT INTO mailbox_outbox_message (message_id, mail_id, author, seq, message_json)
            VALUES (
              ${message.id}, ${mailId}, 'user', ${message.seq}, ${yield* jsonOf.received(message)}
            )
            ON CONFLICT (message_id) DO NOTHING
          `;
        }
        yield* sql`
          INSERT INTO mailbox_outbox_wait (message_id, wait_json)
          SELECT later.message_id, held.wait_json
          FROM mailbox_outbox_message earlier
          JOIN mailbox_outbox_wait held ON held.message_id = earlier.message_id
          JOIN mailbox_outbox_message later ON later.mail_id = earlier.mail_id
          WHERE earlier.mail_id = ${mailId} AND later.author = 'user' AND later.arrival_json IS NULL
            AND earlier.seq < later.seq
            AND (json_extract(held.wait_json, '$.reason') IS NOT 'signed_only'
              OR json_type(later.message_json, '$.signature') IS NULL)
          ON CONFLICT (message_id) DO NOTHING
        `;
      }
      return cancelled;
    }),
    mailsForThreads: sql<{ readonly mailId: string }>`
      SELECT mail_id AS "mailId" FROM (
        SELECT mail_id, 0 AS position FROM mailbox_outbox_return WHERE told_at IS NULL
        UNION ALL
        SELECT mail_id, position FROM mailbox_outbox_message
        WHERE author = 'user' AND arrival_reported_at IS NULL AND arrival_json IS NULL
      )
      GROUP BY mail_id ORDER BY MIN(position)
    `.pipe(Effect.map((rows) => rows.map(({ mailId }) => MailId.make(mailId)))),
    recordArrival: Effect.fn("OutboxStore.recordArrival")(function* (messageId, arrival) {
      yield* sql`
        UPDATE mailbox_outbox_message SET arrival_json = ${yield* jsonOf.arrival(arrival)}
        WHERE message_id = ${messageId} AND arrival_json IS NULL
      `;
      yield* sql`DELETE FROM mailbox_outbox_wait WHERE message_id = ${messageId}`;
    }),
    recordWait: Effect.fn("OutboxStore.recordWait")(function* (mailId, wait, messageId) {
      yield* sql`
        INSERT INTO mailbox_outbox_wait (message_id, wait_json)
        SELECT message_id, ${yield* jsonOf.wait(wait)} FROM mailbox_outbox_message
        WHERE mail_id = ${mailId} AND author = 'user' AND arrival_json IS NULL
          AND (${messageId ?? null} IS NULL OR message_id = ${messageId ?? null})
        ON CONFLICT (message_id) DO UPDATE
        SET wait_json = excluded.wait_json, reported_at = NULL
      `;
    }),
    claimClick: Effect.fn("OutboxStore.claimClick")(function* (mailId, messageId, now) {
      yield* sql`
        INSERT INTO mailbox_outbox_click (mail_id, message_id, claimed_at)
        VALUES (${mailId}, ${messageId}, ${now})
        ON CONFLICT (mail_id) DO NOTHING
      `;
      const held = yield* sql`
        SELECT 1 FROM mailbox_outbox_click WHERE mail_id = ${mailId} AND message_id = ${messageId}
      `;
      return held.length > 0;
    }),
    countRefusal: Effect.fn("OutboxStore.countRefusal")(function* (messageId) {
      yield* sql`
        UPDATE mailbox_outbox_message SET refusals = refusals + 1 WHERE message_id = ${messageId}
      `;
    }),
    returnToTell: Effect.fn("OutboxStore.returnToTell")(function* (mailId) {
      const rows = yield* sql<ReturnToTell>`
        SELECT refusals AS "refusals" FROM mailbox_outbox_return
        WHERE mail_id = ${mailId} AND told_at IS NULL
      `;
      return rows[0] ?? null;
    }),
    returnTold: Effect.fn("OutboxStore.returnTold")(function* (mailId, now) {
      yield* sql`UPDATE mailbox_outbox_return SET told_at = ${now} WHERE mail_id = ${mailId}`;
    }),
    countReturnRefusal: Effect.fn("OutboxStore.countReturnRefusal")(function* (mailId) {
      yield* sql`
        UPDATE mailbox_outbox_return SET refusals = refusals + 1 WHERE mail_id = ${mailId}
      `;
    }),
    awaitTurn: Effect.fn("OutboxStore.awaitTurn")(function* (mailId, messageId) {
      yield* sql`
        INSERT INTO mailbox_outbox_turn (message_id, mail_id) VALUES (${messageId}, ${mailId})
        ON CONFLICT (message_id) DO NOTHING
      `;
    }),
    awaitsTurnIn: Effect.fn("OutboxStore.awaitsTurnIn")(function* (threadId) {
      const rows = yield* sql`
        SELECT 1 FROM mailbox_outbox_turn turn
        JOIN mailbox_outbox mail ON mail.mail_id = turn.mail_id
        WHERE mail.thread_id = ${threadId} LIMIT 1
      `;
      return rows.length > 0;
    }),
    turnsMayHaveEnded: Effect.fn("OutboxStore.turnsMayHaveEnded")(function* (threadId) {
      yield* sql`
        UPDATE mailbox_outbox_turn SET news = news + 1
        WHERE ${threadId} IS NULL OR mail_id IN (
          SELECT mail_id FROM mailbox_outbox WHERE thread_id = ${threadId}
        )
      `;
    }),
    threadsWithTurnNews: Effect.fn("OutboxStore.threadsWithTurnNews")(function* (now) {
      const rows = yield* sql<{ readonly threadId: string; readonly nextAt: string | null }>`
        SELECT mail.thread_id AS "threadId",
          CASE WHEN MAX(turn.news > turn.looked) THEN NULL ELSE MIN(turn.look_at) END AS "nextAt"
        FROM mailbox_outbox_turn turn
        JOIN mailbox_outbox mail ON mail.mail_id = turn.mail_id
        WHERE turn.news > turn.looked OR turn.look_at IS NOT NULL
        GROUP BY mail.thread_id
      `;
      const isReady = ({ nextAt }: (typeof rows)[number]) => nextAt === null || nextAt <= now;
      return {
        ready: rows.filter(isReady).map(({ threadId }) => ThreadId.make(threadId)),
        nextAt:
          rows
            .flatMap((row) => (isReady(row) ? [] : (row.nextAt ?? [])))
            .toSorted()
            .at(0) ?? null,
      };
    }),
    awaitedTurns: Effect.fn("OutboxStore.awaitedTurns")(function* (threadId) {
      return yield* sql`
        SELECT turn.mail_id AS "mailId", turn.message_id AS "messageId", turn.news AS "news",
          turn.look_at AS "lookAt", turn.reminder AS "reminder", turn.restore_at AS "restoreAt"
        FROM mailbox_outbox_turn turn
        JOIN mailbox_outbox mail ON mail.mail_id = turn.mail_id
        JOIN mailbox_outbox_message said ON said.message_id = turn.message_id
        WHERE mail.thread_id = ${threadId}
        ORDER BY said.position
      `.pipe(Effect.flatMap(decodeTurns));
    }),
    turnGoesOn: Effect.fn("OutboxStore.turnGoesOn")(function* ({ messageId, news }, lookAt) {
      yield* sql`
        UPDATE mailbox_outbox_turn SET looked = ${news}, look_at = ${lookAt}
        WHERE message_id = ${messageId}
      `;
    }),
    claimReminder: Effect.fn("OutboxStore.claimReminder")(function* (turns, reminder, restoreAt) {
      yield* sql`
        UPDATE mailbox_outbox_turn SET reminder = ${reminder},
          restore_at = CASE WHEN message_id = ${turns[0]!.messageId} THEN ${restoreAt} END
        WHERE ${sql.in(
          "message_id",
          turns.map(({ messageId }) => messageId),
        )}
      `;
    }),
    turnsSettled: Effect.fn("OutboxStore.turnsSettled")(function* (turns) {
      yield* sql`
        DELETE FROM mailbox_outbox_turn
        WHERE ${sql.in(
          "message_id",
          turns.map(({ messageId }) => messageId),
        )}
      `;
    }),
    agentRepliedSince: Effect.fn("OutboxStore.agentRepliedSince")(function* (mailId, messageId) {
      const rows = yield* sql`
        SELECT 1 FROM mailbox_outbox_message said
        JOIN mailbox_outbox mail ON mail.mail_id = said.mail_id
        WHERE said.message_id = ${messageId}
          AND (
            said.position < (${lastReplyPosition(mailId)})
            OR (said.seq IS NOT NULL AND said.seq <= mail.handled_seq)
            OR (
              said.seq IS NOT NULL
              AND json_extract(mail.agent_done_json, '$.state') = 'done'
              AND said.seq <= json_extract(mail.agent_done_json, '$.after')
            )
          )
      `;
      return rows.length > 0;
    }),
    pendingDoneCovers: Effect.fn("OutboxStore.pendingDoneCovers")(function* (mailId, messageId) {
      const rows = yield* sql`
        SELECT 1 FROM mailbox_outbox_message said
        JOIN mailbox_outbox mail ON mail.mail_id = said.mail_id
        WHERE said.message_id = ${messageId}
          AND said.mail_id = ${mailId}
          AND said.seq IS NOT NULL
          AND json_extract(mail.agent_done_json, '$.state') = 'pending'
          AND said.seq <= json_extract(mail.agent_done_json, '$.after')
      `;
      return rows.length > 0;
    }),
    arrivals: Effect.fn("OutboxStore.arrivals")(function* (mailbox) {
      return yield* sql`
        SELECT said.mail_id AS "mailId", mail.mail_key AS "key", said.message_id AS "messageId",
          said.arrival_json AS "arrival"
        FROM mailbox_outbox_message said
        JOIN mailbox_outbox mail ON mail.mail_id = said.mail_id
        WHERE said.author = 'user' AND said.arrival_reported_at IS NULL
          AND said.arrival_json IS NOT NULL AND mail.mailbox = ${mailbox} AND mail.lost_at IS NULL
        ORDER BY said.position
      `.pipe(Effect.flatMap(decodeArrivals));
    }),
    arrivalsReported: Effect.fn("OutboxStore.arrivalsReported")(function* (messageIds, now) {
      yield* sql`
        UPDATE mailbox_outbox_message SET arrival_reported_at = ${now}
        WHERE message_id IN (SELECT value FROM json_each(${yield* jsonOf.unknown(messageIds)}))
      `;
    }),
    waits: Effect.fn("OutboxStore.waits")(function* (mailbox) {
      return yield* sql`
        SELECT said.mail_id AS "mailId", mail.mail_key AS "key", said.message_id AS "messageId",
          held.wait_json AS "wait"
        FROM mailbox_outbox_wait held
        JOIN mailbox_outbox_message said ON said.message_id = held.message_id
        JOIN mailbox_outbox mail ON mail.mail_id = said.mail_id
        WHERE held.reported_at IS NULL AND said.arrival_json IS NULL
          AND mail.mailbox = ${mailbox} AND mail.lost_at IS NULL
        ORDER BY said.position
      `.pipe(Effect.flatMap(decodeWaits));
    }),
    waitsReported: Effect.fn("OutboxStore.waitsReported")(function* (reported, now) {
      for (const { messageId, wait } of reported) {
        yield* sql`
          UPDATE mailbox_outbox_wait SET reported_at = ${now}
          WHERE message_id = ${messageId} AND wait_json = ${yield* jsonOf.wait(wait)}
        `;
      }
    }),

    stuck: Effect.gen(function* () {
      const rows = yield* sql<{
        readonly mailbox: string;
        readonly mailboxName: string;
        readonly count: number;
        readonly since: string;
        readonly lost: number;
      }>`
        SELECT mail.mailbox AS "mailbox", MAX(mail.mailbox_name) AS "mailboxName",
          COUNT(DISTINCT mail.mail_id) AS "count",
          MIN(COALESCE(
            mail.lost_at,
            json_extract(said.message_json, '$.at'),
            json_extract(mail.agent_done_json, '$.requestedAt')
          )) AS "since",
          mail.lost_at IS NOT NULL AS "lost"
        FROM mailbox_outbox mail
        LEFT JOIN mailbox_outbox_message said ON said.mail_id = mail.mail_id AND ${unsaid}
        WHERE mail.lost_at IS NOT NULL
          OR (said.message_id IS NOT NULL
            AND (mail.delivered_at IS NOT NULL OR mail.closing_json IS NULL))
          OR (mail.delivered_at IS NOT NULL AND mail.closing_json IS NULL
            AND json_extract(mail.agent_done_json, '$.state') = 'pending')
        GROUP BY mail.mailbox, mail.lost_at IS NOT NULL
      `;
      return rows.flatMap(({ mailbox, mailboxName, count, since, lost }): Array<MailStuck> => {
        const environmentId = EnvironmentId.make(mailbox);
        const reason = lost ? "mail_not_found" : problems.get(environmentId);
        return reason === undefined
          ? []
          : [{ mailbox: environmentId, mailboxName, count, since, reason }];
      });
    }).pipe(Effect.withSpan("OutboxStore.stuck")),
    stuckReason: (mailbox) => problems.get(mailbox) ?? null,
    reached: Effect.fn("OutboxStore.reached")(function* (mailbox, problem) {
      if ((problems.get(mailbox) ?? null) === problem) return;
      if (problem === null) problems.delete(mailbox);
      else problems.set(mailbox, problem);
      yield* PubSub.publish(changes, undefined);
    }),
  });
});

export const layer = Layer.effect(OutboxStore, make);
