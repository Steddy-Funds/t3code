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
  MailEscalation,
  MailFileHash,
  MailId,
  MailKey,
  MailMessageId,
  MailScope,
  type MailStuck,
  MailThreadRef,
  MailUserMessage,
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
import type { MailCaller } from "./MailOutbox.ts";
import { firstMessageOf } from "./mailRecord.ts";

const OutgoingMessage = Schema.Struct(Struct.omit(MailAgentMessage.fields, ["seq"]));
export type OutgoingMessage = typeof OutgoingMessage.Type;

const MailRow = Schema.Struct({
  id: MailId,
  mailbox: EnvironmentId,
  mailboxName: Schema.String,
  scope: MailScope,
  rootThread: Schema.NullOr(Schema.fromJsonString(MailThreadRef)),
  escalation: Schema.NullOr(Schema.fromJsonString(MailEscalation)),
  escalationDeliveredAt: Schema.NullOr(IsoDateTime),
  threadId: Schema.NullOr(ThreadId),
  sessionId: Schema.NullOr(AuthSessionId),
  client: Schema.NullOr(Schema.String),
  envelope: Schema.fromJsonString(MailEnvelope),
  key: MailKey,
  attemptedAt: Schema.NullOr(IsoDateTime),
  deliveredAt: Schema.NullOr(IsoDateTime),
  lostAt: Schema.NullOr(IsoDateTime),
  closing: Schema.NullOr(Schema.fromJsonString(MailClosing)),
});
export type OutgoingMail = typeof MailRow.Type;

const messageRow = { id: MailMessageId, mailId: MailId };
const AgentRow = Schema.Struct({
  ...messageRow,
  by: Schema.Literal("agent"),
  seq: Schema.NullOr(Schema.Int),
  message: Schema.fromJsonString(OutgoingMessage),
  deliveredAt: Schema.NullOr(IsoDateTime),
  refusedAt: Schema.NullOr(IsoDateTime),
});
const UserRow = Schema.Struct({
  ...messageRow,
  by: Schema.Literal("user"),
  message: Schema.fromJsonString(MailUserMessage),
  arrival: Schema.NullOr(Schema.fromJsonString(MailArrival)),
  refusals: NonNegativeInt,
});
export type OutgoingSaid = typeof AgentRow.Type;
export type ReceivedSaid = typeof UserRow.Type;
export type OutboxSaid = OutgoingSaid | ReceivedSaid;

const RequestRow = Schema.Struct({
  mailId: MailId,
  content: Schema.fromJsonString(Schema.Unknown),
});
const AskRow = Schema.Struct({
  mailId: MailId,
  key: MailKey,
  after: NonNegativeInt,
  closedAt: Schema.NullOr(IsoDateTime),
});
const ArrivalRow = Schema.Struct({
  mailId: MailId,
  key: MailKey,
  messageId: MailMessageId,
  arrival: Schema.fromJsonString(MailArrival),
});
const FileRow = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  key: MailKey,
  sha256: MailFileHash,
  bytes: NonNegativeInt,
});
export type WaitingFile = typeof FileRow.Type;

const decodeMails = Schema.decodeUnknownEffect(Schema.Array(MailRow));
const decodeSaid = Schema.decodeUnknownEffect(Schema.Array(Schema.Union([AgentRow, UserRow])));
const decodeAgentRows = Schema.decodeUnknownEffect(Schema.Array(AgentRow));
const decodeRequests = Schema.decodeUnknownEffect(Schema.Array(RequestRow));
const decodeAsks = Schema.decodeUnknownEffect(Schema.Array(AskRow));
const decodeArrivals = Schema.decodeUnknownEffect(Schema.Array(ArrivalRow));
const decodeFiles = Schema.decodeUnknownEffect(Schema.Array(FileRow));
const decodeMailboxes = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ mailbox: EnvironmentId })),
);

const jsonOf = {
  envelope: Schema.encodeEffect(Schema.fromJsonString(MailEnvelope)),
  rootThread: Schema.encodeEffect(Schema.fromJsonString(MailThreadRef)),
  escalation: Schema.encodeEffect(Schema.fromJsonString(MailEscalation)),
  outgoing: Schema.encodeEffect(Schema.fromJsonString(OutgoingMessage)),
  received: Schema.encodeEffect(Schema.fromJsonString(MailUserMessage)),
  closing: Schema.encodeEffect(Schema.fromJsonString(MailClosing)),
  arrival: Schema.encodeEffect(Schema.fromJsonString(MailArrival)),
  unknown: Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown)),
};
const encodeKey = Schema.encodeEffect(MailKey);

export interface OutboxRequest {
  readonly id: string;
  readonly content: unknown;
}

export type OriginalPaths = ReadonlyMap<string, string>;

const callerKeyOf = (caller: MailCaller) =>
  caller.origin === "internal" ? `thread:${caller.threadId}` : `session:${caller.sessionId}`;

export class OutboxStore extends Context.Service<
  OutboxStore,
  MailDatabase & {
    readonly changes: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
    readonly alone: KeyedLock.KeyedLock<MailId>["withLock"];

    readonly addMail: (input: {
      readonly caller: MailCaller;
      readonly mailbox: { readonly environmentId: EnvironmentId; readonly name: string };
      readonly envelope: MailEnvelope;
      readonly key: MailKey;
      readonly paths: OriginalPaths;
      readonly request: OutboxRequest | null;
    }) => Rows<void>;
    readonly addReply: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
      readonly message: OutgoingMessage;
      readonly paths: OriginalPaths;
      readonly request: OutboxRequest | null;
    }) => Rows<void>;
    readonly requestOf: (
      caller: MailCaller,
      requestId: string,
    ) => Rows<typeof RequestRow.Type | null>;
    readonly mail: (mailId: MailId) => Rows<OutgoingMail | null>;
    readonly mailOf: (caller: MailCaller, mailId: MailId) => Rows<OutgoingMail | null>;
    readonly mailsOf: (caller: MailCaller) => Rows<ReadonlyArray<OutgoingMail>>;
    readonly said: (mailId: MailId) => Rows<ReadonlyArray<OutboxSaid>>;
    readonly originalPaths: (mailId: MailId) => Rows<ReadonlyMap<string, string>>;
    readonly close: (mailId: MailId, closing: MailClosing) => Rows<void>;
    readonly updateScope: (input: {
      readonly mailId: MailId;
      readonly scope: MailScope;
      readonly escalation: MailEscalation | null;
      readonly escalationDeliveredAt?: IsoDateTime | null;
      readonly envelope?: MailEnvelope;
    }) => Rows<void>;
    readonly escalationsToSend: (mailbox: EnvironmentId) => Rows<ReadonlyArray<OutgoingMail>>;
    readonly escalationDelivered: (
      mailId: MailId,
      escalation: MailEscalation | null,
      now: IsoDateTime,
    ) => Rows<void>;

    readonly mailboxes: Rows<ReadonlyArray<EnvironmentId>>;
    readonly toSay: (mailbox: EnvironmentId) => Rows<ReadonlyArray<OutgoingSaid>>;
    readonly startSending: (mailId: MailId, now: IsoDateTime) => Rows<OutgoingMail | null>;
    readonly delivered: (messageId: MailMessageId, seq: number, now: IsoDateTime) => Rows<void>;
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

    readonly asks: (mailbox: EnvironmentId) => Rows<MailAnswersRequest["asks"]>;
    readonly takeNews: (
      mailbox: EnvironmentId,
      news: MailAnswersResponse["mails"],
      now: IsoDateTime,
    ) => Rows<void>;
    readonly mailsForThreads: Rows<ReadonlyArray<MailId>>;
    readonly recordArrival: (messageId: MailMessageId, arrival: MailArrival) => Rows<void>;
    readonly countRefusal: (messageId: MailMessageId) => Rows<void>;
    readonly arrivals: (mailbox: EnvironmentId) => Rows<MailAnswersRequest["arrivals"]>;
    readonly arrivalsReported: (
      messageIds: ReadonlyArray<MailMessageId>,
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
      scope TEXT NOT NULL DEFAULT 'global',
      root_thread_id TEXT,
      root_thread_json TEXT,
      escalation_json TEXT,
      escalation_delivered_at TEXT
    )
  `;
  const outboxColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_outbox)`).map(
      ({ name }) => name,
    ),
  );
  if (!outboxColumns.has("scope")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'`;
  }
  if (!outboxColumns.has("root_thread_id")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN root_thread_id TEXT`;
  }
  if (!outboxColumns.has("root_thread_json")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN root_thread_json TEXT`;
  }
  if (!outboxColumns.has("escalation_json")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN escalation_json TEXT`;
  }
  if (!outboxColumns.has("escalation_delivered_at")) {
    yield* sql`ALTER TABLE mailbox_outbox ADD COLUMN escalation_delivered_at TEXT`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_caller ON mailbox_outbox (caller, sent_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_outbox_moved ON mailbox_outbox (mailbox, moved_at)`;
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
      arrival_json TEXT,
      arrival_reported_at TEXT,
      refusals INTEGER NOT NULL DEFAULT 0
    )
  `;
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

  const mailColumns = sql.literal(`
    mail_id AS "id", mailbox AS "mailbox", mailbox_name AS "mailboxName",
    scope AS "scope", root_thread_json AS "rootThread", escalation_json AS "escalation",
    escalation_delivered_at AS "escalationDeliveredAt",
    thread_id AS "threadId",
    session_id AS "sessionId", client AS "client", envelope_json AS "envelope", mail_key AS "key",
    attempted_at AS "attemptedAt", delivered_at AS "deliveredAt", lost_at AS "lostAt",
    closing_json AS "closing"
  `);
  const agentColumns = sql.literal(`
    said.message_id AS "id", said.mail_id AS "mailId", said.author AS "by", said.seq AS "seq",
    said.message_json AS "message", said.delivered_at AS "deliveredAt",
    said.refused_at AS "refusedAt"
  `);
  const unsaid = sql.literal(`
    said.author = 'agent' AND said.delivered_at IS NULL AND said.refused_at IS NULL
  `);

  const movedAt = Effect.fn("OutboxStore.movedAt")(function* (mailId: MailId, now: IsoDateTime) {
    yield* sql`UPDATE mailbox_outbox SET moved_at = ${now} WHERE mail_id = ${mailId}`;
  });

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

    addMail: Effect.fn("OutboxStore.addMail")(function* ({
      caller,
      mailbox,
      envelope,
      key,
      paths,
      request,
    }) {
      const { id: mailId, sentAt, from, draft, rootThread, escalation } = envelope;
      const isInternal = caller.origin === "internal";
      const scope: MailScope = draft.scope ?? "global";
      yield* sql`
        INSERT INTO mailbox_outbox (
          mail_id, mailbox, mailbox_name, origin, caller, thread_id, session_id, client, mail_key,
          envelope_json, sent_at, moved_at, scope, root_thread_id, root_thread_json, escalation_json
        ) VALUES (
          ${mailId}, ${mailbox.environmentId}, ${mailbox.name}, ${from.origin},
          ${callerKeyOf(caller)}, ${isInternal ? caller.threadId : null},
          ${isInternal ? null : caller.sessionId}, ${isInternal ? null : caller.client},
          ${yield* encodeKey(key)}, ${yield* jsonOf.envelope(envelope)}, ${sentAt}, ${sentAt},
          ${scope}, ${rootThread?.threadId ?? null},
          ${rootThread === undefined ? null : yield* jsonOf.rootThread(rootThread)},
          ${escalation === undefined ? null : yield* jsonOf.escalation(escalation)}
        )
      `;
      const { seq, ...message } = firstMessageOf(envelope);
      yield* addSaid({ caller, mailId, message, seq, paths, request });
    }),
    addReply: Effect.fn("OutboxStore.addReply")(function* (reply) {
      yield* addSaid({ ...reply, seq: null });
      yield* movedAt(reply.mailId, reply.message.at);
    }),
    requestOf: Effect.fn("OutboxStore.requestOf")(function* (caller, requestId) {
      const rows = yield* sql`
        SELECT mail_id AS "mailId", request_json AS "content" FROM mailbox_outbox_message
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
    said: Effect.fn("OutboxStore.said")(function* (mailId) {
      return yield* sql`
        SELECT ${agentColumns}, said.arrival_json AS "arrival", said.refusals AS "refusals"
        FROM mailbox_outbox_message said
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
      yield* sql`
        UPDATE mailbox_outbox SET closing_json = ${yield* jsonOf.closing(closing)}
        WHERE mail_id = ${mailId}
      `;
    }),
    updateScope: Effect.fn("OutboxStore.updateScope")(function* ({
      mailId,
      scope,
      escalation,
      escalationDeliveredAt,
      envelope,
    }) {
      const escalationJson = escalation === null ? null : yield* jsonOf.escalation(escalation);
      if (envelope === undefined && escalationDeliveredAt === undefined) {
        yield* sql`
          UPDATE mailbox_outbox
          SET scope = ${scope}, escalation_json = ${escalationJson}
          WHERE mail_id = ${mailId}
        `;
        return;
      }
      if (envelope === undefined) {
        yield* sql`
          UPDATE mailbox_outbox
          SET scope = ${scope}, escalation_json = ${escalationJson},
            escalation_delivered_at = ${escalationDeliveredAt ?? null}
          WHERE mail_id = ${mailId}
        `;
        return;
      }
      if (escalationDeliveredAt === undefined) {
        yield* sql`
          UPDATE mailbox_outbox
          SET scope = ${scope}, escalation_json = ${escalationJson},
            envelope_json = ${yield* jsonOf.envelope(envelope)}
          WHERE mail_id = ${mailId}
        `;
        return;
      }
      yield* sql`
        UPDATE mailbox_outbox
        SET scope = ${scope}, escalation_json = ${escalationJson},
          escalation_delivered_at = ${escalationDeliveredAt},
          envelope_json = ${yield* jsonOf.envelope(envelope)}
        WHERE mail_id = ${mailId}
      `;
    }),
    escalationsToSend: Effect.fn("OutboxStore.escalationsToSend")(function* (mailbox) {
      return yield* sql`
        SELECT ${mailColumns} FROM mailbox_outbox
        WHERE mailbox = ${mailbox} AND delivered_at IS NOT NULL AND lost_at IS NULL
          AND closing_json IS NULL AND scope = 'global'
          AND escalation_json IS NOT NULL AND escalation_delivered_at IS NULL
        ORDER BY moved_at, sent_at
      `.pipe(Effect.flatMap(decodeMails));
    }),
    escalationDelivered: Effect.fn("OutboxStore.escalationDelivered")(
      function* (mailId, escalation, now) {
        const escalationJson = escalation === null ? null : yield* jsonOf.escalation(escalation);
        yield* sql`
        UPDATE mailbox_outbox
        SET escalation_json = COALESCE(${escalationJson}, escalation_json),
          escalation_delivered_at = ${now},
          moved_at = ${now}
        WHERE mail_id = ${mailId}
      `;
      },
    ),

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
    startSending: Effect.fn("OutboxStore.startSending")(function* (mailId, now) {
      const rows = yield* sql`
        UPDATE mailbox_outbox SET attempted_at = COALESCE(attempted_at, ${now})
        WHERE mail_id = ${mailId} AND lost_at IS NULL
          AND (delivered_at IS NOT NULL OR closing_json IS NULL)
        RETURNING ${mailColumns}
      `.pipe(Effect.flatMap(decodeMails));
      return rows[0] ?? null;
    }),
    delivered: Effect.fn("OutboxStore.delivered")(function* (messageId, seq, now) {
      yield* sql`
        UPDATE mailbox_outbox_message SET seq = ${seq}, delivered_at = ${now}
        WHERE message_id = ${messageId}
      `;
      yield* sql`
        UPDATE mailbox_outbox
        SET delivered_at = ${now},
          escalation_delivered_at = CASE
            WHEN escalation_json IS NOT NULL THEN COALESCE(escalation_delivered_at, ${now})
            ELSE escalation_delivered_at
          END
        WHERE delivered_at IS NULL
          AND mail_id = (SELECT mail_id FROM mailbox_outbox_message WHERE message_id = ${messageId})
      `;
    }),
    refused: Effect.fn("OutboxStore.refused")(function* (messageId, now) {
      yield* sql`
        UPDATE mailbox_outbox_message SET refused_at = ${now} WHERE message_id = ${messageId}
      `;
    }),
    lost: Effect.fn("OutboxStore.lost")(function* (mailbox, mailIds, now) {
      yield* sql`
        UPDATE mailbox_outbox SET lost_at = ${now}
        WHERE mailbox = ${mailbox} AND mail_id IN (SELECT value FROM json_each(${yield* jsonOf.unknown(mailIds)}))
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
          AND mail.mailbox = ${mailbox} AND mail.lost_at IS NULL
        ORDER BY file.bytes, said.position
      `.pipe(Effect.flatMap(decodeFiles));
    }),
    messagesWithWaitingFiles: sql<{ readonly messageId: string }>`
      SELECT DISTINCT file.message_id AS "messageId"
      FROM mailbox_outbox_file file
      JOIN mailbox_outbox_message said ON said.message_id = file.message_id
      JOIN mailbox_outbox mail ON mail.mail_id = file.mail_id
      WHERE file.sent_at IS NULL AND said.refused_at IS NULL AND mail.lost_at IS NULL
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

    asks: Effect.fn("OutboxStore.asks")(function* (mailbox) {
      return yield* sql`
        SELECT mail.mail_id AS "mailId", mail.mail_key AS "key",
          COALESCE((
            SELECT MAX(said.seq) FROM mailbox_outbox_message said
            WHERE said.mail_id = mail.mail_id AND said.author = 'user'
          ), 0) AS "after",
          json_extract(mail.closing_json, '$.closedAt') AS "closedAt"
        FROM mailbox_outbox mail
        WHERE mail.mailbox = ${mailbox} AND mail.delivered_at IS NOT NULL AND mail.lost_at IS NULL
        ORDER BY mail.moved_at DESC, mail.mail_id
      `.pipe(Effect.flatMap(decodeAsks));
    }),
    takeNews: Effect.fn("OutboxStore.takeNews")(function* (mailbox, news, now) {
      for (const { mailId, messages, closing } of news) {
        const asked = yield* sql`
          UPDATE mailbox_outbox
          SET moved_at = ${now},
            closing_json = ${closing === null ? null : yield* jsonOf.closing(closing)}
          WHERE mail_id = ${mailId} AND mailbox = ${mailbox} AND delivered_at IS NOT NULL
          RETURNING mail_id
        `;
        if (asked.length === 0) continue;
        for (const message of messages) {
          yield* sql`
            INSERT INTO mailbox_outbox_message (message_id, mail_id, author, seq, message_json)
            VALUES (
              ${message.id}, ${mailId}, 'user', ${message.seq}, ${yield* jsonOf.received(message)}
            )
            ON CONFLICT (message_id) DO NOTHING
          `;
        }
      }
    }),
    mailsForThreads: sql<{ readonly mailId: string }>`
      SELECT mail_id AS "mailId" FROM mailbox_outbox_message
      WHERE author = 'user' AND arrival_reported_at IS NULL AND arrival_json IS NULL
      GROUP BY mail_id ORDER BY MIN(position)
    `.pipe(Effect.map((rows) => rows.map(({ mailId }) => MailId.make(mailId)))),
    recordArrival: Effect.fn("OutboxStore.recordArrival")(function* (messageId, arrival) {
      yield* sql`
        UPDATE mailbox_outbox_message SET arrival_json = ${yield* jsonOf.arrival(arrival)}
        WHERE message_id = ${messageId} AND arrival_json IS NULL
      `;
    }),
    countRefusal: Effect.fn("OutboxStore.countRefusal")(function* (messageId) {
      yield* sql`
        UPDATE mailbox_outbox_message SET refusals = refusals + 1 WHERE message_id = ${messageId}
      `;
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
          MIN(
            COALESCE(
              mail.lost_at,
              json_extract(said.message_json, '$.at'),
              json_extract(mail.escalation_json, '$.at')
            )
          ) AS "since",
          mail.lost_at IS NOT NULL AS "lost"
        FROM mailbox_outbox mail
        LEFT JOIN mailbox_outbox_message said ON said.mail_id = mail.mail_id AND ${unsaid}
        WHERE mail.lost_at IS NOT NULL
          OR (said.message_id IS NOT NULL
            AND (mail.delivered_at IS NOT NULL OR mail.closing_json IS NULL))
          OR (mail.delivered_at IS NOT NULL AND mail.closing_json IS NULL
            AND mail.scope = 'global' AND mail.escalation_json IS NOT NULL
            AND mail.escalation_delivered_at IS NULL)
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
