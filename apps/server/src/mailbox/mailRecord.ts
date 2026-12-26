import {
  type IsoDateTime,
  type MailAgentMessage,
  mailAnsweredQuestions,
  type MailArrival,
  mailAsks,
  MailBundle,
  type MailDetail,
  type MailEnvelope,
  MailEscalation,
  type MailFile,
  type MailFileState,
  type MailId,
  MailKind,
  MailMessageId,
  type MailMessageView,
  mailOpenAsks,
  type MailOrigin,
  type MailReply,
  type MailReplyDraft,
  MailScope,
  type MailSummary,
  MailThreadRef,
  type MailUserMessage,
  type MailWritten,
  NonNegativeInt,
  type ThreadId,
  withoutPrediction,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { mailClosingOf, mailStatusOf, type StoredStanding } from "./mailStanding.ts";

export interface AgentSaid {
  readonly by: "agent";
  readonly message: MailAgentMessage;
}

export interface UserSaid {
  readonly by: "user";
  readonly message: MailUserMessage;
  readonly deliverAfter: IsoDateTime;
  readonly handedOutAt: IsoDateTime | null;
  readonly undoneAt: IsoDateTime | null;
  readonly arrival: MailArrival | null;
}

export type Said = AgentSaid | UserSaid;

export interface MailRecord {
  readonly id: MailId;
  readonly keyHash: string;
  readonly revision: number;
  readonly scope: MailScope;
  readonly rootThread: MailThreadRef | null;
  readonly escalation: MailEscalation | null;
  readonly stored: StoredStanding;
  readonly standing: StoredStanding;
  readonly visible: boolean;
  readonly arrivedAt: IsoDateTime;
  readonly queuedAt: IsoDateTime | null;
  readonly opened: boolean;
  readonly origin: MailOrigin;
  readonly envelope: MailEnvelope;
  readonly iconId: string | null;
  readonly bundle: MailBundle | null;
  readonly written: MailWritten | null;
  readonly screenerThreadId: ThreadId | null;
  readonly said: ReadonlyArray<Said>;
}

export const MailRowSummary = Schema.Struct({
  kind: MailKind,
  scope: Schema.optionalKey(MailScope),
  rootThread: Schema.optionalKey(MailThreadRef),
  escalation: Schema.optionalKey(MailEscalation),
  title: Schema.String,
  questionCount: NonNegativeInt,
  fileCount: NonNegativeInt,
  risk: Schema.optionalKey(Schema.String),
  amount: Schema.optionalKey(Schema.String),
  bundle: Schema.optionalKey(MailBundle),
  iconId: Schema.optionalKey(Schema.String),
});

export const firstMessageOf = ({ id, sentAt, draft, files }: MailEnvelope): MailAgentMessage => {
  const { body, questions, combined, actions, panel, documents, cards } = draft;
  return {
    id: MailMessageId.make(id),
    seq: 1,
    at: sentAt,
    by: "agent",
    body,
    questions,
    files,
    ...(combined === undefined ? {} : { combined }),
    ...(actions === undefined ? {} : { actions }),
    ...(panel === undefined ? {} : { panel }),
    ...(documents === undefined ? {} : { documents }),
    ...(cards === undefined ? {} : { cards }),
  };
};

export const standsStill = (said: Said) => said.by === "agent" || said.undoneAt === null;

export const messagesOf = ({ said }: Pick<MailRecord, "said">) =>
  said.filter(standsStill).map(({ message }) => message);

export const agentMessagesOf = ({ said }: Pick<MailRecord, "said">) =>
  said.flatMap((each) => (each.by === "agent" ? [each.message] : []));

export const newestAgentSeq = (record: Pick<MailRecord, "said">) =>
  Math.max(...agentMessagesOf(record).map(({ seq }) => seq));

export const nextSeq = ({ said }: Pick<MailRecord, "said">) =>
  Math.max(...said.map(({ message }) => message.seq)) + 1;

export const userSaidWith = ({ said }: Pick<MailRecord, "said">, id: MailMessageId) =>
  said.find((each): each is UserSaid => each.by === "user" && each.message.id === id);

export const isPastUndo = (said: UserSaid, now: IsoDateTime) =>
  said.handedOutAt !== null || said.deliverAfter <= now;

export const draftWithoutClick = (
  { text, answers, comments, files }: MailReply,
  savedAt: IsoDateTime,
): MailReplyDraft | null => {
  const hasSomething =
    text.trim() !== "" ||
    Object.keys(answers).length > 0 ||
    comments.length > 0 ||
    files.length > 0;
  return hasSomething ? { reply: { text, answers, comments, files }, savedAt } : null;
};

export const rowSummaryOf = (
  record: Pick<
    MailRecord,
    "envelope" | "scope" | "rootThread" | "escalation" | "written" | "bundle" | "iconId" | "said"
  >,
): typeof MailRowSummary.Type => {
  const { kind, title, risk, amount } = record.envelope.draft;
  return {
    kind,
    scope: record.scope,
    ...(record.rootThread === null ? {} : { rootThread: record.rootThread }),
    ...(record.escalation === null ? {} : { escalation: record.escalation }),
    title: record.written?.title ?? title,
    questionCount: mailOpenAsks(messagesOf(record)).questions.length,
    fileCount: agentMessagesOf(record).reduce((count, { files }) => {
      const phoneVersions = new Set(files.map(({ mobile }) => mobile));
      return count + files.filter(({ name }) => !phoneVersions.has(name)).length;
    }, 0),
    ...(risk === undefined ? {} : { risk }),
    ...(amount === undefined ? {} : { amount }),
    ...(record.bundle === null ? {} : { bundle: record.bundle }),
    ...(record.iconId === null ? {} : { iconId: record.iconId }),
  };
};

export const mailSummaryOf = ({
  id,
  revision,
  scope,
  rootThread,
  escalation,
  standing,
  queuedAt,
  opened,
  origin,
  sentAt,
  summary,
}: Pick<
  MailRecord,
  | "id"
  | "revision"
  | "scope"
  | "rootThread"
  | "escalation"
  | "standing"
  | "queuedAt"
  | "opened"
  | "origin"
> & {
  readonly sentAt: IsoDateTime;
  readonly summary: typeof MailRowSummary.Type;
}): MailSummary | null => {
  const status = mailStatusOf(standing);
  if (status === null) return null;
  return {
    id,
    revision,
    origin,
    sentAt,
    opened,
    ...summary,
    scope,
    ...(rootThread === null ? {} : { rootThread }),
    ...(escalation === null ? {} : { escalation }),
    status,
    ...(queuedAt === null ? {} : { queuedAt }),
  };
};

const messageViewOf =
  (now: IsoDateTime, stateOf: (file: MailFile) => MailFileState) =>
  (said: Said): MailMessageView => {
    if (said.by === "agent") {
      const { questions, files, ...message } = said.message;
      return {
        ...message,
        ...(questions === undefined ? {} : { questions: questions.map(withoutPrediction) }),
        files: files.map((file) => ({ ...file, state: stateOf(file) })),
      };
    }
    return {
      ...said.message,
      ...(isPastUndo(said, now) ? {} : { undoUntil: said.deliverAfter }),
      delivery: said.arrival ?? { reached: "not_yet" },
    };
  };

const predictionsOf = (record: MailRecord, now: IsoDateTime): MailDetail["predictions"] => {
  const revealed = mailAnsweredQuestions(
    record.said.flatMap((said) =>
      said.by === "user" && standsStill(said) && isPastUndo(said, now) ? [said.message] : [],
    ),
  );
  const asked = agentMessagesOf(record).flatMap(({ questions = [] }) => questions);
  return Object.fromEntries(
    asked.flatMap(({ id, predicted }) =>
      predicted !== undefined && revealed.has(id) ? [[id, predicted]] : [],
    ),
  );
};

export const mailDetailOf = (
  record: MailRecord,
  {
    now,
    draft,
    stateOf,
  }: {
    readonly now: IsoDateTime;
    readonly draft: MailReplyDraft | null;
    readonly stateOf: (file: MailFile) => MailFileState;
  },
): MailDetail | null => {
  const { envelope, written, standing } = record;
  const summary = mailSummaryOf({
    ...record,
    sentAt: envelope.sentAt,
    summary: rowSummaryOf(record),
  });
  const [first, ...later] = record.said.filter(standsStill).map(messageViewOf(now, stateOf));
  if (summary === null || first === undefined) return null;
  const { iconId: _, ...shown } = summary;
  const { title, about = [], userAskedIn } = envelope.draft;
  const asks = mailAsks(agentMessagesOf(record));
  const panel = agentMessagesOf(record).findLast((said) => said.panel !== undefined);
  const icon = envelope.from.project?.icon;
  return {
    ...shown,
    ...(icon === undefined ? {} : { icon }),
    originalTitle: title,
    written,
    questions: asks.questions.map(withoutPrediction),
    combined: asks.combined,
    actions: asks.actions,
    panel: panel?.panel ? { ...panel.panel, seq: panel.seq } : null,
    predictions: predictionsOf(record, now),
    draft,
    messages: [first, ...later],
    about,
    ...(userAskedIn === undefined ? {} : { userAskedIn }),
    closing: mailClosingOf(standing),
  };
};
