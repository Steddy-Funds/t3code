import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  MailFileHash,
  MailId,
  MailMessageId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";
import { ComposerAction } from "./composerAction.ts";
import { ComposerPanel, ComposerPanelInput } from "./composerPanel.ts";
import { ScopedThreadRef } from "./environment.ts";
import {
  linkedMailCardIds,
  MailCardId,
  mailCardFiles,
  mailCardOf,
  MailCards,
  MailDocument,
} from "./mailCard.ts";
import {
  isMarkdownDocumentName,
  MailDraftFile,
  mailDraftFileName,
  MailFile,
  MailFileName,
  MailFileReference,
} from "./mailFile.ts";
import {
  type MailAnswer,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  MAIL_REPLY_MAX_FILES,
  type MailComment,
  MailQuestionId,
  MailReply,
  MailReplyDraft,
} from "./mailReply.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";
import { ProjectIconOverride } from "./project.ts";
import { SignedMessageSubmission, SignedOnlyRejection } from "./signedMessage.ts";

const MAIL_BODY_MAX_CHARS = 200_000;
export const MAIL_ICON_MAX_BYTES = 32 * 1024;
export const MAIL_ANSWERS_WAIT_MAX_SECONDS = 25;
const MAIL_TITLE_MAX_CHARS = 300;
const MAIL_ACTION_LABEL_MAX_CHARS = 120;
const MAIL_ACTION_SAYS_MAX_CHARS = 2_000;
export const MAIL_BATCH_MAX = 100;
const MAIL_ANSWERS_ASK_MAX = 500;

const ShortText = TrimmedNonEmptyString.check(Schema.isMaxLength(MAIL_TITLE_MAX_CHARS));
const MailBody = Schema.String.check(Schema.isMaxLength(MAIL_BODY_MAX_CHARS));

export const MailKind = Schema.Literals([
  "decision",
  "money",
  "gallery",
  "went_wrong",
  "reminder",
  "today",
  "update",
]);
export type MailKind = typeof MailKind.Type;

export const MailSurface = Schema.Literals(["web", "desktop", "mobile"]);
export type MailSurface = typeof MailSurface.Type;

const MailChoice = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

const { description: optionDescription, ...optionFields } =
  OrchestrationV2UserInputQuestion.fields.options.value.fields;

export const MailQuestionLogoDomain = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i, {
    expected: "a domain, such as example.com",
  }),
);
export type MailQuestionLogoDomain = typeof MailQuestionLogoDomain.Type;

const MailQuestionIcon = Schema.Union([
  Schema.Struct({ logo: MailQuestionLogoDomain }),
  Schema.Struct({ picture: MailFileReference }),
]);

const mailQuestionFields = {
  ...OrchestrationV2UserInputQuestion.fields,
  card: Schema.optionalKey(MailCardId),
  icon: Schema.optionalKey(MailQuestionIcon),
  options: Schema.Array(
    Schema.Struct({ ...optionFields, description: Schema.optionalKey(optionDescription) }),
  ),
};

export const MailQuestion = Schema.Struct({
  ...mailQuestionFields,
  predicted: Schema.optionalKey(MailChoice),
});
export type MailQuestion = typeof MailQuestion.Type;

export const OpenMailQuestion = Schema.Struct({
  ...mailQuestionFields,
  predicted: Schema.optionalKey(Schema.Never),
  askedBy: Schema.optionalKey(Schema.Literal("policy_agent")),
});
export type OpenMailQuestion = typeof OpenMailQuestion.Type;

export const withoutPrediction = (question: MailQuestion): OpenMailQuestion =>
  Struct.omit(question, ["predicted"]);

export const MailCombinedAnswer = Schema.Struct({
  label: ShortText,
  answers: Schema.Record(MailQuestionId, MailChoice),
});
export type MailCombinedAnswer = typeof MailCombinedAnswer.Type;

const optionValue = (option: MailQuestion["options"][number]) => option.value ?? option.label;

export const MailThreadRef = Schema.Struct({
  ...ScopedThreadRef.fields,
  title: Schema.optionalKey(Schema.String),
});
export type MailThreadRef = typeof MailThreadRef.Type;

const utcOf = (time: string) => DateTime.formatIso(DateTime.makeUnsafe(time));

const isInstantWithOffset = Schema.makeFilter(
  (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value))
      return false;
    const minute = value.slice(0, 16);
    const readable = [value, `${minute}Z`].every((time) => !Number.isNaN(Date.parse(time)));
    return readable && utcOf(`${minute}Z`).startsWith(minute);
  },
  { expected: "an ISO time that exists, with its offset, such as 2026-12-27T08:00:00-05:00" },
);

const MailInstant = Schema.String.check(isInstantWithOffset).pipe(
  Schema.decodeTo(
    IsoDateTime,
    SchemaTransformation.transform({ decode: utcOf, encode: (time) => time }),
  ),
);

const MailPanel = Schema.Struct({
  ...ComposerPanel.fields,
  page: Schema.Struct({ file: MailFileName }),
});
export type MailPanel = typeof MailPanel.Type;

const MailDraftAction = Schema.Struct({
  id: ComposerAction.fields.id.check(Schema.isMaxLength(100)),
  label: ComposerAction.fields.label.check(Schema.isMaxLength(MAIL_ACTION_LABEL_MAX_CHARS)),
  says: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(MAIL_ACTION_SAYS_MAX_CHARS)),
  ),
});

const offered = {
  actions: Schema.optionalKey(Schema.Array(ComposerAction)),
  panel: Schema.optionalKey(Schema.NullOr(MailPanel)),
};

const attached = {
  documents: Schema.optionalKey(Schema.Array(MailDocument)),
  cards: ForwardCompatibleOptional(MailCards),
};

const draftParts = {
  actions: Schema.optionalKey(Schema.Array(MailDraftAction)),
  panel: Schema.optionalKey(Schema.NullOr(ComposerPanelInput)),
  documents: attached.documents,
  cards: Schema.optionalKey(MailCards),
  files: Schema.optionalKey(Schema.Array(MailDraftFile)),
};

const mailContentFields = {
  title: ShortText,
  body: MailBody,
  kind: MailKind,
  questions: Schema.Array(MailQuestion),
  combined: Schema.optionalKey(Schema.Array(MailCombinedAnswer)),
  about: Schema.optionalKey(Schema.Array(MailThreadRef)),
  risk: Schema.optionalKey(ShortText),
  amount: Schema.optionalKey(ShortText),
  userAskedIn: Schema.optionalKey(MailThreadRef),
  deliverAt: Schema.optionalKey(MailInstant),
};

const MailContentFields = Schema.Struct({ ...mailContentFields, ...offered, ...attached });
export type MailContent = typeof MailContentFields.Type;

export const mailIsMoney = ({ kind, amount }: Pick<MailContent, "kind" | "amount">) =>
  kind === "money" || amount !== undefined;

const repeated = (values: ReadonlyArray<string>) =>
  values.find((value, index) => values.indexOf(value) !== index);

const pickedProblem = (
  question: Pick<MailQuestion, "options" | "multiSelect" | "minSelections">,
  picked: ReadonlyArray<string>,
): string | null => {
  const values = question.options.map(optionValue);
  const unknown = picked.find((value) => !values.includes(value));
  if (unknown !== undefined) {
    return `picks "${unknown}", which isn't one of its options: pass an option's \`value\`, or its \`label\` when it has no value`;
  }
  const twice = repeated(picked);
  if (twice !== undefined) return `picks "${twice}" twice`;
  if (question.multiSelect !== true) {
    return picked.length === 1 ? null : "has to pick exactly one option";
  }
  return picked.length > 0 && picked.length < (question.minSelections ?? 1)
    ? `has to pick at least ${question.minSelections} options, or none`
    : null;
};

const picksOf = (choice: typeof MailChoice.Type) =>
  typeof choice === "string" ? [choice] : choice;

const combinedProblem = (
  { label, answers }: MailCombinedAnswer,
  questions: ReadonlyArray<MailQuestion>,
): string | null => {
  const entries = Object.entries(answers);
  if (entries.length === 0) return `The combined answer "${label}" answers no question.`;
  for (const [questionId, choice] of entries) {
    const question = questions.find(({ id }) => id === questionId);
    if (question === undefined) {
      return `The combined answer "${label}" names question "${questionId}", which the mail doesn't ask.`;
    }
    const problem = pickedProblem(question, picksOf(choice));
    if (problem !== null) {
      return `For question "${questionId}", the combined answer "${label}" ${problem}.`;
    }
  }
  return null;
};

/** @public */
export const mailCombinedAnswers = ({ answers }: MailCombinedAnswer): MailReply["answers"] =>
  Object.fromEntries(
    Object.entries(answers).map(([questionId, choice]) => [
      questionId,
      { picked: picksOf(choice) },
    ]),
  );

const questionsProblem = (
  questions: ReadonlyArray<MailQuestion>,
  combined: ReadonlyArray<MailCombinedAnswer>,
): string | null => {
  const repeatedId = repeated(questions.map(({ id }) => id));
  if (repeatedId !== undefined) return `Two questions share the id "${repeatedId}".`;
  for (const question of questions) {
    if (question.options.length === 0 && question.allowCustomAnswer !== true) {
      return `Nobody could answer question "${question.id}": it has no options, so set \`allowCustomAnswer: true\` to let the user type.`;
    }
    const repeatedOption = repeated(question.options.map(optionValue));
    if (repeatedOption !== undefined) {
      return `Two options of question "${question.id}" have the value "${repeatedOption}".`;
    }
  }
  for (const answer of combined) {
    const problem = combinedProblem(answer, questions);
    if (problem !== null) return problem;
  }
  return null;
};

const isSendable = Schema.makeFilter(
  ({
    kind,
    userAskedIn,
    questions,
    combined,
  }: Pick<MailContent, "kind" | "userAskedIn" | "questions" | "combined">) =>
    (kind === "update" && userAskedIn === undefined
      ? "An update is only for what the user asked to hear about: pass `userAskedIn`, the thread they asked in."
      : questionsProblem(questions, combined ?? [])) ?? undefined,
);

export const MailContent = MailContentFields.check(isSendable);

interface NamedFile {
  readonly by: string;
  readonly file: string;
}

const namedFiles = ({
  files = [],
  documents = [],
  cards = {},
  questions = [],
}: Parameters<typeof draftPartsProblem>[0]): ReadonlyArray<NamedFile> => [
  ...files.flatMap((file) =>
    "path" in file && file.mobile !== undefined
      ? [{ by: `The file "${mailDraftFileName(file)}"`, file: file.mobile }]
      : [],
  ),
  ...documents.map(({ title, file }) => ({ by: `The document "${title}"`, file })),
  ...Object.entries(cards).flatMap(([id, card]) =>
    mailCardFiles(card).map((file) => ({ by: `The card "${id}"`, file })),
  ),
  ...questions.flatMap(({ id, icon }) =>
    icon !== undefined && "picture" in icon
      ? [{ by: `The question "${id}"`, file: icon.picture }]
      : [],
  ),
];

const draftPartsProblem = (draft: {
  readonly body: string;
  readonly files?: ReadonlyArray<MailDraftFile>;
  readonly documents?: ReadonlyArray<MailDocument>;
  readonly cards?: MailCards;
  readonly questions?: ReadonlyArray<MailQuestion>;
  readonly actions?: ReadonlyArray<ComposerAction>;
}): string | null => {
  const { body, files = [], documents = [], cards = {}, questions = [], actions = [] } = draft;
  const names = files.map(mailDraftFileName);
  const sameName = repeated(names.filter((name) => name !== undefined));
  if (sameName !== undefined) {
    return `Two files are called "${sameName}": give each a \`name\` of its own.`;
  }
  const ownVersion = files.find(
    (file) =>
      "path" in file && file.mobile !== undefined && file.mobile === mailDraftFileName(file),
  );
  if (ownVersion !== undefined) {
    return `The file "${mailDraftFileName(ownVersion)}" names itself as its phone version.`;
  }
  const sameDocumentFile = repeated(documents.map(({ file }) => file));
  if (sameDocumentFile !== undefined) {
    return `The file "${sameDocumentFile}" is listed more than once in \`documents\`.`;
  }
  const missing = namedFiles(draft).filter(({ file }) => !names.includes(file));
  const [firstMissing] = missing;
  if (firstMissing !== undefined) {
    const toAdd = [...new Set(missing.map(({ file }) => `"${file}"`))].join(", ");
    return `${firstMissing.by} names the file "${firstMissing.file}", which this message doesn't have. Add these to \`files\`, each with its \`path\`: ${toAdd}.`;
  }
  for (const document of documents) {
    if (!isMarkdownDocumentName(document.file)) {
      return `The document "${document.title}" names "${document.file}", which isn't a Markdown file (.md or .markdown).`;
    }
    const listed = files.find((file) => mailDraftFileName(file) === document.file);
    if (listed !== undefined && "html" in listed) {
      return `The document "${document.title}" names "${document.file}", which is an HTML page rather than a Markdown file.`;
    }
  }
  const lost = questions.find(({ card }) => card !== undefined && !mailCardOf(cards, card));
  if (lost !== undefined) {
    return `The question "${lost.id}" names the card "${lost.card}", which this message doesn't have.`;
  }
  const sameAction = repeated(actions.map(({ id }) => id));
  if (sameAction !== undefined) return `Two actions share the id "${sameAction}".`;
  for (const [id, { preview, full }] of Object.entries(cards)) {
    const samePreviewPicture = preview.show === "pictures" ? repeated(preview.pictures) : undefined;
    if (samePreviewPicture !== undefined) {
      return `The card "${id}" lists the picture "${samePreviewPicture}" twice in its preview.`;
    }
    const sameGalleryPicture =
      full.preset === "gallery" && full.pictures !== undefined
        ? repeated(full.pictures)
        : undefined;
    if (sameGalleryPicture !== undefined) {
      return `The card "${id}" lists the picture "${sameGalleryPicture}" twice.`;
    }
    const sameRow =
      full.preset === "results" ? repeated(full.rows.map((row) => row.id)) : undefined;
    if (sameRow !== undefined) return `Two rows of the card "${id}" share the id "${sameRow}".`;
    if (full.preset === "before_after") {
      const samePair = full.pairs.find(({ before, after }) => before === after);
      if (samePair !== undefined) {
        return `The card "${id}" compares "${samePair.before}" with itself.`;
      }
    }
  }
  const linkedCards = linkedMailCardIds(body);
  const questionCards = new Set(
    questions.flatMap(({ card }) => (card === undefined ? [] : [card])),
  );
  const unlinked = Object.keys(cards).find((id) => !linkedCards.has(id) && !questionCards.has(id));
  if (unlinked !== undefined) {
    return `The card "${unlinked}" isn't linked in the body or named by a question: link it as [label](card:${unlinked}), name it on a question, or leave it out.`;
  }
  return null;
};

const namesWhatItHas = Schema.makeFilter(
  (draft: Parameters<typeof draftPartsProblem>[0]) => draftPartsProblem(draft) ?? undefined,
);

export const MailDraft = Schema.Struct({ ...mailContentFields, ...draftParts }).check(
  isSendable,
  namesWhatItHas,
);
export type MailDraft = typeof MailDraft.Type;

const saidFields = {
  body: MailBody,
  questions: Schema.optionalKey(Schema.Array(MailQuestion)),
  combined: Schema.optionalKey(Schema.Array(MailCombinedAnswer)),
};

const isAnswerable = Schema.makeFilter(
  ({
    questions,
    combined,
  }: {
    readonly questions?: ReadonlyArray<MailQuestion>;
    readonly combined?: ReadonlyArray<MailCombinedAnswer>;
  }) => (questions && questionsProblem(questions, combined ?? [])) ?? undefined,
);

const saidOnTheWire = { ...saidFields, ...offered, ...attached };

export const MailSaid = Schema.Struct({
  ...saidOnTheWire,
  files: Schema.Array(MailFile),
}).check(isAnswerable);
export type MailSaid = typeof MailSaid.Type;

export const MailSaidDraft = Schema.Struct({
  ...saidFields,
  ...draftParts,
  deliverAt: Schema.optionalKey(MailInstant),
}).check(isAnswerable, namesWhatItHas);
export type MailSaidDraft = typeof MailSaidDraft.Type;

type AskedQuestion = Omit<MailQuestion, "predicted">;

interface Asking<Question extends AskedQuestion> {
  readonly questions?: ReadonlyArray<Question>;
  readonly combined?: ReadonlyArray<MailCombinedAnswer>;
}

interface Offering<Question extends AskedQuestion> extends Asking<Question> {
  readonly actions?: ReadonlyArray<ComposerAction>;
  readonly panel?: MailPanel | null;
}

export interface MailAsks<Question extends AskedQuestion = MailQuestion> {
  readonly questions: ReadonlyArray<Question>;
  readonly combined: ReadonlyArray<MailCombinedAnswer>;
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly panel: MailPanel | null;
}

const asked = <Question extends AskedQuestion>(said: ReadonlyArray<Asking<Question>>) => {
  const lastAsked = said.findLastIndex(({ questions }) => questions !== undefined);
  const sinceThen = said.slice(Math.max(lastAsked, 0));
  return {
    questions: said[lastAsked]?.questions ?? [],
    combined: sinceThen.findLast(({ combined }) => combined !== undefined)?.combined ?? [],
  };
};

export const mailAsks = <Question extends AskedQuestion>(
  said: ReadonlyArray<Offering<Question>>,
): MailAsks<Question> => ({
  ...asked(said),
  actions: said.findLast(({ actions }) => actions !== undefined)?.actions ?? [],
  panel: said.findLast(({ panel }) => panel !== undefined)?.panel ?? null,
});

export const mailWriteBackProblem = (
  earlier: ReadonlyArray<Asking<MailQuestion>>,
  said: Asking<MailQuestion>,
): string | null => {
  const used = new Set(earlier.flatMap(({ questions = [] }) => questions.map(({ id }) => id)));
  const reused = said.questions?.find(({ id }) => used.has(id));
  if (reused !== undefined) {
    return `This mail already has a question "${reused.id}": give the new one an id the mail hasn't used.`;
  }
  const { questions, combined } = asked([...earlier, said]);
  return questionsProblem(questions, combined);
};

export const MailIconImageType = Schema.Literals([
  "image/svg+xml",
  "image/png",
  "image/x-icon",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
]);
export type MailIconImageType = typeof MailIconImageType.Type;

const MailIconImage = Schema.Struct({
  kind: Schema.Literal("image"),
  mimeType: MailIconImageType,
  base64: Schema.NonEmptyString.check(
    Schema.isMaxLength(Math.ceil(MAIL_ICON_MAX_BYTES / 3) * 4),
    Schema.isBase64(),
  ),
});

export const MailProjectIcon = Schema.Union([MailIconImage, ProjectIconOverride]);
export type MailProjectIcon = typeof MailProjectIcon.Type;

const mailSenderFields = {
  environmentId: EnvironmentId,
  machine: Schema.String,
  origin: Schema.Literals(["internal", "external", "t3"]),
  thread: Schema.optionalKey(
    Schema.Struct({ threadId: ThreadId, title: Schema.optionalKey(Schema.String) }),
  ),
  model: Schema.optionalKey(Schema.String),
  client: Schema.optionalKey(Schema.String),
};

export const MailSender = Schema.Struct({
  ...mailSenderFields,
  project: Schema.optionalKey(
    Schema.Struct({ title: Schema.String, icon: ForwardCompatibleOptional(MailProjectIcon) }),
  ),
});
export type MailSender = typeof MailSender.Type;

export const MailClaimedSender = Schema.Struct({
  ...mailSenderFields,
  project: Schema.optionalKey(Schema.Struct({ title: Schema.String })),
});
export type MailClaimedSender = typeof MailClaimedSender.Type;

export const MailEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  id: MailId,
  sentAt: IsoDateTime,
  draft: MailContent,
  files: Schema.Array(MailFile),
  from: MailSender,
  series: Schema.optionalKey(Schema.NonEmptyString),
});
export type MailEnvelope = typeof MailEnvelope.Type;

export const MailOutcome = Schema.Literals(["answered", "done", "withdrawn", "returned"]);
export type MailOutcome = typeof MailOutcome.Type;

export const MailWithdrawReason = ShortText;

export const MailClosing = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("done"),
    closedAt: IsoDateTime,
    surface: MailSurface,
  }),
  Schema.Struct({
    outcome: Schema.Literal("withdrawn"),
    closedAt: IsoDateTime,
    reason: Schema.optionalKey(MailWithdrawReason),
  }),
  Schema.Struct({
    outcome: Schema.Literal("returned"),
    closedAt: IsoDateTime,
    policyAgentWords: Schema.NonEmptyString,
  }),
]);
export type MailClosing = typeof MailClosing.Type;

const mailArrivals = <Time extends Schema.Top>(at: Time) =>
  [
    Schema.Struct({ reached: Schema.Literal("thread"), at }),
    Schema.Struct({ reached: Schema.Literal("moved_thread"), at, thread: ScopedThreadRef }),
    Schema.Struct({
      reached: Schema.Literal("nobody"),
      at,
      reason: Schema.Literals(["thread_deleted", "outside_client"]),
    }),
  ] as const;

export const MailArrival = Schema.Union(mailArrivals(IsoDateTime));
export type MailArrival = typeof MailArrival.Type;

export const MailWait = Schema.Struct({
  reason: Schema.Literals(["link_access", "signed_only"]),
  signedOnly: Schema.optionalKey(SignedOnlyRejection),
  thread: ScopedThreadRef,
});
export type MailWait = typeof MailWait.Type;

export const MailDelivery = Schema.Union([
  Schema.Struct({
    reached: Schema.Literal("not_yet"),
    waits: Schema.optionalKey(MailWait),
  }),
  ...mailArrivals(IsoDateTime),
]);
export type MailDelivery = typeof MailDelivery.Type;

const MailSeq = PositiveInt;

const messageFields = { id: MailMessageId, seq: MailSeq, at: IsoDateTime };

export const MailAgentMessage = Schema.Struct({
  ...messageFields,
  ...MailSaid.fields,
  by: Schema.Literal("agent"),
}).check(isAnswerable);
export type MailAgentMessage = typeof MailAgentMessage.Type;

export const MailBundlePlace = Schema.Struct({ mails: PositiveInt, row: PositiveInt }).check(
  Schema.makeFilter(
    ({ mails, row }) => (mails > 1 && row <= mails) || "a bundle is two mails or more",
  ),
);
export type MailBundlePlace = typeof MailBundlePlace.Type;

export const MailReplyKind = Schema.Struct({
  is: Schema.Literals(["answer", "chat"]),
  by: Schema.Literals(["user", "t3"]),
});
export type MailReplyKind = typeof MailReplyKind.Type;

const replySignatures = {
  signature: Schema.optionalKey(SignedMessageSubmission),
  policySignature: Schema.optionalKey(SignedMessageSubmission),
};

const userMessageFields = {
  ...replySignatures,
  ...messageFields,
  by: Schema.Literal("user"),
  lastSeen: MailSeq,
  surface: MailSurface,
  bundle: Schema.optionalKey(MailBundlePlace),
  reply: MailReply,
  kind: Schema.optionalKey(MailReplyKind),
};

export const MailUserMessage = Schema.Struct(userMessageFields);
export type MailUserMessage = typeof MailUserMessage.Type;

type SaidInMail<Question extends AskedQuestion> =
  | (Offering<Question> &
      Pick<MailAgentMessage, "by" | "seq" | "cards"> & {
        readonly files: ReadonlyArray<Pick<MailFile, "name">>;
      })
  | Pick<MailUserMessage, "by" | "reply">;

type MailTalk<Question extends AskedQuestion> = ReadonlyArray<SaidInMail<Question>>;

export const mailAnsweredQuestions = (
  messages: ReadonlyArray<{ readonly by: "agent" } | Pick<MailUserMessage, "by" | "reply">>,
): ReadonlySet<string> =>
  new Set(messages.flatMap((said) => (said.by === "user" ? Object.keys(said.reply.answers) : [])));

export const mailOpenAsks = <Question extends AskedQuestion>(
  messages: MailTalk<Question>,
): MailAsks<Question> => {
  const answered = mailAnsweredQuestions(messages);
  const asks = mailAsks(messages.filter((said) => said.by === "agent"));
  return {
    ...asks,
    questions: asks.questions.filter(({ id }) => !answered.has(id)),
    combined: asks.combined.filter(({ answers }) =>
      Object.keys(answers).every((questionId) => !answered.has(questionId)),
    ),
  };
};

export const mailReplyTakesTurn = ({ action, answers }: MailReply) =>
  action !== undefined || Object.keys(answers).length > 0;

export const mailReplyHasWords = ({ text, comments, answers }: MailReply) =>
  text.trim() !== "" ||
  comments.length > 0 ||
  Object.values(answers).some((answer) => "typed" in answer && answer.typed.trim() !== "");

const answerProblem = (question: AskedQuestion, answer: MailAnswer): string | null => {
  if ("picked" in answer) return pickedProblem(question, answer.picked);
  if (question.allowCustomAnswer !== true)
    return "is typed, and the question takes only its options";
  return answer.typed.trim() === "" ? "is blank" : null;
};

const commentProblem = (
  messages: MailTalk<AskedQuestion>,
  { seq, on }: MailComment,
): string | null => {
  const said = messages.filter((each) => each.by === "agent").find((each) => each.seq === seq);
  if (said === undefined) return `is on message ${seq}, which isn't one from the agent`;
  const lacksFile = (name: string) =>
    said.files.some((file) => file.name === name)
      ? null
      : `is on the file "${name}", which that message doesn't have`;
  switch (on.what) {
    case "picture":
      return lacksFile(on.file);
    case "text":
      return on.file === null ? null : lacksFile(on.file);
    case "result": {
      const full = mailCardOf(said.cards, on.card)?.full;
      return full?.preset === "results" && full.rows.some(({ id }) => id === on.row)
        ? null
        : `is on row "${on.row}" of the card "${on.card}", which that message doesn't have`;
    }
    case "html":
      return mailCardOf(said.cards, on.card)?.full.preset === "html"
        ? null
        : `is on the page of the card "${on.card}", which that message doesn't have`;
    case "question":
      return messages.some(
        (each) => each.by === "agent" && each.questions?.some(({ id }) => id === on.question),
      )
        ? null
        : `is on question "${on.question}", which the mail never asked`;
  }
};

export const mailReplyProblem = (
  messages: MailTalk<AskedQuestion>,
  reply: MailReply,
): string | null => {
  const { text, action, answers, comments, files } = reply;
  if (
    text.trim() === "" &&
    !mailReplyTakesTurn(reply) &&
    comments.length === 0 &&
    files.length === 0
  ) {
    return "there is nothing in it";
  }
  if (comments.length > MAIL_REPLY_MAX_COMMENTS) {
    return `it has ${comments.length} comments, and ${MAIL_REPLY_MAX_COMMENTS} is the most: send it in two`;
  }
  if (files.length > MAIL_REPLY_MAX_FILES) {
    return `it has ${files.length} files, and ${MAIL_REPLY_MAX_FILES} is the most: send it in two`;
  }
  const typed = Object.values(answers).map((answer) => ("typed" in answer ? answer.typed : ""));
  const single = [...typed, ...comments.map((comment) => comment.text)];
  if (single.some(({ length }) => length > MAIL_COMMENT_MAX_CHARS)) {
    return `a comment or an answer has more than ${MAIL_COMMENT_MAX_CHARS} characters, the most for one`;
  }
  const words = [text, ...single].join("");
  if (words.length > MAIL_REPLY_MAX_CHARS) {
    return `it has ${words.length} characters, and ${MAIL_REPLY_MAX_CHARS} is the most: send it in two`;
  }
  const open = mailOpenAsks(messages);
  if (
    action !== undefined &&
    !open.actions.some(({ id, label }) => id === action.id && label === action.label)
  ) {
    return `the action "${action.label}" isn't offered`;
  }
  for (const [questionId, answer] of Object.entries(answers)) {
    const question = open.questions.find(({ id }) => id === questionId);
    if (question === undefined) return `question "${questionId}" isn't open`;
    const problem = answerProblem(question, answer);
    if (problem !== null) return `the answer to question "${questionId}" ${problem}`;
  }
  const names = files.map(({ name }) => name);
  const sameName = repeated(names);
  if (sameName !== undefined) return `two files are called "${sameName}"`;
  const sameComment = repeated(comments.map(({ id }) => id));
  if (sameComment !== undefined) return `two comments share the id "${sameComment}"`;
  for (const comment of comments) {
    const problem = commentProblem(messages, comment);
    if (problem !== null) return `the comment "${comment.id}" ${problem}`;
    const { on } = comment;
    if (on.what === "picture" && on.marked !== undefined && !names.includes(on.marked)) {
      return `the comment "${comment.id}" names the marked copy "${on.marked}", which isn't in it`;
    }
  }
  return null;
};

export const MailOrigin = Schema.Struct({
  arrivedOver: Schema.Union([
    Schema.Struct({ via: Schema.Literal("this_machine"), machine: Schema.String }),
    Schema.Struct({ via: Schema.Literal("link"), linkName: Schema.String }),
  ]),
  claimed: MailClaimedSender,
});
export type MailOrigin = typeof MailOrigin.Type;

export const mailAgentName = ({
  claimed: { thread, client, model, machine },
}: MailOrigin): string => thread?.title ?? client ?? model ?? machine;

export const MailStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("incoming"),
    waitsFor: Schema.Literals(["writer", "screener"]),
  }),
  Schema.Struct({
    state: Schema.Literal("open"),
    waitingOnAgent: Schema.optionalKey(IsoDateTime),
  }),
  Schema.Struct({ state: Schema.Literal("delayed"), until: IsoDateTime }),
  Schema.Struct({
    state: Schema.Literal("held"),
    outcome: Schema.Literals(["answered", "done"]),
    undoUntil: IsoDateTime,
  }),
  Schema.Struct({
    state: Schema.Literal("closed"),
    outcome: MailOutcome,
    closedAt: IsoDateTime,
    closedBy: Schema.optionalKey(Schema.Literal("agent")),
  }),
]);
export type MailStatus = typeof MailStatus.Type;

export const mailNeedsAttention = ({ status }: Pick<MailSummary, "status">) =>
  status.state === "open" && status.waitingOnAgent === undefined;

export const MailBundle = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: ShortText,
  message: Schema.optionalKey(Schema.String),
});
export type MailBundle = typeof MailBundle.Type;

export const MailWaitingReply = Schema.Struct({ id: MailMessageId, deliverAt: IsoDateTime });
export type MailWaitingReply = typeof MailWaitingReply.Type;

const mailSummaryFields = {
  waitingReply: Schema.optionalKey(MailWaitingReply),
  broughtBack: Schema.optionalKey(Schema.Literal(true)),
  id: MailId,
  revision: NonNegativeInt,
  kind: MailKind,
  title: Schema.String,
  origin: MailOrigin,
  sentAt: IsoDateTime,
  queuedAt: Schema.optionalKey(IsoDateTime),
  status: MailStatus,
  opened: Schema.Boolean,
  questionCount: NonNegativeInt,
  fileCount: NonNegativeInt,
  risk: Schema.optionalKey(Schema.String),
  amount: Schema.optionalKey(Schema.String),
  bundle: Schema.optionalKey(MailBundle),
};

const MailIconId = TrimmedNonEmptyString;
const MailIcons = Schema.Record(MailIconId, ForwardCompatibleNullable(MailProjectIcon));

export const MailSummary = Schema.Struct({
  ...mailSummaryFields,
  iconId: Schema.optionalKey(MailIconId),
});
export type MailSummary = typeof MailSummary.Type;

export const MailFileState = Schema.Literals(["arriving", "here", "failed", "left_with_sender"]);
export type MailFileState = typeof MailFileState.Type;

export const MailFileView = Schema.Struct({ ...MailFile.fields, state: MailFileState });
export type MailFileView = typeof MailFileView.Type;

export const MailWritten = Schema.Struct({
  title: ShortText,
  message: Schema.String,
  previews: Schema.optionalKey(Schema.Record(MailCardId, Schema.Array(Schema.String))),
  writtenBy: Schema.String,
});
export type MailWritten = typeof MailWritten.Type;

export const MailMessageView = Schema.Union([
  Schema.Struct({
    ...messageFields,
    by: Schema.Literal("agent"),
    body: MailBody,
    questions: Schema.optionalKey(Schema.Array(OpenMailQuestion)),
    combined: MailSaid.fields.combined,
    ...offered,
    ...attached,
    files: Schema.Array(MailFileView),
  }),
  Schema.Struct({
    ...userMessageFields,
    undoUntil: Schema.optionalKey(IsoDateTime),
    delivery: MailDelivery,
    policyAnswer: Schema.optionalKey(MailDelivery),
  }),
]);
export type MailMessageView = typeof MailMessageView.Type;

export const MailReturnedWith = Schema.Struct({
  userWords: Schema.NonEmptyString,
  message: Schema.String,
  at: IsoDateTime,
  saidIn: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    messageId: MessageId,
  }),
  threadTitle: Schema.String,
  machine: Schema.String,
  note: Schema.optionalKey(Schema.String),
});
export type MailReturnedWith = typeof MailReturnedWith.Type;

export const MailDetail = Schema.Struct({
  ...mailSummaryFields,
  supportsReplyKind: Schema.optionalKey(Schema.Literal(true)),
  icon: ForwardCompatibleOptional(MailProjectIcon),
  originalTitle: Schema.String,
  policyTarget: Schema.optionalKey(
    Schema.Struct({ questionId: MailQuestionId, threadId: ThreadId }),
  ),
  written: Schema.NullOr(MailWritten),
  questions: Schema.Array(OpenMailQuestion),
  combined: Schema.Array(MailCombinedAnswer),
  actions: Schema.Array(ComposerAction),
  panel: Schema.NullOr(Schema.Struct({ ...MailPanel.fields, seq: MailSeq })),
  predictions: Schema.Record(MailQuestionId, MailChoice),
  draft: Schema.NullOr(MailReplyDraft),
  messages: Schema.NonEmptyArray(MailMessageView),
  about: Schema.Array(MailThreadRef),
  userAskedIn: Schema.optionalKey(MailThreadRef),
  closing: Schema.NullOr(MailClosing),
  returnedWith: ForwardCompatibleOptional(MailReturnedWith),
});
export type MailDetail = typeof MailDetail.Type;

export const MailStuck = Schema.Struct({
  mailbox: EnvironmentId,
  mailboxName: Schema.String,
  count: PositiveInt,
  since: IsoDateTime,
  reason: Schema.Literals([
    "unreachable",
    "link_missing",
    "link_refused",
    "link_read_only",
    "mailbox_too_old",
    "mail_not_found",
  ]),
});
export type MailStuck = typeof MailStuck.Type;

const deviceIdentity = {
  id: Schema.String.check(Schema.isUUID()),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
};

export const MailDeviceRegistration = Schema.Union([
  Schema.Struct({
    ...deviceIdentity,
    kind: Schema.Literal("desktop"),
    active: Schema.Boolean,
    alertsBlocked: Schema.optionalKey(Schema.Boolean),
    focused: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...deviceIdentity,
    kind: Schema.Literal("iphone"),
    token: Schema.RedactedFromValue(
      Schema.String.check(Schema.isPattern(/^(?:[a-fA-F0-9]{2})+$/), Schema.isMaxLength(1024)),
    ),
    environment: Schema.Literals(["sandbox", "production"]),
    bundleId: Schema.String.check(
      Schema.isPattern(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/),
      Schema.isMaxLength(255),
    ),
  }),
]);
export type MailDeviceRegistration = typeof MailDeviceRegistration.Type;

export const MailDesktopPresence = Schema.Struct({
  id: deviceIdentity.id,
  active: Schema.Boolean,
  shown: Schema.optionalKey(Schema.Array(PositiveInt)),
  opened: Schema.optionalKey(Schema.Array(PositiveInt)),
  unable: Schema.optionalKey(Schema.Array(PositiveInt)),
  alertsBlocked: Schema.optionalKey(Schema.Boolean),
  focused: Schema.optionalKey(Schema.Boolean),
});
export type MailDesktopPresence = typeof MailDesktopPresence.Type;

export const MailRemoveDeviceInput = Schema.Struct({ id: deviceIdentity.id });
export type MailRemoveDeviceInput = typeof MailRemoveDeviceInput.Type;
export const MailSetDeviceEnabledInput = Schema.Struct({
  id: deviceIdentity.id,
  enabled: Schema.Boolean,
});
export type MailSetDeviceEnabledInput = typeof MailSetDeviceEnabledInput.Type;

const appleId = Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^[A-Z0-9]{10}$/)));
export const MailApnsKey = Schema.Struct({
  keyId: appleId,
  teamId: appleId,
  privateKey: Schema.RedactedFromValue(Schema.NonEmptyString.check(Schema.isMaxLength(8192))),
});
export type MailApnsKey = typeof MailApnsKey.Type;
export const MailSetApnsKeyInput = Schema.Struct({ key: Schema.NullOr(MailApnsKey) });
export type MailSetApnsKeyInput = typeof MailSetApnsKeyInput.Type;

const device = { ...deviceIdentity, enabled: Schema.Boolean };
export const MailDevice = Schema.Union([
  Schema.Struct({
    ...device,
    kind: Schema.Literal("desktop"),
    active: Schema.Boolean,
    connected: Schema.optionalKey(Schema.Boolean),
    alertsBlocked: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ ...device, kind: Schema.Literal("iphone"), hasToken: Schema.Boolean }),
]);
export type MailDevice = typeof MailDevice.Type;
export const MailDesktopNotice = Schema.Struct({
  deviceId: deviceIdentity.id,
  mailId: MailId,
  eventId: PositiveInt,
});
export type MailDesktopNotice = typeof MailDesktopNotice.Type;
export const MailNotifications = Schema.Struct({
  devices: Schema.Array(MailDevice),
  hasApnsKey: Schema.Boolean,
  desktopNotices: Schema.optionalKey(Schema.Array(MailDesktopNotice)),
});
export type MailNotifications = typeof MailNotifications.Type;

export const mailDesktopActive = ({ devices }: MailNotifications): boolean =>
  devices.some(
    (device) =>
      device.kind === "desktop" && device.enabled && device.active && !device.alertsBlocked,
  );

export const hasCapableMailNotificationDevice = (devices: ReadonlyArray<MailDevice>): boolean =>
  devices.some((device) => device.enabled && !(device.kind === "desktop" && device.alertsBlocked));

export const MailboxSnapshot = Schema.Struct({
  now: IsoDateTime,
  mails: Schema.Array(MailSummary),
  closedWithWaitingReply: Schema.optionalKey(Schema.Array(MailSummary)),
  newIcons: MailIcons,
  counts: Schema.Struct({ open: NonNegativeInt, incoming: NonNegativeInt }),
  closedRevision: NonNegativeInt,
  stuck: Schema.Array(MailStuck),
  notifications: ForwardCompatibleOptional(MailNotifications),
});
export type MailboxSnapshot = typeof MailboxSnapshot.Type;

export const MailEventType = Schema.Literals([
  "sent",
  "arrived",
  "due",
  "written",
  "screened",
  "queued",
  "notified",
  "opened",
  "left",
  "replied",
  "undone",
  "written_back",
  "reply_scheduled",
  "reply_cancelled",
  "delayed",
  "done",
  "withdrawn",
  "returned",
  "delivered",
]);
export type MailEventType = typeof MailEventType.Type;

export const MailInput = Schema.Struct({ mailId: MailId });
export type MailInput = typeof MailInput.Type;

export const MailClosedInput = Schema.Struct({
  cursor: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAIL_BATCH_MAX })),
  ),
});
export type MailClosedInput = typeof MailClosedInput.Type;

export const MailClosedPage = Schema.Struct({
  mails: Schema.Array(MailSummary),
  icons: MailIcons,
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type MailClosedPage = typeof MailClosedPage.Type;

const oneBatch = <Item extends Schema.Top>(item: Item) =>
  Schema.NonEmptyArray(item).check(Schema.isMaxLength(MAIL_BATCH_MAX));

export const MailDoneInput = Schema.Struct({
  mails: oneBatch(Schema.Struct({ mailId: MailId, lastSeen: MailSeq })),
  surface: MailSurface,
});
export type MailDoneInput = typeof MailDoneInput.Type;

export const MailHeldResult = Schema.Struct({ now: IsoDateTime, undoUntil: IsoDateTime });
export type MailHeldResult = typeof MailHeldResult.Type;

export const MailReplyInput = Schema.Struct({
  mails: oneBatch(
    Schema.Struct({
      mailId: MailId,
      messageId: MailMessageId,
      lastSeen: MailSeq,
      reply: MailReply,
      kind: Schema.optionalKey(MailReplyKind),
      basedOn: Schema.optionalKey(Schema.NullOr(MailReplyDraft.fields.savedAt)),
      ...replySignatures,
    }),
  ).check(
    Schema.makeFilter((mails: ReadonlyArray<{ readonly mailId: MailId }>) => {
      const twice = repeated(mails.map(({ mailId }) => mailId));
      return twice === undefined || `mail ${twice} is in here twice`;
    }),
  ),
  surface: MailSurface,
});
export type MailReplyInput = typeof MailReplyInput.Type;

export const MailSaveDraftInput = Schema.Struct({
  mailId: MailId,
  newest: MailSeq,
  reply: MailReply,
  predictKind: Schema.optionalKey(Schema.Literal(true)),
  basedOn: Schema.optionalKey(Schema.NullOr(MailReplyDraft.fields.savedAt)),
});
export type MailSaveDraftInput = typeof MailSaveDraftInput.Type;

export const MailSaveDraftResult = Schema.Struct({
  outcome: Schema.Literals(["saved", "newer_draft", "already_sent"]),
  draft: Schema.NullOr(MailReplyDraft),
});
export type MailSaveDraftResult = typeof MailSaveDraftResult.Type;

export const MailDraftVerdictInput = Schema.Struct({
  mailId: MailId,
  savedAt: MailReplyDraft.fields.savedAt,
});
export type MailDraftVerdictInput = typeof MailDraftVerdictInput.Type;

export const MailDelayInput = Schema.Struct({
  mailIds: oneBatch(MailId),
  until: Schema.NullOr(MailInstant),
  waitingReplyId: Schema.optionalKey(MailMessageId),
});
export type MailDelayInput = typeof MailDelayInput.Type;

export const MailUndoInput = Schema.Struct({
  mails: oneBatch(Schema.Struct({ mailId: MailId, messageId: Schema.NullOr(MailMessageId) })),
});
export type MailUndoInput = typeof MailUndoInput.Type;

export const MailAddFileInput = Schema.Struct({
  mailId: MailId,
  attachmentId: ChatAttachmentId,
  name: MailFileName,
});
export type MailAddFileInput = typeof MailAddFileInput.Type;

export const MailSeenInput = Schema.Struct({ mailId: MailId, surface: MailSurface });
export type MailSeenInput = typeof MailSeenInput.Type;

export const MailGuidelines = Schema.Struct({ text: Schema.NullOr(Schema.String) });
export type MailGuidelines = typeof MailGuidelines.Type;

export const MailPushKey = Schema.Struct({ publicKey: TrimmedNonEmptyString });
export type MailPushKey = typeof MailPushKey.Type;

const MailPushEndpoint = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2_048),
  Schema.isPattern(/^https:\/\//),
);

const isMailPushOrigin = Schema.makeFilter(
  (value: string) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.origin !== "null" &&
      (value === url.origin || (url.port === "" && value === `${url.origin}:443`))
    );
  },
  { expected: "an https origin without a path, query, hash, or user info" },
);

const MailPushOrigin = TrimmedNonEmptyString.check(Schema.isMaxLength(512), isMailPushOrigin);

export const MailPushSubscription = Schema.Struct({
  endpoint: MailPushEndpoint,
  origin: MailPushOrigin,
  keys: Schema.Struct({
    p256dh: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    auth: Schema.RedactedFromValue(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  label: Schema.optionalKey(ShortText),
});
export type MailPushSubscription = typeof MailPushSubscription.Type;

export const MailPushUnsubscribeInput = Schema.Struct({ endpoint: MailPushEndpoint });
export type MailPushUnsubscribeInput = typeof MailPushUnsubscribeInput.Type;

export class MailNotFoundError extends Schema.TaggedError<MailNotFoundError>()(
  "MailNotFoundError",
  { mailId: MailId },
) {
  override get message() {
    return "This mail isn't here.";
  }
}

export class MailAlreadyClosedError extends Schema.TaggedError<MailAlreadyClosedError>()(
  "MailAlreadyClosedError",
  { mailId: MailId, outcome: MailOutcome },
) {
  override get message() {
    return this.outcome === "answered"
      ? "This mail was already answered."
      : `This mail is already closed (${this.outcome}).`;
  }
}

export class MailMovedOnError extends Schema.TaggedError<MailMovedOnError>()("MailMovedOnError", {
  mailId: MailId,
  newest: MailSeq,
}) {
  override get message() {
    return "There is a newer message in this mail.";
  }
}

export class MailNotYourTurnError extends Schema.TaggedError<MailNotYourTurnError>()(
  "MailNotYourTurnError",
  { mailId: MailId },
) {
  override get message() {
    return "This mail was already answered. You can still send words and comments.";
  }
}

export class MailReplyRefusedError extends Schema.TaggedError<MailReplyRefusedError>()(
  "MailReplyRefusedError",
  { mailId: MailId, problem: Schema.String },
) {
  override get message() {
    return `This reply wasn't sent: ${this.problem}.`;
  }
}

export class MailMessageIdReusedError extends Schema.TaggedError<MailMessageIdReusedError>()(
  "MailMessageIdReusedError",
  { mailId: MailId, messageId: MailMessageId },
) {
  override get message() {
    return "This message wasn't sent, because another one has the same id.";
  }
}

export class MailAttachmentNotFoundError extends Schema.TaggedError<MailAttachmentNotFoundError>()(
  "MailAttachmentNotFoundError",
  { attachmentId: ChatAttachmentId },
) {
  override get message() {
    return "This picture's upload isn't here any more.";
  }
}

export class MailUndoNotNewestError extends Schema.TaggedError<MailUndoNotNewestError>()(
  "MailUndoNotNewestError",
  { mailId: MailId },
) {
  override get message() {
    return "You wrote again after this. Undo the newer message first.";
  }
}

export class MailUndoTooLateError extends Schema.TaggedError<MailUndoTooLateError>()(
  "MailUndoTooLateError",
  { mailId: MailId },
) {
  override get message() {
    return "It's too late to undo this.";
  }
}

export class MailHasQuestionsError extends Schema.TaggedError<MailHasQuestionsError>()(
  "MailHasQuestionsError",
  { mailId: MailId },
) {
  override get message() {
    return "This mail asks questions, so it closes with an answer.";
  }
}

export class MailboxUnreachableError extends Schema.TaggedError<MailboxUnreachableError>()(
  "MailboxUnreachableError",
  { environmentId: EnvironmentId, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return "The machine that holds the mailbox can't be reached.";
  }
}

export class MailboxNotAvailableError extends Schema.TaggedError<MailboxNotAvailableError>()(
  "MailboxNotAvailableError",
  { operation: Schema.String },
) {
  override get message() {
    return "The mailbox isn't available on this machine.";
  }
}

export class MailboxStorageError extends Schema.TaggedError<MailboxStorageError>()(
  "MailboxStorageError",
  { operation: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return "The mailbox couldn't read or save its mail.";
  }
}

export const MailboxError = Schema.Union([
  MailboxNotAvailableError,
  MailboxUnreachableError,
  MailboxStorageError,
]);
export type MailboxError = typeof MailboxError.Type;

const PEER_LINK_MAIL_ROUTE_PREFIX = "/api/links/mail";
export const PEER_LINK_MAIL_ROUTE = PEER_LINK_MAIL_ROUTE_PREFIX;
export const PEER_LINK_MAIL_FILE_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/files/:sha256` as const;
export const PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/scheduled-replies`;
export const PEER_LINK_MAIL_MESSAGES_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/messages`;
export const PEER_LINK_MAIL_ANSWERS_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/answers`;
export const PEER_LINK_MAIL_WITHDRAW_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/withdraw`;
export const PEER_LINK_MAIL_DONE_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/done`;
export const PEER_LINK_MAIL_USER_WORDS_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/user-words`;
export const PEER_LINK_MAIL_KEY_HEADER = "x-t3-mail-key";

export const MailKey = Schema.RedactedFromValue(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
  { label: "MailKey" },
);
export type MailKey = typeof MailKey.Type;

export const MailKeyHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("MailKeyHash"),
);
export type MailKeyHash = typeof MailKeyHash.Type;

const MailAndKey = Schema.Struct({ mailId: MailId, key: MailKey });

export const MailDeliverRequest = Schema.Struct({
  envelope: Schema.Struct({ ...MailEnvelope.fields, sentAt: MailInstant }),
  key: MailKey,
});
export type MailDeliverRequest = typeof MailDeliverRequest.Type;

export const MailFileProgress = Schema.Struct({
  sha256: MailFileHash,
  state: MailFileState,
  receivedBytes: NonNegativeInt,
});
export type MailFileProgress = typeof MailFileProgress.Type;

export const MailDeliverResponse = Schema.Struct({ files: Schema.Array(MailFileProgress) });
export type MailDeliverResponse = typeof MailDeliverResponse.Type;

export const MailWriteBackRequest = Schema.Struct({
  ...MailAndKey.fields,
  message: Schema.Struct({
    id: MailMessageId,
    at: MailInstant,
    deliverAt: Schema.optionalKey(MailInstant),
    ...saidOnTheWire,
  }).check(isAnswerable),
  files: Schema.Array(MailFile),
});
export type MailWriteBackRequest = typeof MailWriteBackRequest.Type;

export const MailReplyDisposition = Schema.Literals([
  "open",
  "quiet",
  "waiting",
  "cancelled",
  "delayed",
  "incoming",
  "not_due",
]);
export type MailReplyDisposition = typeof MailReplyDisposition.Type;

export const MailWriteBackResponse = Schema.Struct({
  seq: Schema.NullOr(MailSeq),
  disposition: Schema.optionalKey(MailReplyDisposition),
  postedAt: Schema.optionalKey(IsoDateTime),
  files: Schema.Array(MailFileProgress),
});
export type MailWriteBackResponse = typeof MailWriteBackResponse.Type;

export const MailReplyFileQuery = Schema.Struct({ mailId: MailId });
export type MailReplyFileQuery = typeof MailReplyFileQuery.Type;

export const MailFileQuery = Schema.Struct({
  mailId: MailId,
  offset: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export type MailFileQuery = typeof MailFileQuery.Type;

export const MailAnswersRequest = Schema.Struct({
  takesSignatures: Schema.optionalKey(Schema.Boolean),
  asks: Schema.Array(
    Schema.Struct({
      ...MailAndKey.fields,
      after: NonNegativeInt,
      closedAt: Schema.NullOr(MailInstant),
      waitingReplyId: Schema.optionalKey(MailMessageId),
    }),
  ).check(Schema.isMaxLength(MAIL_ANSWERS_ASK_MAX)),
  arrivals: Schema.Array(
    Schema.Struct({
      ...MailAndKey.fields,
      messageId: MailMessageId,
      arrival: Schema.Union(mailArrivals(MailInstant)),
    }),
  ).check(Schema.isMaxLength(MAIL_ANSWERS_ASK_MAX)),
  waits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...MailAndKey.fields,
        messageId: MailMessageId,
        wait: Schema.NullOr(MailWait),
      }),
    ).check(Schema.isMaxLength(MAIL_ANSWERS_ASK_MAX)),
  ),
  waitSeconds: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: MAIL_ANSWERS_WAIT_MAX_SECONDS }),
  ),
});
export type MailAnswersRequest = typeof MailAnswersRequest.Type;

export const MailAnswersResponse = Schema.Struct({
  mails: Schema.Array(
    Schema.Struct({
      mailId: MailId,
      messages: Schema.Array(MailUserMessage),
      closing: Schema.NullOr(MailClosing),
      settledReply: Schema.optionalKey(
        Schema.Struct({
          id: MailMessageId,
          seq: Schema.NullOr(MailSeq),
          postedAt: Schema.optionalKey(IsoDateTime),
        }),
      ),
      summarized: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  notFound: Schema.Array(MailId),
  tookWaits: Schema.optionalKey(Schema.Boolean),
});
export type MailAnswersResponse = typeof MailAnswersResponse.Type;

export const MailWithdrawRequest = Schema.Struct({
  ...MailAndKey.fields,
  onlyIfNotDue: Schema.optionalKey(Schema.Literal(true)),
  reason: Schema.optionalKey(MailWithdrawReason),
  waitingReplyId: Schema.optionalKey(MailMessageId),
});
export type MailWithdrawRequest = typeof MailWithdrawRequest.Type;

export const MailWithdrawResponse = Schema.Struct({
  outcome: Schema.Union([MailOutcome, Schema.Literal("already_due")]),
  cancelledReplyId: Schema.optionalKey(MailMessageId),
  postedReply: Schema.optionalKey(Schema.Struct({ seq: MailSeq, postedAt: IsoDateTime })),
});
export type MailWithdrawResponse = typeof MailWithdrawResponse.Type;

export const MailDoneRequest = Schema.Struct({
  ...MailAndKey.fields,
  after: NonNegativeInt,
});
export type MailDoneRequest = typeof MailDoneRequest.Type;

export const MailDoneRefusalReason = Schema.Literals([
  "user_has_draft",
  "user_wrote_since",
  "held_undo",
  "agent_unanswered",
  "waiting_reply",
  "not_due",
  "incoming",
  "delayed",
  "already_answered",
  "already_done",
  "already_withdrawn",
  "already_returned",
]);
export type MailDoneRefusalReason = typeof MailDoneRefusalReason.Type;

export const MailDoneResponse = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("done"), closedAt: IsoDateTime }),
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: MailDoneRefusalReason,
    message: Schema.NonEmptyString,
  }),
]);
export type MailDoneResponse = typeof MailDoneResponse.Type;

export const MAIL_USER_WORDS_MAX_CHARS = 4_000;
export const MAIL_USER_WORDS_TITLE_MAX_CHARS = 300;
const THREAD_OR_MESSAGE_ID_MAX_CHARS = 1_000;

export const MailUserWordsRequest = Schema.Struct({
  threadId: ThreadId.check(Schema.isMaxLength(THREAD_OR_MESSAGE_ID_MAX_CHARS)),
  messageId: MessageId.check(Schema.isMaxLength(THREAD_OR_MESSAGE_ID_MAX_CHARS)),
  words: TrimmedNonEmptyString.check(Schema.isMaxLength(MAIL_USER_WORDS_MAX_CHARS)),
});
export type MailUserWordsRequest = typeof MailUserWordsRequest.Type;

export const MailUserWordsResponse = Schema.Union([
  Schema.Struct({
    found: Schema.Literal("words"),
    message: Schema.String.check(Schema.isMaxLength(MAIL_USER_WORDS_MAX_CHARS)),
    threadTitle: Schema.String.check(Schema.isMaxLength(MAIL_USER_WORDS_TITLE_MAX_CHARS)),
    at: MailInstant,
  }),
  Schema.Struct({
    found: Schema.Literals(["no_message", "not_the_users", "other_words", "too_long"]),
  }),
]);
export type MailUserWordsResponse = typeof MailUserWordsResponse.Type;

export const MailRouteRefusal = Schema.Struct({
  refused: Schema.Literals([
    "mail_not_found",
    "mail_closed",
    "message_id_reused",
    "file_not_found",
    "invalid_mail",
    "wrong_offset",
    "wrong_hash",
    "not_available",
    "not_a_link",
    "link_read_only",
  ]),
  replyRefused: Schema.optionalKey(Schema.Literal(true)),
  file: Schema.optionalKey(MailFileProgress),
});
export type MailRouteRefusal = typeof MailRouteRefusal.Type;

export const MailboxLogoInput = Schema.Struct({
  mailId: MailId,
  domain: MailQuestionLogoDomain,
});
export type MailboxLogoInput = typeof MailboxLogoInput.Type;

export const MailboxLogoResult = Schema.Struct({
  icon: Schema.NullOr(Schema.String),
});
export type MailboxLogoResult = typeof MailboxLogoResult.Type;
