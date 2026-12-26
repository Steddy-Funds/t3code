import {
  type IsoDateTime,
  MailArrival,
  type MailDelivery,
  MailId,
  MailMessageId,
  MailWait,
  OpenMailQuestion,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { Rows } from "./mailDatabase.ts";
import type { PolicyQuestion } from "./mailRecord.ts";

export interface AnswerForPolicyAgent {
  readonly messageId: MailMessageId;
  readonly refusals: number;
}

export interface PolicyQuestionRows {
  readonly askForPolicyAgent: (mailId: MailId, asked: PolicyQuestion) => Rows<void>;
  readonly policyQuestionOf: (mailId: MailId) => Rows<PolicyQuestion | null>;
  readonly holdForPolicyAgent: (
    mailId: MailId,
    messageId: MailMessageId,
    deliverAfter: IsoDateTime,
  ) => Rows<void>;
  readonly policyAnswersOf: (mailId: MailId) => Rows<ReadonlyMap<MailMessageId, MailDelivery>>;
  readonly dropForPolicyAgent: (messageId: MailMessageId) => Rows<void>;
  readonly waitingForPolicyAgent: (
    now: IsoDateTime,
  ) => Rows<{ readonly ready: ReadonlyArray<MailId>; readonly nextAt: IsoDateTime | null }>;
  readonly nextForPolicyAgent: (
    mailId: MailId,
    now: IsoDateTime,
  ) => Rows<AnswerForPolicyAgent | null>;
  readonly policyAgentRefused: (messageId: MailMessageId) => Rows<void>;
  readonly policyAgentWaits: (messageId: MailMessageId, wait: MailWait | null) => Rows<void>;
  readonly policyAgentHasIt: (messageId: MailMessageId, arrival: MailArrival) => Rows<void>;
}

const Question = Schema.fromJsonString(OpenMailQuestion);
const decodeQuestion = Schema.decodeUnknownEffect(Question);
const encodeQuestion = Schema.encodeEffect(Question);
const Arrival = Schema.fromJsonString(MailArrival);
const decodeArrival = Schema.decodeUnknownEffect(Arrival);
const encodeArrival = Schema.encodeEffect(Arrival);
const Wait = Schema.fromJsonString(MailWait);
const decodeWait = Schema.decodeUnknownEffect(Wait);
const encodeWait = Schema.encodeEffect(Wait);

export const makePolicyQuestionRows = Effect.fn("policyQuestionRows.make")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_policy_question (
      mail_id TEXT PRIMARY KEY,
      question_json TEXT NOT NULL,
      asked_by TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_policy_reply (
      message_id TEXT PRIMARY KEY,
      mail_id TEXT NOT NULL,
      deliver_after TEXT NOT NULL,
      refusals INTEGER NOT NULL DEFAULT 0,
      arrival_json TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mailbox_policy_reply_wait (
      message_id TEXT PRIMARY KEY,
      wait_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_policy_reply_waiting
    ON mailbox_policy_reply (deliver_after) WHERE arrival_json IS NULL
  `;

  const rows: PolicyQuestionRows = {
    askForPolicyAgent: Effect.fn("MailStore.askForPolicyAgent")(function* (
      mailId,
      { question, askedBy },
    ) {
      yield* sql`
        INSERT INTO mailbox_policy_question (mail_id, question_json, asked_by)
        VALUES (${mailId}, ${yield* encodeQuestion(question)}, ${askedBy})
      `;
    }),
    policyQuestionOf: Effect.fn("MailStore.policyQuestionOf")(function* (mailId) {
      const [row] = yield* sql<{ readonly question: string; readonly askedBy: string }>`
        SELECT question_json AS "question", asked_by AS "askedBy"
        FROM mailbox_policy_question WHERE mail_id = ${mailId}
      `;
      return row === undefined
        ? null
        : { question: yield* decodeQuestion(row.question), askedBy: ThreadId.make(row.askedBy) };
    }),
    holdForPolicyAgent: Effect.fn("MailStore.holdForPolicyAgent")(
      function* (mailId, messageId, deliverAfter) {
        yield* sql`
          INSERT INTO mailbox_policy_reply (message_id, mail_id, deliver_after)
          VALUES (${messageId}, ${mailId}, ${deliverAfter})
        `;
      },
    ),
    policyAnswersOf: Effect.fn("MailStore.policyAnswersOf")(function* (mailId) {
      const rows = yield* sql<{
        readonly messageId: string;
        readonly arrival: string | null;
        readonly wait: string | null;
      }>`
        SELECT answer.message_id AS "messageId", answer.arrival_json AS "arrival",
          held.wait_json AS "wait"
        FROM mailbox_policy_reply answer
        LEFT JOIN mailbox_policy_reply_wait held ON held.message_id = answer.message_id
        WHERE answer.mail_id = ${mailId}
      `;
      const answers = yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* ({ messageId, arrival, wait }) {
          const waiting: MailDelivery = {
            reached: "not_yet",
            ...(wait === null ? {} : { waits: yield* decodeWait(wait) }),
          };
          const delivery = arrival === null ? waiting : yield* decodeArrival(arrival);
          return [MailMessageId.make(messageId), delivery] as const;
        }),
      );
      return new Map(answers);
    }),
    dropForPolicyAgent: Effect.fn("MailStore.dropForPolicyAgent")(function* (messageId) {
      yield* sql`DELETE FROM mailbox_policy_reply WHERE message_id = ${messageId}`;
      yield* sql`DELETE FROM mailbox_policy_reply_wait WHERE message_id = ${messageId}`;
    }),
    waitingForPolicyAgent: Effect.fn("MailStore.waitingForPolicyAgent")(function* (now) {
      const ready = yield* sql<{ readonly mailId: string }>`
        SELECT mail_id AS "mailId" FROM mailbox_policy_reply
        WHERE arrival_json IS NULL AND deliver_after <= ${now}
        GROUP BY mail_id ORDER BY MIN(deliver_after)
      `;
      const [next] = yield* sql<{ readonly at: string | null }>`
        SELECT MIN(deliver_after) AS "at" FROM mailbox_policy_reply
        WHERE arrival_json IS NULL AND deliver_after > ${now}
      `;
      return { ready: ready.map(({ mailId }) => MailId.make(mailId)), nextAt: next?.at ?? null };
    }),
    nextForPolicyAgent: Effect.fn("MailStore.nextForPolicyAgent")(function* (mailId, now) {
      const [row] = yield* sql<{ readonly messageId: string; readonly refusals: number }>`
        SELECT waiting.message_id AS "messageId", waiting.refusals AS "refusals"
        FROM mailbox_policy_reply waiting
        JOIN mailbox_message said ON said.message_id = waiting.message_id
        WHERE waiting.mail_id = ${mailId} AND waiting.arrival_json IS NULL
          AND waiting.deliver_after <= ${now}
        ORDER BY said.seq LIMIT 1
      `;
      return row === undefined
        ? null
        : { messageId: MailMessageId.make(row.messageId), refusals: row.refusals };
    }),
    policyAgentRefused: Effect.fn("MailStore.policyAgentRefused")(function* (messageId) {
      yield* sql`
        UPDATE mailbox_policy_reply SET refusals = refusals + 1 WHERE message_id = ${messageId}
      `;
    }),
    policyAgentWaits: Effect.fn("MailStore.policyAgentWaits")(function* (messageId, wait) {
      if (wait === null) {
        yield* sql`DELETE FROM mailbox_policy_reply_wait WHERE message_id = ${messageId}`;
        return;
      }
      yield* sql`
        INSERT INTO mailbox_policy_reply_wait (message_id, wait_json)
        VALUES (${messageId}, ${yield* encodeWait(wait)})
        ON CONFLICT (message_id) DO UPDATE SET wait_json = excluded.wait_json
      `;
    }),
    policyAgentHasIt: Effect.fn("MailStore.policyAgentHasIt")(function* (messageId, arrival) {
      yield* sql`
        UPDATE mailbox_policy_reply SET arrival_json = ${yield* encodeArrival(arrival)}
        WHERE message_id = ${messageId}
      `;
      yield* sql`DELETE FROM mailbox_policy_reply_wait WHERE message_id = ${messageId}`;
    }),
  };
  return rows;
});
