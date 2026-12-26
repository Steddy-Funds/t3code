import {
  type IsoDateTime,
  MailId,
  MailMessageId,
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
  readonly dropForPolicyAgent: (messageId: MailMessageId) => Rows<void>;
  readonly waitingForPolicyAgent: (
    now: IsoDateTime,
  ) => Rows<{ readonly ready: ReadonlyArray<MailId>; readonly nextAt: IsoDateTime | null }>;
  readonly nextForPolicyAgent: (
    mailId: MailId,
    now: IsoDateTime,
  ) => Rows<AnswerForPolicyAgent | null>;
  readonly policyAgentRefused: (messageId: MailMessageId) => Rows<void>;
  readonly policyAgentHasIt: (messageId: MailMessageId, now: IsoDateTime) => Rows<void>;
}

const Question = Schema.fromJsonString(OpenMailQuestion);
const decodeQuestion = Schema.decodeUnknownEffect(Question);
const encodeQuestion = Schema.encodeEffect(Question);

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
    CREATE TABLE IF NOT EXISTS mailbox_policy_answer (
      message_id TEXT PRIMARY KEY,
      mail_id TEXT NOT NULL,
      deliver_after TEXT NOT NULL,
      refusals INTEGER NOT NULL DEFAULT 0,
      arrived_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mailbox_policy_answer_waiting
    ON mailbox_policy_answer (deliver_after) WHERE arrived_at IS NULL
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
          INSERT INTO mailbox_policy_answer (message_id, mail_id, deliver_after)
          VALUES (${messageId}, ${mailId}, ${deliverAfter})
        `;
      },
    ),
    dropForPolicyAgent: Effect.fn("MailStore.dropForPolicyAgent")(function* (messageId) {
      yield* sql`DELETE FROM mailbox_policy_answer WHERE message_id = ${messageId}`;
    }),
    waitingForPolicyAgent: Effect.fn("MailStore.waitingForPolicyAgent")(function* (now) {
      const ready = yield* sql<{ readonly mailId: string }>`
        SELECT mail_id AS "mailId" FROM mailbox_policy_answer
        WHERE arrived_at IS NULL AND deliver_after <= ${now}
        GROUP BY mail_id ORDER BY MIN(deliver_after)
      `;
      const [next] = yield* sql<{ readonly at: string | null }>`
        SELECT MIN(deliver_after) AS "at" FROM mailbox_policy_answer
        WHERE arrived_at IS NULL AND deliver_after > ${now}
      `;
      return { ready: ready.map(({ mailId }) => MailId.make(mailId)), nextAt: next?.at ?? null };
    }),
    nextForPolicyAgent: Effect.fn("MailStore.nextForPolicyAgent")(function* (mailId, now) {
      const [row] = yield* sql<{ readonly messageId: string; readonly refusals: number }>`
        SELECT waiting.message_id AS "messageId", waiting.refusals AS "refusals"
        FROM mailbox_policy_answer waiting
        JOIN mailbox_message said ON said.message_id = waiting.message_id
        WHERE waiting.mail_id = ${mailId} AND waiting.arrived_at IS NULL
          AND waiting.deliver_after <= ${now}
        ORDER BY said.seq LIMIT 1
      `;
      return row === undefined
        ? null
        : { messageId: MailMessageId.make(row.messageId), refusals: row.refusals };
    }),
    policyAgentRefused: Effect.fn("MailStore.policyAgentRefused")(function* (messageId) {
      yield* sql`
        UPDATE mailbox_policy_answer SET refusals = refusals + 1 WHERE message_id = ${messageId}
      `;
    }),
    policyAgentHasIt: Effect.fn("MailStore.policyAgentHasIt")(function* (messageId, now) {
      yield* sql`
        UPDATE mailbox_policy_answer SET arrived_at = ${now} WHERE message_id = ${messageId}
      `;
    }),
  };
  return rows;
});
