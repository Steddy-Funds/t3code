import {
  IsoDateTime,
  MailAgentMessage,
  type MailAnswersResponse,
  MailArrival,
  MailEnvelope,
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
  MailReplyKind,
  type MailReplyDisposition,
  type MailSummary,
  type MailSurface,
  MailUserMessage,
  MailWait,
  MailWritten,
  type MailSaid,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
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
  ScheduledReply,
  nextSeq,
  type UserSaid,
  waitingOnAgent,
} from "./mailRecord.ts";
import {
  afterWriteBack,
  backSince,
  closingKnownToSender,
  incomingOf,
  settledAt,
  StoredStanding,
  wakesAt,
} from "./mailStanding.ts";
import { replyForSender } from "@t3tools/shared/mailReplySignedText";
import { makePolicyQuestionRows, type PolicyQuestionRows } from "./policyQuestionRows.ts";

const MailRow = Schema.Struct({
  waitingReply: Schema.NullOr(Schema.fromJsonString(ScheduledReply)),
  id: MailId,
  keyHash: Schema.String,
  revision: Schema.Int,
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
    submittedKind: Schema.NullOr(Schema.fromJsonString(MailReplyKind)),
    deliverAfter: IsoDateTime,
    handedOutAt: Schema.NullOr(IsoDateTime),
    undoneAt: Schema.NullOr(IsoDateTime),
    arrival: Schema.NullOr(Schema.fromJsonString(MailArrival)),
    wait: Schema.NullOr(Schema.fromJsonString(MailWait)),
  }),
]);

const ListRow = Schema.Struct({
  id: MailId,
  revision: Schema.Int,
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
  summarized: Schema.BooleanFromBit,
  after: Schema.Int,
  closedAt: Schema.NullOr(IsoDateTime),
  askedHash: Schema.String,
  settledId: Schema.NullOr(MailMessageId),
  settledSeq: Schema.NullOr(Schema.Int),
  postedAt: Schema.NullOr(IsoDateTime),
});
const NoticeRow = Schema.Struct({
  phase: Schema.Literals(["pending", "sent", "clear"]),
  eventId: Schema.Int,
  mailId: MailId,
  queuedAt: IsoDateTime,
  reached: Schema.fromJsonString(Schema.Array(Schema.String)),
});
const NewMessageRow = Schema.Struct({
  mailId: MailId,
  message: Schema.fromJsonString(MailUserMessage),
  deliverAfter: IsoDateTime,
  policyQuestionId: Schema.NullOr(Schema.String),
});

const decodeScheduled = Schema.decodeUnknownEffect(Schema.fromJsonString(ScheduledReply));
const decodeMailRow = Schema.decodeUnknownEffect(MailRow);
const decodeSaidRows = Schema.decodeUnknownEffect(Schema.Array(SaidRow));
const decodeListRows = Schema.decodeUnknownEffect(Schema.Array(ListRow));
const decodeAskedMailRows = Schema.decodeUnknownEffect(Schema.Array(AskedMailRow));
const decodeNoticeRows = Schema.decodeUnknownEffect(Schema.Array(NoticeRow));
const decodeNewMessageRows = Schema.decodeUnknownEffect(Schema.Array(NewMessageRow));
const decodeIcon = Schema.decodeUnknownEffect(Schema.fromJsonString(MailProjectIcon));
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(MailReply));
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(MailFile));

const jsonOf = {
  standing: Schema.encodeEffect(Schema.fromJsonString(StoredStanding)),
  summary: Schema.encodeEffect(Schema.fromJsonString(MailRowSummary)),
  origin: Schema.encodeEffect(Schema.fromJsonString(MailOrigin)),
  envelope: Schema.encodeEffect(Schema.fromJsonString(MailEnvelope)),
  written: Schema.encodeEffect(Schema.fromJsonString(MailWritten)),
  scheduled: Schema.encodeEffect(Schema.fromJsonString(ScheduledReply)),
  agentMessage: Schema.encodeEffect(Schema.fromJsonString(MailAgentMessage)),
  userMessage: Schema.encodeEffect(Schema.fromJsonString(MailUserMessage)),
  arrival: Schema.encodeEffect(Schema.fromJsonString(MailArrival)),
  wait: Schema.encodeEffect(Schema.fromJsonString(MailWait)),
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
  readonly waitingReplyId?: MailMessageId;
}

interface MailRows {
  readonly mails: ReadonlyArray<MailSummary>;
  readonly closedRevision: number;
}

interface ClosedRows {
  readonly mails: ReadonlyArray<MailSummary>;
  readonly nextCursor: string | null;
}

type Changeable = Pick<
  MailRecord,
  "standing" | "queuedAt" | "opened" | "bundle" | "written" | "screenerThreadId" | "waitingReply"
>;

type AgentReply = MailSaid & {
  readonly id: MailMessageId;
  readonly at: IsoDateTime;
  readonly deliverAt?: IsoDateTime;
};

export type PendingNotice = typeof NoticeRow.Type;

interface EventDetail {
  readonly surface?: MailSurface;
  readonly messageId?: MailMessageId;
}

export class MailStore extends Context.Service<
  MailStore,
  MailDatabase &
    PolicyQuestionRows & {
      readonly changes: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
      readonly signal: Effect.Effect<void>;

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
        options?: { readonly announces: boolean },
      ) => Rows<MailRecord>;
      readonly event: (
        mailId: MailId,
        type: MailEventType,
        at: IsoDateTime,
        detail?: EventDetail,
      ) => Rows<void>;
      readonly wasOpened: (mailId: MailId) => Rows<boolean>;
      readonly inBundles: (bundleIds: ReadonlyArray<string>) => Rows<ReadonlyArray<MailId>>;

      readonly mailOfMessage: (id: MailMessageId) => Rows<MailId | null>;
      readonly scheduled: (mailId: MailId, id: MailMessageId) => Rows<ScheduledReply | null>;
      readonly postReply: (
        record: MailRecord,
        reply: AgentReply,
        now: IsoDateTime,
        options?: { readonly announces: boolean },
      ) => Rows<{
        readonly record: MailRecord;
        readonly seq: number;
        readonly disposition: MailReplyDisposition;
      }>;
      readonly deliverDueReply: (record: MailRecord, now: IsoDateTime) => Rows<MailRecord>;
      readonly addUserMessage: (
        record: MailRecord,
        message: MailUserMessage,
        deliverAfter: IsoDateTime,
      ) => Rows<MailRecord>;
      readonly markAnswered: (record: MailRecord, said: UserSaid) => Rows<MailRecord>;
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
      readonly recordWait: (messageId: MailMessageId, wait: MailWait | null) => Rows<void>;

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
      readonly closedPage: (input: {
        readonly cursor: string | undefined;
        readonly limit: number;
      }) => Rows<ClosedRows>;
      readonly icons: (
        iconIds: ReadonlyArray<string>,
      ) => Rows<Readonly<Record<string, MailProjectIcon>>>;

      readonly dueBy: (now: IsoDateTime) => Rows<ReadonlyArray<MailId>>;
      readonly nextWake: Rows<IsoDateTime | null>;
      readonly awaitingIntake: Rows<ReadonlyArray<MailId>>;
      readonly notices: Rows<ReadonlyArray<PendingNotice>>;
      readonly noticePending: (eventId: number) => Rows<boolean>;
      readonly noticeReached: (eventId: number, endpoint: string) => Rows<void>;
      readonly noticeSent: (eventId: number) => Rows<void>;
      readonly noticeGiven: (eventId: number) => Rows<void>;

      readonly answers: (
        asks: ReadonlyArray<MailAsk>,
        now: IsoDateTime,
        takesSignatures?: boolean,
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
      envelope_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_mail_series ON mailbox_mail (
      json_extract(envelope_json, '$.series'), json_extract(envelope_json, '$.draft.deliverAt')
    ) WHERE json_extract(envelope_json, '$.series') IS NOT NULL
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS mailbox_mail_state ON mailbox_mail (state, closed_at)`;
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
    CREATE TABLE IF NOT EXISTS mailbox_scheduled_reply (
      message_id TEXT PRIMARY KEY,
      mail_id TEXT NOT NULL,
      message_json TEXT NOT NULL,
      pending INTEGER NOT NULL DEFAULT 1
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS mailbox_one_scheduled_reply
    ON mailbox_scheduled_reply (mail_id) WHERE pending = 1
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_message_wait (
      message_id TEXT PRIMARY KEY,
      wait_json TEXT NOT NULL
    )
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

  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_notice (
      mail_id TEXT PRIMARY KEY,
      event_id INTEGER NOT NULL,
      queued_at TEXT NOT NULL,
      reached_json TEXT NOT NULL DEFAULT '[]',
      phase TEXT NOT NULL DEFAULT 'pending'
    )
  `;
  const noticeColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_notice)`;
  if (!noticeColumns.some(({ name }) => name === "phase")) {
    yield* sql`ALTER TABLE mailbox_notice ADD COLUMN phase TEXT NOT NULL DEFAULT 'pending'`;
  }

  const policyQuestions = yield* makePolicyQuestionRows(sql);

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
        standing_json AS "standing", visible AS "visible", arrived_at AS "arrivedAt",
        queued_at AS "queuedAt", opened AS "opened", origin_json AS "origin",
        envelope_json AS "envelope", summary_json AS "summary", written_json AS "written",
        screener_thread_id AS "screenerThreadId",
        (SELECT message_json FROM mailbox_scheduled_reply
          WHERE mail_id = ${mailId} AND pending = 1) AS "waitingReply"
      FROM mailbox_mail WHERE mail_id = ${mailId}
    `;
    if (row === undefined) return yield* new MailNotFoundError({ mailId });
    const { standing: stored, visible, summary, ...mail } = yield* decodeMailRow(row);
    const said = yield* sql`
      SELECT author AS "by", message_json AS "message", deliver_after AS "deliverAfter",
        json_extract(message_json, '$.submittedKind') AS "submittedKind",
        handed_out_at AS "handedOutAt", undone_at AS "undoneAt", arrival_json AS "arrival",
        (SELECT wait_json FROM mailbox_message_wait held
          WHERE held.message_id = mailbox_message.message_id) AS "wait"
      FROM mailbox_message WHERE mail_id = ${mailId} ORDER BY seq
    `.pipe(Effect.flatMap(decodeSaidRows));
    const policyAnswers = yield* policyQuestions.policyAnswersOf(mailId);
    const standing = settledAt(stored, now);
    const back = backSince(stored, standing);
    const record: MailRecord = {
      ...mail,
      ...(back === null ? {} : { queuedAt: back, opened: false }),
      stored,
      standing,
      visible: visible || (stored.state === "not_due" && standing.state !== "not_due"),
      bundle: summary.bundle ?? null,
      iconId: summary.iconId ?? null,
      policyQuestion: yield* policyQuestions.policyQuestionOf(mailId),
      said: said.map((each) =>
        each.by === "agent"
          ? each
          : { ...each, policyAnswer: policyAnswers.get(each.message.id) ?? null },
      ),
    };
    return record;
  });

  const persist = Effect.fn("MailStore.persist")(function* (
    record: MailRecord,
    change: Partial<Changeable>,
    now: IsoDateTime,
    { announces } = { announces: true },
  ) {
    const standing = change.standing ?? record.standing;
    const terminal =
      standing.state === "closed" &&
      (standing.outcome === "withdrawn" || standing.outcome === "returned");
    const waitingReply = terminal
      ? null
      : change.waitingReply === undefined
        ? record.waitingReply
        : change.waitingReply;
    const next: MailRecord = { ...record, ...change, waitingReply, revision: record.revision + 1 };
    if (waitingReply?.id !== record.waitingReply?.id) {
      if (record.waitingReply !== null) {
        const messageId = record.waitingReply.id;
        yield* sql`UPDATE mailbox_scheduled_reply SET pending = 0 WHERE message_id = ${messageId}`;
        if (record.said.at(-1)?.message.id !== messageId) {
          yield* event(record.id, "reply_cancelled", now, { messageId });
        }
      }
      if (waitingReply !== null) {
        yield* sql`
          INSERT INTO mailbox_scheduled_reply (mail_id, message_id, message_json)
          VALUES (${record.id}, ${waitingReply.id}, ${yield* jsonOf.scheduled(waitingReply)})
        `;
        yield* event(record.id, "reply_scheduled", now, { messageId: waitingReply.id });
      }
    }
    const wake = wakesAt(standing);
    const wakeAt =
      waitingReply !== null && (wake === null || waitingReply.deliverAt < wake)
        ? waitingReply.deliverAt
        : wake;
    if (record.stored.state === "not_due" && record.standing.state !== "not_due") {
      yield* event(record.id, "due", record.stored.deliverAt);
    }
    const closed = [record.stored, standing].some(({ state }) => state === "closed");
    yield* sql`
      UPDATE mailbox_mail SET
        revision = ${next.revision},
        state = ${standing.state},
        standing_json = ${yield* jsonOf.standing(standing)},
        visible = ${next.visible ? 1 : 0},
        wake_at = ${wakeAt},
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
    const isBack = standing.state === "open" && backSince(record.stored, record.standing) !== null;
    const isQueued =
      change.queuedAt !== undefined &&
      change.queuedAt !== null &&
      (next.queuedAt !== record.queuedAt ||
        (standing.state === "open" &&
          (record.standing.state === "closed" || record.standing.state === "held")));
    const waiting = waitingOnAgent(next) !== undefined;
    const canNotify = standing.state === "open" && !standing.broughtBack && !waiting;
    if (
      !announces ||
      change.opened === true ||
      waiting ||
      (record.stored.state === "open" && !canNotify)
    ) {
      yield* sql`UPDATE mailbox_notice SET phase = 'clear' WHERE mail_id = ${record.id}`;
    }
    if (announces && !waiting && (isBack || isQueued)) {
      yield* event(record.id, "queued", now);
      if (canNotify && !next.opened) {
        yield* sql`
          INSERT OR REPLACE INTO mailbox_notice (mail_id, event_id, queued_at)
          SELECT mail_id, event_id, at FROM mailbox_event
          WHERE mail_id = ${record.id} AND type = 'queued'
          ORDER BY event_id DESC LIMIT 1
        `;
      }
    }
    return { ...next, stored: standing };
  });

  const retireEarlier = Effect.fn("MailStore.retireEarlier")(function* (
    series: string,
    now: IsoDateTime,
  ) {
    const earlier = yield* sql<{ readonly id: string }>`
      SELECT mail_id AS id FROM mailbox_mail
      WHERE json_extract(envelope_json, '$.series') = ${series}
        AND state NOT IN ('closed', 'held')
        AND json_extract(envelope_json, '$.draft.deliverAt') < (
          SELECT MAX(json_extract(envelope_json, '$.draft.deliverAt')) FROM mailbox_mail
          WHERE json_extract(envelope_json, '$.series') = ${series}
            AND json_extract(envelope_json, '$.draft.deliverAt') <= ${now}
            AND json_extract(standing_json, '$.outcome') IS NOT 'withdrawn'
        )
    `;
    for (const { id } of earlier) {
      const record = yield* load(MailId.make(id), now).pipe(
        Effect.catchTags({ MailNotFoundError: () => Effect.succeed(null) }),
      );
      if (!record || record.said.some((entry) => entry.by === "user" && entry.undoneAt === null))
        continue;
      yield* persist(
        record,
        { standing: { state: "closed", outcome: "withdrawn", closedAt: now } },
        now,
      );
      yield* event(record.id, "withdrawn", now);
    }
  });

  const update: MailStore["Service"]["update"] = Effect.fn("MailStore.update")(
    function* (record, change, now, options) {
      const next = yield* persist(record, change, now, options);
      if (
        record.envelope.series &&
        record.stored.state === "not_due" &&
        record.standing.state !== "not_due"
      ) {
        yield* retireEarlier(record.envelope.series, now);
      }
      return next;
    },
  );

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

  const postReply: MailStore["Service"]["postReply"] = Effect.fn("MailStore.postReply")(
    function* (record, reply, now, options) {
      const standing = afterWriteBack(record.standing, reply);
      const { deliverAt, ...content } = reply;
      const seq = nextSeq(record);
      const message: MailAgentMessage = {
        ...content,
        at: deliverAt === undefined ? content.at : now,
        seq,
        by: "agent",
      };
      yield* insertMessage(record.id, message, yield* jsonOf.agentMessage(message), null);
      const said: AgentSaid = { by: "agent", message };
      const quiet = standing.state === "closed" || standing.state === "held";
      const broughtBack = options?.announces === false;
      const requeue =
        standing.state === "open" &&
        (record.standing.state !== "open" ||
          (!broughtBack &&
            record.stored.state !== "delayed" &&
            (deliverAt !== undefined || waitingOnAgent(record) !== undefined)));
      const updated = yield* update(
        { ...record, said: [...record.said, said] },
        {
          standing: requeue ? { ...standing, broughtBack } : standing,
          waitingReply: null,
          ...(quiet ? {} : { opened: false }),
          ...(requeue ? { queuedAt: now } : {}),
        },
        now,
        options,
      );
      yield* event(record.id, "written_back", now, { messageId: message.id });
      return { record: updated, seq, disposition: quiet ? "quiet" : standing.state };
    },
  );

  const deliverDueReply = Effect.fn("MailStore.deliverDueReply")(function* (
    record: MailRecord,
    now: IsoDateTime,
  ) {
    const reply = record.waitingReply;
    if (reply === null || reply.deliverAt > now) return record;
    return (yield* postReply(record, reply, now)).record;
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
    const said: AgentSaid = { by: "agent", message: first };
    const summary = rowSummaryOf({
      envelope,
      written: null,
      bundle: null,
      iconId,
      policyQuestion: null,
      waitingReply: null,
      said: [said],
    });
    yield* sql`
      INSERT INTO mailbox_mail (
        mail_id, key_hash, revision, state, standing_json, visible, wake_at, waits_for, sent_at,
        arrived_at, origin_json, summary_json, icon_id, envelope_json
      ) VALUES (
        ${envelope.id}, ${keyHash}, 1, ${standing.state}, ${yield* jsonOf.standing(standing)},
        ${standing.state === "not_due" ? 0 : 1}, ${wakesAt(standing)},
        ${incomingOf(standing)?.waitsFor ?? null}, ${sentAt}, ${now},
        ${yield* jsonOf.origin(origin)}, ${yield* jsonOf.summary(summary)}, ${iconId},
        ${yield* jsonOf.envelope(envelope)}
      )
    `;
    yield* insertMessage(envelope.id, first, yield* jsonOf.agentMessage(first), null);
    yield* event(envelope.id, "sent", sentAt);
    yield* event(envelope.id, "arrived", now);
    if (envelope.series && standing.state !== "not_due") {
      yield* retireEarlier(envelope.series, now);
    }
  });

  const listColumns = sql.literal(`
    mail_id AS "id", revision AS "revision", standing_json AS "standing",
    queued_at AS "queuedAt", closed_at AS "closedAt", opened AS "opened",
    origin_json AS "origin", sent_at AS "sentAt", summary_json AS "summary"
  `);
  const summariesOf = (rows: ReadonlyArray<typeof ListRow.Type>) =>
    rows.flatMap((row) => mailSummaryOf(row) ?? []);

  const mailIdsOf = (rows: ReadonlyArray<{ readonly mailId: string }>) =>
    rows.map(({ mailId }) => MailId.make(mailId));

  return MailStore.of({
    ...mailDatabase(sql, changes),
    ...policyQuestions,
    changes: PubSub.subscribe(changes),
    signal: PubSub.publish(changes, undefined).pipe(Effect.asVoid),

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
    inBundles: Effect.fn("MailStore.inBundles")(function* (bundleIds) {
      if (bundleIds.length === 0) return [];
      return mailIdsOf(
        yield* sql<{ readonly mailId: string }>`
          SELECT mail_id AS "mailId" FROM mailbox_mail
          WHERE json_extract(summary_json, '$.bundle.id') IN ${sql.in(bundleIds)}
            AND state != 'closed'
          ORDER BY arrived_at
        `,
      );
    }),

    mailOfMessage: Effect.fn("MailStore.mailOfMessage")(function* (id) {
      const rows = yield* sql<{ readonly mailId: string }>`
        SELECT mail_id AS "mailId" FROM mailbox_message WHERE message_id = ${id}
        UNION ALL
        SELECT mail_id AS "mailId" FROM mailbox_scheduled_reply WHERE message_id = ${id}
      `;
      return mailIdsOf(rows)[0] ?? null;
    }),
    postReply,
    deliverDueReply,
    scheduled: Effect.fn("MailStore.scheduled")(function* (mailId, id) {
      const [row] = yield* sql<{ readonly message: string }>`
        SELECT message_json AS "message" FROM mailbox_scheduled_reply
        WHERE message_id = ${id} AND mail_id = ${mailId}
      `;
      return row === undefined ? null : yield* decodeScheduled(row.message);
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
          policyAnswer: null,
          wait: null,
        };
        return { ...record, said: [...record.said, said] };
      },
    ),
    markAnswered: Effect.fn("MailStore.markAnswered")(function* (record, said) {
      const message: MailUserMessage = { ...said.message, kind: { is: "answer", by: "t3" } };
      yield* sql`
        UPDATE mailbox_message
        SET message_json = json_set(message_json,
          '$.submittedKind', json_extract(message_json, '$.kind'), '$.kind.is', 'answer')
        WHERE message_id = ${message.id}
      `;
      return {
        ...record,
        said: record.said.map((each) =>
          each === said ? { ...said, message, submittedKind: said.message.kind ?? null } : each,
        ),
      };
    }),
    markUndone: Effect.fn("MailStore.markUndone")(function* (record, messageId, now) {
      yield* sql`UPDATE mailbox_message SET undone_at = ${now} WHERE message_id = ${messageId}`;
      yield* policyQuestions.dropForPolicyAgent(messageId);
      return {
        ...record,
        said: record.said.map((said) =>
          said.by === "user" && said.message.id === messageId ? { ...said, undoneAt: now } : said,
        ),
      };
    }),
    recordWait: Effect.fn("MailStore.recordWait")(function* (messageId, wait) {
      if (wait === null) {
        yield* sql`DELETE FROM mailbox_message_wait WHERE message_id = ${messageId}`;
        return;
      }
      yield* sql`
        INSERT INTO mailbox_message_wait (message_id, wait_json)
        VALUES (${messageId}, ${yield* jsonOf.wait(wait)})
        ON CONFLICT (message_id) DO UPDATE SET wait_json = excluded.wait_json
      `;
    }),

    recordArrival: Effect.fn("MailStore.recordArrival")(function* (record, messageId, arrival) {
      yield* sql`
        UPDATE mailbox_message SET arrival_json = ${yield* jsonOf.arrival(arrival)}
        WHERE message_id = ${messageId}
      `;
      yield* sql`DELETE FROM mailbox_message_wait WHERE message_id = ${messageId}`;
      return {
        ...record,
        said: record.said.map((said) =>
          said.by === "user" && said.message.id === messageId
            ? { ...said, arrival, wait: null }
            : said,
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
        WHERE state IN ('incoming', 'open', 'delayed', 'held')
          OR (state = 'closed' AND visible = 1 AND mail_id IN
            (SELECT mail_id FROM mailbox_scheduled_reply WHERE pending = 1))
        ORDER BY COALESCE(queued_at, arrived_at) DESC
      `.pipe(Effect.flatMap(decodeListRows));
      const [closed] = yield* sql<{ readonly revision: number | null }>`
        SELECT MAX(closed_change) AS "revision" FROM mailbox_mail
      `;
      return { mails: summariesOf(rows), closedRevision: closed?.revision ?? 0 };
    }).pipe(Effect.withSpan("MailStore.inQueue")),
    closedPage: Effect.fn("MailStore.closedPage")(function* ({ cursor, limit }) {
      const [closedAt, mailId] = cursor?.split(" ") ?? [];
      const rows = yield* sql`
        SELECT ${listColumns} FROM mailbox_mail
        WHERE state = 'closed' AND visible = 1 AND ${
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
    notices: sql`
      SELECT event_id AS "eventId", mail_id AS "mailId", queued_at AS "queuedAt",
        reached_json AS "reached", phase
      FROM mailbox_notice WHERE phase != 'sent' ORDER BY event_id
    `.pipe(Effect.flatMap(decodeNoticeRows)),
    noticePending: Effect.fn("MailStore.noticePending")(function* (eventId) {
      const rows = yield* sql`
        SELECT 1 FROM mailbox_notice WHERE event_id = ${eventId} AND phase = 'pending'
      `;
      return rows.length > 0;
    }),
    noticeSent: Effect.fn("MailStore.noticeSent")(function* (eventId) {
      yield* sql`
        UPDATE mailbox_notice SET phase = 'sent'
        WHERE event_id = ${eventId} AND phase = 'pending'
      `;
    }),
    noticeReached: Effect.fn("MailStore.noticeReached")(function* (eventId, endpoint) {
      const [receipt] = yield* sql<{ readonly mailId: MailId; readonly count: number }>`
        UPDATE mailbox_notice SET reached_json = json_insert(reached_json, '$[#]', ${endpoint})
        WHERE event_id = ${eventId}
          AND NOT EXISTS (SELECT 1 FROM json_each(reached_json) WHERE value = ${endpoint})
        RETURNING mail_id AS "mailId", json_array_length(reached_json) AS count
      `;
      if (receipt?.count === 1)
        yield* event(receipt.mailId, "notified", DateTime.formatIso(yield* DateTime.now));
    }),
    noticeGiven: Effect.fn("MailStore.noticeGiven")(function* (eventId) {
      yield* sql`DELETE FROM mailbox_notice WHERE event_id = ${eventId}`;
    }),

    answers: Effect.fn("MailStore.answers")(function* (asks, now, takesSignatures) {
      const asked = yield* jsonOf.asks(asks);
      const mails = yield* sql`
        SELECT mail.mail_id AS "id", mail.key_hash AS "keyHash", mail.standing_json AS "standing",
          mail.written_json IS NOT NULL AS "summarized",
          json_extract(ask.value, '$.after') AS "after",
          json_extract(ask.value, '$.closedAt') AS "closedAt",
          json_extract(ask.value, '$.keyHash') AS "askedHash",
          CASE WHEN finished.pending = 1 THEN NULL ELSE json_extract(ask.value, '$.waitingReplyId') END AS "settledId",
          posted.seq AS "settledSeq",
          json_extract(posted.message_json, '$.at') AS "postedAt"
        FROM json_each(${asked}) ask
        JOIN mailbox_mail mail ON mail.mail_id = json_extract(ask.value, '$.mailId')
        LEFT JOIN mailbox_scheduled_reply finished ON finished.mail_id = mail.mail_id
          AND finished.message_id = json_extract(ask.value, '$.waitingReplyId')
        LEFT JOIN mailbox_message posted ON posted.message_id = finished.message_id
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
          said.deliver_after AS "deliverAfter",
          json_extract(policy.question_json, '$.id') AS "policyQuestionId"
        FROM json_each(${yield* jsonOf.asks(heard)}) ask
        JOIN mailbox_message said ON said.mail_id = json_extract(ask.value, '$.mailId')
          AND said.seq > json_extract(ask.value, '$.after')
        LEFT JOIN mailbox_policy_question policy ON policy.mail_id = said.mail_id
        WHERE said.author = 'user' AND said.undone_at IS NULL
        ORDER BY said.mail_id, said.seq
      `.pipe(Effect.flatMap(decodeNewMessageRows));
      const knownIds = new Set(known.map(({ id }) => id));
      return {
        notFound: [...new Set(asks.map(({ mailId }) => mailId))].filter((id) => !knownIds.has(id)),
        mails: known.flatMap(
          ({ id, standing, summarized, closedAt, settledId, settledSeq, postedAt }) => {
            const news = messages.filter(({ mailId }) => mailId === id);
            const held = news.findIndex(
              ({ deliverAfter, message }) =>
                deliverAfter > now || (takesSignatures !== true && message.signature !== undefined),
            );
            const ready = (held === -1 ? news : news.slice(0, held)).flatMap(
              ({ message, policyQuestionId }) => {
                const reply = replyForSender(message.reply, policyQuestionId);
                if (reply === null) return [];
                const { policySignature: _, ...forSender } = message;
                return [{ ...forSender, reply }];
              },
            );
            const closing = closingKnownToSender(settledAt(standing, now));
            return settledId !== null ||
              ready.length > 0 ||
              (closing?.closedAt ?? null) !== closedAt
              ? [
                  {
                    mailId: id,
                    messages: ready,
                    closing,
                    ...(settledId === null
                      ? {}
                      : {
                          settledReply: {
                            id: settledId,
                            seq: settledSeq,
                            ...(postedAt === null ? {} : { postedAt }),
                          },
                        }),
                    ...(summarized ? { summarized: true } : {}),
                  },
                ]
              : [];
          },
        ),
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
