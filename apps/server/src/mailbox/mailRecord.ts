import {
  IsoDateTime,
  type MailAgentMessage,
  mailAnsweredQuestions,
  type MailArrival,
  mailAsks,
  MailBundle,
  type MailCards,
  type MailDelivery,
  type MailDetail,
  type MailEnvelope,
  type MailFile,
  type MailFileState,
  type MailId,
  mailIsMoney,
  MailKind,
  MailMessageId,
  type MailMessageView,
  mailOpenAsks,
  type MailOrigin,
  type MailReply,
  type MailReplyDraft,
  type MailReplyKind,
  MailSaid,
  type MailSummary,
  MailWaitingReply,
  type MailUserMessage,
  type MailWait,
  type MailWritten,
  NonNegativeInt,
  type OpenMailQuestion,
  type ThreadId,
  withoutPrediction,
} from "@t3tools/contracts";
import { replyForSender, saysNothing } from "@t3tools/shared/mailReplySignedText";
import * as Schema from "effect/Schema";

import {
  mailClosingOf,
  mailStatusOf,
  returnedWithOf,
  type StoredStanding,
  withIncoming,
} from "./mailStanding.ts";

export interface AgentSaid {
  readonly by: "agent";
  readonly message: MailAgentMessage;
}

export interface UserSaid {
  readonly by: "user";
  readonly message: MailUserMessage;
  readonly submittedKind?: MailReplyKind | null;
  readonly submittedBasedOn?: { readonly value: IsoDateTime | null } | null;
  readonly deliverAfter: IsoDateTime;
  readonly handedOutAt: IsoDateTime | null;
  readonly undoneAt: IsoDateTime | null;
  readonly arrival: MailArrival | null;
  readonly policyAnswer: MailDelivery | null;
  readonly wait: MailWait | null;
}

export const deliveryOf = ({ arrival, wait }: Pick<UserSaid, "arrival" | "wait">): MailDelivery =>
  arrival ?? { reached: "not_yet", ...(wait === null ? {} : { waits: wait }) };

export type Said = AgentSaid | UserSaid;

export interface PolicyQuestion {
  readonly question: OpenMailQuestion;
  readonly askedBy: ThreadId;
}

export const ScheduledReply = Schema.Struct({
  ...MailSaid.fields,
  ...MailWaitingReply.fields,
  at: IsoDateTime,
});
export type ScheduledReply = typeof ScheduledReply.Type;

export interface MailRecord {
  readonly waitingReply: ScheduledReply | null;
  readonly id: MailId;
  readonly keyHash: string;
  readonly revision: number;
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
  readonly policyQuestion: PolicyQuestion | null;
  readonly said: ReadonlyArray<Said>;
}

export const senderKindOf = ({ envelope, origin }: MailRecord) => {
  const claimed = envelope.from.origin;
  return claimed === "t3" && origin.arrivedOver.via === "link" ? "internal" : claimed;
};

const queueTimeOf = ({ arrivedAt, envelope }: MailRecord, now: IsoDateTime) => {
  const { deliverAt } = envelope.draft;
  return deliverAt !== undefined && deliverAt > arrivedAt ? deliverAt : now;
};

export const admitted = (record: MailRecord, now: IsoDateTime) => ({
  standing: withIncoming(record.standing, { state: "open" }),
  queuedAt: record.queuedAt ?? queueTimeOf(record, now),
});

export const MailRowSummary = Schema.Struct({
  waitingReply: Schema.optionalKey(MailWaitingReply),
  waitingOnAgent: Schema.optionalKey(IsoDateTime),
  kind: MailKind,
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

export const cardPageNames = (cards: MailCards | undefined): ReadonlySet<string> =>
  new Set(
    Object.values(cards ?? {}).flatMap(({ preview, full }) => [
      ...(preview.show === "drawing" ? [preview.html] : []),
      ...(full.preset === "html" ? [full.file] : []),
    ]),
  );

export const agentPagesOf = ({
  files,
  cards,
}: Pick<MailAgentMessage, "files" | "cards">): ReadonlyArray<MailFile> => {
  const shownByCards = cardPageNames(cards);
  return files.filter(
    ({ name, page, mimeType }) =>
      mimeType === "text/html" && (page !== undefined || shownByCards.has(name)),
  );
};

export const agentPanelsOf = (
  message: Pick<MailAgentMessage, "files" | "cards" | "panel">,
): ReadonlyArray<MailFile> =>
  agentPagesOf(message).filter(({ name }) => name === message.panel?.page.file);

export const asTheUserSeesIt = <Mail extends Pick<MailRecord, "said" | "policyQuestion">>(
  mail: Mail,
): Mail => {
  if (mail.policyQuestion === null) return mail;
  const { question } = mail.policyQuestion;
  const answered = mail.said.findIndex(
    (each) =>
      each.by === "user" &&
      standsStill(each) &&
      Object.hasOwn(each.message.reply.answers, question.id),
  );
  const said = mail.said.map((each, index) => {
    if (each.by === "user" || (answered !== -1 && index > answered)) return each;
    const { questions } = each.message;
    if (index > 0 && questions === undefined) return each;
    return { ...each, message: { ...each.message, questions: [...(questions ?? []), question] } };
  });
  return { ...mail, said };
};

export const newestAgentSeq = (record: Pick<MailRecord, "said">) =>
  Math.max(...agentMessagesOf(record).map(({ seq }) => seq));

export const nextSeq = ({ said }: Pick<MailRecord, "said">) =>
  Math.max(...said.map(({ message }) => message.seq)) + 1;

export const userSaidWith = ({ said }: Pick<MailRecord, "said">, id: MailMessageId) =>
  said.find((each): each is UserSaid => each.by === "user" && each.message.id === id);

export const isPastUndo = (said: UserSaid, now: IsoDateTime) =>
  said.handedOutAt !== null || said.deliverAfter <= now;

export const waitingOnAgent = ({
  said,
  policyQuestion,
}: Pick<MailRecord, "said" | "policyQuestion">) => {
  const last = said.findLast(
    (each) =>
      each.by === "agent" ||
      (each.undoneAt === null &&
        replyForSender(each.message.reply, policyQuestion?.question.id ?? null) !== null),
  );
  return last?.by === "user" &&
    last.message.kind?.is === "chat" &&
    last.message.bundle === undefined &&
    last.wait?.reason !== "signed_only" &&
    !(last.arrival?.reached === "nobody" && last.arrival.reason === "thread_deleted") &&
    last.arrival?.reached !== "moved_thread"
    ? last.message.at
    : undefined;
};

export const mayShareRow = (record: MailRecord) =>
  !mailIsMoney(record.envelope.draft) &&
  senderKindOf(record) !== "t3" &&
  waitingOnAgent(record) === undefined;

export const draftWithoutClick = (
  reply: MailReply,
  savedAt: IsoDateTime,
): MailReplyDraft | null => {
  const { text, answers, comments, files } = reply;
  return saysNothing(reply) ? null : { reply: { text, answers, comments, files }, savedAt };
};

export const rowSummaryOf = (
  record: Pick<
    MailRecord,
    "envelope" | "written" | "bundle" | "iconId" | "said" | "policyQuestion" | "waitingReply"
  >,
): typeof MailRowSummary.Type => {
  const { kind, title, risk, amount } = record.envelope.draft;
  const waitingSince = waitingOnAgent(record);
  return {
    kind,
    ...(waitingSince === undefined ? {} : { waitingOnAgent: waitingSince }),
    ...(record.waitingReply === null
      ? {}
      : { waitingReply: { id: record.waitingReply.id, deliverAt: record.waitingReply.deliverAt } }),
    title: record.written?.title ?? title,
    questionCount: mailOpenAsks(messagesOf(asTheUserSeesIt(record))).questions.length,
    fileCount: agentMessagesOf(record).reduce((count, { files, panel }) => {
      const phoneVersions = new Set(files.map(({ mobile }) => mobile));
      return (
        count +
        files.filter(
          ({ name, page }) =>
            !(name === panel?.page.file && page !== undefined) && !phoneVersions.has(name),
        ).length
      );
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
  standing,
  queuedAt,
  opened,
  origin,
  sentAt,
  summary: { waitingOnAgent, ...summary },
}: Pick<MailRecord, "id" | "revision" | "standing" | "queuedAt" | "opened" | "origin"> & {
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
    status:
      status.state === "open" && waitingOnAgent !== undefined
        ? { ...status, waitingOnAgent }
        : status,
    ...(standing.state === "open" && standing.broughtBack ? { broughtBack: true } : {}),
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
      delivery: deliveryOf(said),
      ...(said.policyAnswer === null ? {} : { policyAnswer: said.policyAnswer }),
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
  stored: MailRecord,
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
  const record = asTheUserSeesIt(stored);
  const { envelope, written, standing } = record;
  const summary = mailSummaryOf({
    ...record,
    sentAt: envelope.sentAt,
    summary: rowSummaryOf(stored),
  });
  const [first, ...later] = record.said.filter(standsStill).map(messageViewOf(now, stateOf));
  if (summary === null || first === undefined) return null;
  const { iconId: _, ...shown } = summary;
  const { title, about = [], userAskedIn } = envelope.draft;
  const asks = mailAsks(agentMessagesOf(record));
  const panel = agentMessagesOf(record).findLast((said) => said.panel !== undefined);
  const icon = envelope.from.project?.icon;
  const returnedWith = returnedWithOf(standing);
  return {
    ...shown,
    supportsReplyKind: true,
    ...(icon === undefined ? {} : { icon }),
    originalTitle: title,
    ...(record.policyQuestion === null
      ? {}
      : {
          policyTarget: {
            threadId: record.policyQuestion.askedBy,
            questionId: record.policyQuestion.question.id,
          },
        }),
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
    ...(returnedWith === undefined ? {} : { returnedWith }),
  };
};
