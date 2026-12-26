import {
  IsoDateTime,
  MailAgentMessage,
  type MailAnswersResponse,
  MailArrival,
  MailEnvelope,
  MailEscalation,
  type MailEventType,
  MailFile,
  MailId,
  type MailKeyHash,
  MailMessageId,
  MailNotFoundError,
  MailOrigin,
  MailProjectIcon,
  MailReply,
  type MailReplyDraft,
  MailScope,
  type MailSummary,
  type MailSurface,
  MailThreadRef,
  MailUserMessage,
  MailWritten,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { mailDatabase, type MailDatabase, type Rows } from "./mailDatabase.ts";
import { sameMailKey } from "./mailKey.ts";
import {
  type AgentSaid,
  firstMessageOf,
  type MailRecord,
  MailRowSummary,
  mailSummaryOf,
  rowSummaryOf,
  type UserSaid,
} from "./mailRecord.ts";
import {
  closingKnownToSender,
  incomingOf,
  settledAt,
  StoredStanding,
  wakesAt,
} from "./mailStanding.ts";

const MailRow = Schema.Struct({
  id: MailId,
  keyHash: Schema.String,
  revision: Schema.Int,
  scope: MailScope,
  rootThread: Schema.NullOr(Schema.fromJsonString(MailThreadRef)),
  escalation: Schema.NullOr(Schema.fromJsonString(MailEscalation)),
  standing: Schema.fromJsonString(StoredStanding),
  visible: Schema.BooleanFromBit,
  arrivedAt: IsoDateTime,
  queuedAt: Schema.NullOr(IsoDateTime),
  opened: Schema.BooleanFromBit,
  origin: Schema.fromJsonString(MailOrigin),
  envelope: Schema.fromJsonString(MailEnvelope),
  summary: Schema.fromJsonString(MailRowSummary),
  written: Schema.NullOr(Schema.fromJsonString(MailWritten)),
  screenerThreadId: Schema.NullOr(ThreadId),
});

const SaidRow = Schema.Union([
  Schema.Struct({ by: Schema.Literal("agent"), message: Schema.fromJsonString(MailAgentMessage) }),
  Schema.Struct({
    by: Schema.Literal("user"),
    message: Schema.fromJsonString(MailUserMessage),
    deliverAfter: IsoDateTime,
    handedOutAt: Schema.NullOr(IsoDateTime),
    undoneAt: Schema.NullOr(IsoDateTime),
    arrival: Schema.NullOr(Schema.fromJsonString(MailArrival)),
  }),
]);

const ListRow = Schema.Struct({
  id: MailId,
  revision: Schema.Int,
  scope: MailScope,
  rootThread: Schema.NullOr(Schema.fromJsonString(MailThreadRef)),
  escalation: Schema.NullOr(Schema.fromJsonString(MailEscalation)),
  standing: Schema.fromJsonString(StoredStanding),
  queuedAt: Schema.NullOr(IsoDateTime),
  closedAt: Schema.NullOr(IsoDateTime),
  opened: Schema.BooleanFromBit,
  origin: Schema.fromJsonString(MailOrigin),
  sentAt: IsoDateTime,
  summary: Schema.fromJsonString(MailRowSummary),
});

const AskedMailRow = Schema.Struct({
  id: MailId,
  keyHash: Schema.String,
  standing: Schema.fromJsonString(StoredStanding),
  after: Schema.Int,
  closedAt: Schema.NullOr(IsoDateTime),
  askedHash: Schema.String,
});
const NewMessageRow = Schema.Struct({
  mailId: MailId,
  message: Schema.fromJsonString(MailUserMessage),
  deliverAfter: IsoDateTime,
});

const decodeMailRow = Schema.decodeUnknownEffect(MailRow);
const decodeSaidRows = Schema.decodeUnknownEffect(Schema.Array(SaidRow));
const decodeListRows = Schema.decodeUnknownEffect(Schema.Array(ListRow));
const decodeAskedMailRows = Schema.decodeUnknownEffect(Schema.Array(AskedMailRow));
const decodeNewMessageRows = Schema.decodeUnknownEffect(Schema.Array(NewMessageRow));
const decodeIcon = Schema.decodeUnknownEffect(Schema.fromJsonString(MailProjectIcon));
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(MailReply));
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(MailFile));

const jsonOf = {
  standing: Schema.encodeEffect(Schema.fromJsonString(StoredStanding)),
  summary: Schema.encodeEffect(Schema.fromJsonString(MailRowSummary)),
  origin: Schema.encodeEffect(Schema.fromJsonString(MailOrigin)),
  envelope: Schema.encodeEffect(Schema.fromJsonString(MailEnvelope)),
  rootThread: Schema.encodeEffect(Schema.fromJsonString(MailThreadRef)),
  escalation: Schema.encodeEffect(Schema.fromJsonString(MailEscalation)),
  written: Schema.encodeEffect(Schema.fromJsonString(MailWritten)),
  agentMessage: Schema.encodeEffect(Schema.fromJsonString(MailAgentMessage)),
  userMessage: Schema.encodeEffect(Schema.fromJsonString(MailUserMessage)),
  arrival: Schema.encodeEffect(Schema.fromJsonString(MailArrival)),
  reply: Schema.encodeEffect(Schema.fromJsonString(MailReply)),
  file: Schema.encodeEffect(Schema.fromJsonString(MailFile)),
  icon: Schema.encodeEffect(Schema.fromJsonString(MailProjectIcon)),
  asks: Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown)),
};

export interface MailAsk {
  readonly mailId: MailId;
  readonly keyHash: MailKeyHash;
  readonly after: number;
  readonly closedAt: IsoDateTime | null;
}

interface MailRows {
  readonly mails: ReadonlyArray<MailSummary>;
  readonly threadMails: ReadonlyArray<MailSummary>;
  readonly closedRevision: number;
}

interface ClosedRows {
  readonly mails: ReadonlyArray<MailSummary>;
  readonly nextCursor: string | null;
}

type Changeable = Pick<
  MailRecord,
  | "scope"
  | "rootThread"
  | "escalation"
  | "standing"
  | "queuedAt"
  | "opened"
  | "bundle"
  | "written"
  | "screenerThreadId"
>;

interface EventDetail {
  readonly surface?: MailSurface;
  readonly messageId?: MailMessageId;
}

export class MailStore extends Context.Service<
  MailStore,
  MailDatabase & {
    readonly changes: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;

    readonly load: (mailId: MailId, now: IsoDateTime) => Rows<MailRecord, MailNotFoundError>;
    readonly insert: (input: {
      readonly envelope: MailEnvelope;
      readonly keyHash: MailKeyHash;
      readonly origin: MailOrigin;
      readonly now: IsoDateTime;
    }) => Rows<void>;
    readonly update: (
      record: MailRecord,
      change: Partial<Changeable>,
      now: IsoDateTime,
    ) => Rows<MailRecord>;
    readonly event: (
      mailId: MailId,
      type: MailEventType,
      at: IsoDateTime,
      detail?: EventDetail,
    ) => Rows<void>;
    readonly wasOpened: (mailId: MailId) => Rows<boolean>;

    readonly mailOfMessage: (id: MailMessageId) => Rows<MailId | null>;
    readonly addAgentMessage: (record: MailRecord, message: MailAgentMessage) => Rows<MailRecord>;
    readonly addUserMessage: (
      record: MailRecord,
      message: MailUserMessage,
      deliverAfter: IsoDateTime,
    ) => Rows<MailRecord>;
    readonly markUndone: (
      record: MailRecord,
      messageId: MailMessageId,
      now: IsoDateTime,
    ) => Rows<MailRecord>;
    readonly recordArrival: (
      record: MailRecord,
      messageId: MailMessageId,
      arrival: MailArrival,
    ) => Rows<MailRecord>;

    readonly draft: (mailId: MailId) => Rows<MailReplyDraft | null>;
    readonly putDraft: (mailId: MailId, draft: MailReplyDraft | null) => Rows<void>;

    readonly uploadedFile: (mailId: MailId, attachmentId: string) => Rows<MailFile | null>;
    readonly uploadedFiles: (mailId: MailId) => Rows<ReadonlyArray<MailFile>>;
    readonly putUploadedFile: (input: {
      readonly mailId: MailId;
      readonly attachmentId: string;
      readonly file: MailFile;
      readonly now: IsoDateTime;
    }) => Rows<void>;

    readonly inQueue: Rows<MailRows>;
    readonly forThread: (rootThread: ScopedThreadRef) => Rows<ReadonlyArray<MailSummary>>;
    readonly closedPage: (input: {
      readonly cursor: string | undefined;
      readonly limit: number;
      readonly scope?: MailScope;
      readonly rootThread?: ScopedThreadRef;
    }) => Rows<ClosedRows>;
    readonly icons: (
      iconIds: ReadonlyArray<string>,
    ) => Rows<Readonly<Record<string, MailProjectIcon>>>;

    readonly dueBy: (now: IsoDateTime) => Rows<ReadonlyArray<MailId>>;
    readonly nextWake: Rows<IsoDateTime | null>;
    readonly awaitingIntake: Rows<ReadonlyArray<MailId>>;
    readonly lastEventId: Rows<number>;
    readonly queuedSince: (
      eventId: number,
    ) => Rows<ReadonlyArray<{ readonly eventId: number; readonly mailId: MailId }>>;

    readonly answers: (
      asks: ReadonlyArray<MailAsk>,
      now: IsoDateTime,
    ) => Rows<Pick<MailAnswersResponse, "mails" | "notFound">>;
    readonly markHandedOut: (
      messages: ReadonlyArray<MailMessageId>,
      now: IsoDateTime,
    ) => Rows<void>;
    readonly nextDelivery: (now: IsoDateTime) => Rows<IsoDateTime | null>;
  }
>()("t3/mailbox/MailStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const changes = yield* PubSub.sliding<void>(1);

  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_mail (
      mail_id TEXT PRIMARY KEY,
      key_hash TEXT NOT NULL,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL,
      standing_json TEXT NOT NULL,
      visible INTEGER NOT NULL,
      wake_at TEXT,
      waits_for TEXT,
      sent_at TEXT NOT NULL,
      arrived_at TEXT NOT NULL,
      queued_at TEXT,
      closed_at TEXT,
      closed_change INTEGER,
      opened INTEGER NOT NULL DEFAULT 0,
      origin_json TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      written_json TEXT,
      screener_thread_id TEXT,
      icon_id TEXT,
      envelope_json TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'global',
      root_thread_env_id TEXT,
      root_thread_id TEXT,
      root_thread_json TEXT,
      escalation_json TEXT
    )
  `;
  const mailTableColumns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_mail)`).map(
      ({ name }) => name,
    ),
  );
  if (!mailTableColumns.has("scope")) {
    yield* sql`ALTER TABLE mailbox_mail ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'`;
  }
  if (!mailTableColumns.has("root_thread_env_id")) {
    yield* sql`ALTER TABLE mailbox_mail ADD COLUMN root_thread_env_id TEXT`;
  }
  if (!mailTableColumns.has("root_thread_id")) {
    yield* sql`ALTER TABLE mailbox_mail ADD COLUMN root_thread_id TEXT`;
  }
  if (!mailTableColumns.has("root_thread_json")) {
    yield* sql`ALTER TABLE mailbox_mail ADD COLUMN root_thread_json TEXT`;
  }
  if (!mailTableColumns.has("escalation_json")) {
    yield* sql`ALTER TABLE mailbox_mail ADD COLUMN escalation_json TEXT`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_mail_state ON mailbox_mail (state, closed_at)`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_mail_scope
    ON mailbox_mail (scope, root_thread_env_id, root_thread_id, state)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_mail_wake ON mailbox_mail (wake_at) WHERE wake_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_mail_intake
    ON mailbox_mail (waits_for) WHERE waits_for IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_mail_closed_change ON mailbox_mail (closed_change)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_mail_icon ON mailbox_mail (icon_id) WHERE icon_id IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_message (
      mail_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      author TEXT NOT NULL,
      message_json TEXT NOT NULL,
      deliver_after TEXT,
      handed_out_at TEXT,
      undone_at TEXT,
      arrival_json TEXT,
      PRIMARY KEY (mail_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_message_waiting
    ON mailbox_message (deliver_after)
    WHERE author = 'user' AND handed_out_at IS NULL AND undone_at IS NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_draft (
      mail_id TEXT PRIMARY KEY,
      reply_json TEXT NOT NULL,
      saved_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_upload (
      attachment_id TEXT PRIMARY KEY,
      mail_id TEXT NOT NULL,
      file_json TEXT NOT NULL,
      added_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_upload_mail ON mailbox_upload (mail_id)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_event (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      mail_id TEXT NOT NULL,
      type TEXT NOT NULL,
      at TEXT NOT NULL,
      surface TEXT,
      message_id TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_event_mail ON mailbox_event (mail_id, type)`;

  const event = Effect.fn("MailStore.event")(function* (
    mailId: MailId,
    type: MailEventType,
    at: IsoDateTime,
    { surface, messageId }: EventDetail = {},
  ) {
    yield* sql`
      INSERT INTO mailbox_event (mail_id, type, at, surface, message_id)
      VALUES (${mailId}, ${type}, ${at}, ${surface ?? null}, ${messageId ?? null})
    `;
  });

  const load = Effect.fn("MailStore.load")(function* (mailId: MailId, now: IsoDateTime) {
    const [row] = yield* sql`
      SELECT mail_id AS "id", key_hash AS "keyHash", revision AS "revision",
        scope AS "scope", root_thread_json AS "rootThread", escalation_json AS "escalation",
        standing_json AS "standing", visible AS "visible", arrived_at AS "arrivedAt",
        queued_at AS "queuedAt", opened AS "opened", origin_json AS "origin",
        envelope_json AS "envelope", summary_json AS "summary", written_json AS "written",
        screener_thread_id AS "screenerThreadId"
      FROM mailbox_mail WHERE mail_id = ${mailId}
    `;
    if (row === undefined) return yield* new MailNotFoundError({ mailId });
    const { standing: stored, visible, summary, ...mail } = yield* decodeMailRow(row);
    const said = yield* sql`
      SELECT author AS "by", message_json AS "message", deliver_after AS "deliverAfter",
        handed_out_at AS "handedOutAt", undone_at AS "undoneAt", arrival_json AS "arrival"
      FROM mailbox_message WHERE mail_id = ${mailId} ORDER BY seq
    `.pipe(Effect.flatMap(decodeSaidRows));
    const standing = settledAt(stored, now);
    const record: MailRecord = {
      ...mail,
      stored,
      standing,
      visible: visible || (stored.state === "not_due" && standing.state !== "not_due"),
      bundle: summary.bundle ?? null,
      iconId: summary.iconId ?? null,
      said,
    };
    return record;
  });

  const update = Effect.fn("MailStore.update")(function* (
    record: MailRecord,
    change: Partial<Changeable>,
    now: IsoDateTime,
  ) {
    const next: MailRecord = { ...record, ...change, revision: record.revision + 1 };
    const { standing } = next;
    if (record.stored.state === "not_due" && record.standing.state !== "not_due") {
      yield* event(record.id, "due", record.stored.deliverAt);
    }
    const closed = [record.stored, standing].some(({ state }) => state === "closed");
    yield* sql`
      UPDATE mailbox_mail SET
        revision = ${next.revision},
        scope = ${next.scope},
        root_thread_env_id = ${next.rootThread?.environmentId ?? null},
        root_thread_id = ${next.rootThread?.threadId ?? null},
        root_thread_json = ${next.rootThread === null ? null : yield* jsonOf.rootThread(next.rootThread)},
        escalation_json = ${next.escalation === null ? null : yield* jsonOf.escalation(next.escalation)},
        state = ${standing.state},
        standing_json = ${yield* jsonOf.standing(standing)},
        visible = ${next.visible ? 1 : 0},
        wake_at = ${wakesAt(standing)},
        waits_for = ${incomingOf(standing)?.waitsFor ?? null},
        queued_at = ${next.queuedAt},
        closed_at = ${standing.state === "closed" ? standing.closedAt : null},
        opened = ${next.opened ? 1 : 0},
        summary_json = ${yield* jsonOf.summary(rowSummaryOf(next))},
        written_json = ${next.written === null ? null : yield* jsonOf.written(next.written)},
        screener_thread_id = ${next.screenerThreadId}
      WHERE mail_id = ${record.id}
    `;
    if (closed) {
      yield* sql`
        UPDATE mailbox_mail
        SET closed_change = (SELECT COALESCE(MAX(closed_change), 0) + 1 FROM mailbox_mail)
        WHERE mail_id = ${record.id}
      `;
    }
    if (next.queuedAt !== null && next.queuedAt !== record.queuedAt) {
      yield* event(record.id, "queued", now);
    }
    return { ...next, stored: standing };
  });

  const insertMessage = Effect.fn("MailStore.insertMessage")(function* (
    mailId: MailId,
    message: MailAgentMessage | MailUserMessage,
    json: string,
    deliverAfter: IsoDateTime | null,
  ) {
    yield* sql`
      INSERT INTO mailbox_message (mail_id, seq, message_id, author, message_json, deliver_after)
      VALUES (${mailId}, ${message.seq}, ${message.id}, ${message.by}, ${json}, ${deliverAfter})
    `;
  });

  const insert: MailStore["Service"]["insert"] = Effect.fn("MailStore.insert")(function* ({
    envelope,
    keyHash,
    origin,
    now,
  }) {
    const { draft, from, sentAt } = envelope;
    const icon = from.project?.icon;
    const iconId =
      icon === undefined
        ? null
        : yield* digest.digestHex(
            Digest.sha256,
            new TextEncoder().encode(yield* jsonOf.icon(icon)),
          );
    const first = firstMessageOf(envelope);
    const standing: StoredStanding =
      draft.deliverAt !== undefined && draft.deliverAt > now
        ? { state: "not_due", deliverAt: draft.deliverAt }
        : { state: "incoming", waitsFor: "writer", until: null };
    const scope: MailScope = draft.scope ?? "global";
    const rootThread =
      envelope.rootThread ??
      (from.origin === "internal" && from.thread !== undefined
        ? { environmentId: from.environmentId, ...from.thread }
        : null);
    const escalation = envelope.escalation ?? null;
    const said: AgentSaid = { by: "agent", message: first };
    const summary = rowSummaryOf({
      envelope,
      scope,
      rootThread,
      escalation,
      written: null,
      bundle: null,
      iconId,
      said: [said],
    });
    yield* sql`
      INSERT INTO mailbox_mail (
        mail_id, key_hash, revision, scope, root_thread_env_id, root_thread_id, root_thread_json,
        escalation_json, state, standing_json, visible, wake_at, waits_for, sent_at,
        arrived_at, origin_json, summary_json, icon_id, envelope_json
      ) VALUES (
        ${envelope.id}, ${keyHash}, 1, ${scope}, ${rootThread?.environmentId ?? null},
        ${rootThread?.threadId ?? null},
        ${rootThread === null ? null : yield* jsonOf.rootThread(rootThread)},
        ${escalation === null ? null : yield* jsonOf.escalation(escalation)},
        ${standing.state}, ${yield* jsonOf.standing(standing)},
        ${standing.state === "not_due" ? 0 : 1}, ${wakesAt(standing)},
        ${incomingOf(standing)?.waitsFor ?? null}, ${sentAt}, ${now},
        ${yield* jsonOf.origin(origin)}, ${yield* jsonOf.summary(summary)}, ${iconId},
        ${yield* jsonOf.envelope(envelope)}
      )
    `;
    yield* insertMessage(envelope.id, first, yield* jsonOf.agentMessage(first), null);
    yield* event(envelope.id, "sent", sentAt);
    yield* event(envelope.id, "arrived", now);
  });

  const listColumns = sql.literal(`
    mail_id AS "id", revision AS "revision", scope AS "scope",
    root_thread_json AS "rootThread", escalation_json AS "escalation",
    standing_json AS "standing",
    queued_at AS "queuedAt", closed_at AS "closedAt", opened AS "opened",
    origin_json AS "origin", sent_at AS "sentAt", summary_json AS "summary"
  `);
  const summariesOf = (rows: ReadonlyArray<typeof ListRow.Type>) =>
    rows.flatMap((row) => mailSummaryOf(row) ?? []);

  const mailIdsOf = (rows: ReadonlyArray<{ readonly mailId: string }>) =>
    rows.map(({ mailId }) => MailId.make(mailId));

  return MailStore.of({
    ...mailDatabase(sql, changes),
    changes: PubSub.subscribe(changes),

    load,
    insert,
    update,
    event,
    wasOpened: Effect.fn("MailStore.wasOpened")(function* (mailId) {
      const rows = yield* sql`
        SELECT 1 FROM mailbox_event WHERE mail_id = ${mailId} AND type = 'opened' LIMIT 1
      `;
      return rows.length > 0;
    }),

    mailOfMessage: Effect.fn("MailStore.mailOfMessage")(function* (id) {
      const rows = yield* sql<{ readonly mailId: string }>`
        SELECT mail_id AS "mailId" FROM mailbox_message WHERE message_id = ${id}
      `;
      return mailIdsOf(rows)[0] ?? null;
    }),
    addAgentMessage: Effect.fn("MailStore.addAgentMessage")(function* (record, message) {
      yield* insertMessage(record.id, message, yield* jsonOf.agentMessage(message), null);
      const said: AgentSaid = { by: "agent", message };
      return { ...record, said: [...record.said, said] };
    }),
    addUserMessage: Effect.fn("MailStore.addUserMessage")(
      function* (record, message, deliverAfter) {
        yield* insertMessage(record.id, message, yield* jsonOf.userMessage(message), deliverAfter);
        const said: UserSaid = {
          by: "user",
          message,
          deliverAfter,
          handedOutAt: null,
          undoneAt: null,
          arrival: null,
        };
        return { ...record, said: [...record.said, said] };
      },
    ),
    markUndone: Effect.fn("MailStore.markUndone")(function* (record, messageId, now) {
      yield* sql`UPDATE mailbox_message SET undone_at = ${now} WHERE message_id = ${messageId}`;
      return {
        ...record,
        said: record.said.map((said) =>
          said.by === "user" && said.message.id === messageId ? { ...said, undoneAt: now } : said,
        ),
      };
    }),
    recordArrival: Effect.fn("MailStore.recordArrival")(function* (record, messageId, arrival) {
      yield* sql`
        UPDATE mailbox_message SET arrival_json = ${yield* jsonOf.arrival(arrival)}
        WHERE message_id = ${messageId}
      `;
      return {
        ...record,
        said: record.said.map((said) =>
          said.by === "user" && said.message.id === messageId ? { ...said, arrival } : said,
        ),
      };
    }),

    draft: Effect.fn("MailStore.draft")(function* (mailId) {
      const [row] = yield* sql<{ readonly reply: string; readonly savedAt: string }>`
        SELECT reply_json AS "reply", saved_at AS "savedAt" FROM mailbox_draft
        WHERE mail_id = ${mailId}
      `;
      return row === undefined
        ? null
        : { reply: yield* decodeReply(row.reply), savedAt: row.savedAt };
    }),
    putDraft: Effect.fn("MailStore.putDraft")(function* (mailId, draft) {
      if (draft === null) {
        yield* sql`DELETE FROM mailbox_draft WHERE mail_id = ${mailId}`;
        return;
      }
      yield* sql`
        INSERT INTO mailbox_draft (mail_id, reply_json, saved_at)
        VALUES (${mailId}, ${yield* jsonOf.reply(draft.reply)}, ${draft.savedAt})
        ON CONFLICT (mail_id) DO UPDATE SET
          reply_json = excluded.reply_json, saved_at = excluded.saved_at
      `;
    }),

    uploadedFile: Effect.fn("MailStore.uploadedFile")(function* (mailId, attachmentId) {
      const [row] = yield* sql<{ readonly file: string }>`
        SELECT file_json AS "file" FROM mailbox_upload
        WHERE attachment_id = ${attachmentId} AND mail_id = ${mailId}
      `;
      return row === undefined ? null : yield* decodeFile(row.file);
    }),
    uploadedFiles: Effect.fn("MailStore.uploadedFiles")(function* (mailId) {
      const rows = yield* sql<{ readonly file: string }>`
        SELECT file_json AS "file" FROM mailbox_upload WHERE mail_id = ${mailId}
      `;
      return yield* Effect.forEach(rows, ({ file }) => decodeFile(file));
    }),
    putUploadedFile: Effect.fn("MailStore.putUploadedFile")(function* ({
      mailId,
      attachmentId,
      file,
      now,
    }) {
      yield* sql`
          INSERT INTO mailbox_upload (attachment_id, mail_id, file_json, added_at)
          VALUES (${attachmentId}, ${mailId}, ${yield* jsonOf.file(file)}, ${now})
        `;
    }),

    inQueue: Effect.gen(function* () {
      const rows = yield* sql`
        SELECT ${listColumns} FROM mailbox_mail
        WHERE state IN ('incoming', 'open', 'held')
        ORDER BY COALESCE(queued_at, arrived_at) DESC
      `.pipe(Effect.flatMap(decodeListRows));
      const [closed] = yield* sql<{ readonly revision: number | null }>`
        SELECT MAX(closed_change) AS "revision" FROM mailbox_mail
      `;
      const summaries = summariesOf(rows);
      return {
        mails: summaries.filter(({ scope }) => (scope ?? "global") === "global"),
        threadMails: summaries.filter(({ scope }) => scope === "thread"),
        closedRevision: closed?.revision ?? 0,
      };
    }).pipe(Effect.withSpan("MailStore.inQueue")),
    forThread: Effect.fn("MailStore.forThread")(function* (rootThread) {
      const rows = yield* sql`
        SELECT ${listColumns} FROM mailbox_mail
        WHERE scope = 'thread'
          AND root_thread_env_id = ${rootThread.environmentId}
          AND root_thread_id = ${rootThread.threadId}
          AND state IN ('incoming', 'open', 'held')
        ORDER BY COALESCE(queued_at, arrived_at) DESC
      `.pipe(Effect.flatMap(decodeListRows));
      return summariesOf(rows);
    }),
    closedPage: Effect.fn("MailStore.closedPage")(function* ({ cursor, limit, scope, rootThread }) {
      const [closedAt, mailId] = cursor?.split(" ") ?? [];
      const effectiveScope: MailScope = scope ?? (rootThread === undefined ? "global" : "thread");
      const rows = yield* sql`
        SELECT ${listColumns} FROM mailbox_mail
        WHERE state = 'closed' AND visible = 1
          AND scope = ${effectiveScope}
          AND ${
            rootThread === undefined
              ? sql`TRUE`
              : sql`root_thread_env_id = ${rootThread.environmentId} AND root_thread_id = ${rootThread.threadId}`
          }
          AND ${
            closedAt === undefined || mailId === undefined
              ? sql`TRUE`
              : sql`(closed_at, mail_id) < (${closedAt}, ${mailId})`
          }
        ORDER BY closed_at DESC, mail_id DESC
        LIMIT ${limit + 1}
      `.pipe(Effect.flatMap(decodeListRows));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        mails: summariesOf(page),
        nextCursor: rows.length > limit && last ? `${last.closedAt} ${last.id}` : null,
      };
    }),
    icons: Effect.fn("MailStore.icons")(function* (iconIds) {
      const found = yield* Effect.forEach(iconIds, (iconId) =>
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly icon: string | null }>`
            SELECT json_extract(envelope_json, '$.from.project.icon') AS "icon"
            FROM mailbox_mail WHERE icon_id = ${iconId} LIMIT 1
          `;
          return row?.icon ? [[iconId, yield* decodeIcon(row.icon)] as const] : [];
        }),
      );
      return Object.fromEntries(found.flat());
    }),

    dueBy: Effect.fn("MailStore.dueBy")(function* (now) {
      return mailIdsOf(
        yield* sql<{ readonly mailId: string }>`
          SELECT mail_id AS "mailId" FROM mailbox_mail WHERE wake_at <= ${now} ORDER BY wake_at
        `,
      );
    }),
    nextWake: sql<{ readonly at: string | null }>`
      SELECT MIN(wake_at) AS "at" FROM mailbox_mail WHERE wake_at IS NOT NULL
    `.pipe(Effect.map(([row]) => row?.at ?? null)),
    awaitingIntake: sql<{ readonly mailId: string }>`
      SELECT mail_id AS "mailId" FROM mailbox_mail WHERE waits_for IS NOT NULL ORDER BY arrived_at
    `.pipe(Effect.map(mailIdsOf)),
    lastEventId: sql<{ readonly id: number | null }>`
      SELECT MAX(event_id) AS "id" FROM mailbox_event
    `.pipe(Effect.map(([row]) => row?.id ?? 0)),
    queuedSince: Effect.fn("MailStore.queuedSince")(function* (eventId) {
      const rows = yield* sql<{ readonly eventId: number; readonly mailId: string }>`
        SELECT event_id AS "eventId", mail_id AS "mailId" FROM mailbox_event
        WHERE event_id > ${eventId} AND type = 'queued' ORDER BY event_id
      `;
      return rows.map((row) => ({ eventId: row.eventId, mailId: MailId.make(row.mailId) }));
    }),

    answers: Effect.fn("MailStore.answers")(function* (asks, now) {
      const asked = yield* jsonOf.asks(asks);
      const mails = yield* sql`
        SELECT mail.mail_id AS "id", mail.key_hash AS "keyHash", mail.standing_json AS "standing",
          json_extract(ask.value, '$.after') AS "after",
          json_extract(ask.value, '$.closedAt') AS "closedAt",
          json_extract(ask.value, '$.keyHash') AS "askedHash"
        FROM json_each(${asked}) ask
        JOIN mailbox_mail mail ON mail.mail_id = json_extract(ask.value, '$.mailId')
      `.pipe(Effect.flatMap(decodeAskedMailRows));
      const known = [
        ...new Map(
          mails.flatMap((mail) =>
            sameMailKey(mail.keyHash, mail.askedHash) ? [[mail.id, mail] as const] : [],
          ),
        ).values(),
      ];
      const heard = known.map(({ id: mailId, after }) => ({ mailId, after }));
      const messages = yield* sql`
        SELECT said.mail_id AS "mailId", said.message_json AS "message",
          said.deliver_after AS "deliverAfter"
        FROM json_each(${yield* jsonOf.asks(heard)}) ask
        JOIN mailbox_message said ON said.mail_id = json_extract(ask.value, '$.mailId')
          AND said.seq > json_extract(ask.value, '$.after')
        WHERE said.author = 'user' AND said.undone_at IS NULL
        ORDER BY said.mail_id, said.seq
      `.pipe(Effect.flatMap(decodeNewMessageRows));
      const knownIds = new Set(known.map(({ id }) => id));
      return {
        notFound: [...new Set(asks.map(({ mailId }) => mailId))].filter((id) => !knownIds.has(id)),
        mails: known.flatMap(({ id, standing, closedAt }) => {
          const news = messages.filter(({ mailId }) => mailId === id);
          const held = news.findIndex(({ deliverAfter }) => deliverAfter > now);
          const ready = (held === -1 ? news : news.slice(0, held)).map(({ message }) => message);
          const closing = closingKnownToSender(settledAt(standing, now));
          return ready.length > 0 || (closing?.closedAt ?? null) !== closedAt
            ? [{ mailId: id, messages: ready, closing }]
            : [];
        }),
      };
    }),
    markHandedOut: Effect.fn("MailStore.markHandedOut")(function* (messages, now) {
      yield* sql`
        UPDATE mailbox_message SET handed_out_at = ${now}
        WHERE handed_out_at IS NULL
          AND message_id IN (SELECT value FROM json_each(${yield* jsonOf.asks(messages)}))
      `;
    }),
    nextDelivery: Effect.fn("MailStore.nextDelivery")(function* (now) {
      const [row] = yield* sql<{ readonly at: string | null }>`
        SELECT MIN(deliver_after) AS "at" FROM mailbox_message
        WHERE author = 'user' AND handed_out_at IS NULL AND undone_at IS NULL
          AND deliver_after > ${now}
      `;
      return row?.at ?? null;
    }),
  });
});

export const layer = Layer.effect(MailStore, make);
