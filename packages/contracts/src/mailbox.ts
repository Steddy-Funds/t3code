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
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";
import { ScopedThreadRef } from "./environment.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";
import { ProjectIconOverride } from "./project.ts";

const MAIL_BODY_MAX_CHARS = 200_000;
/** @public */
export const MAIL_ICON_MAX_BYTES = 32 * 1024;
/** @public */
export const MAIL_ANSWERS_WAIT_MAX_SECONDS = 25;
const MAIL_TITLE_MAX_CHARS = 300;
const MAIL_BATCH_MAX = 100;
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

const MailQuestionId = OrchestrationV2UserInputQuestion.fields.id;

const MailChoice = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

const { description: optionDescription, ...optionFields } =
  OrchestrationV2UserInputQuestion.fields.options.value.fields;

const mailQuestionFields = {
  ...OrchestrationV2UserInputQuestion.fields,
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
});
export type OpenMailQuestion = typeof OpenMailQuestion.Type;

export const withoutPrediction = (question: MailQuestion): OpenMailQuestion =>
  Struct.omit(question, ["predicted"]);

export const MailReply = Schema.Json;
export type MailReply = typeof MailReply.Type;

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

const isFileName = Schema.makeFilter(
  (value: string) =>
    value !== "." &&
    value !== ".." &&
    ![...value].some((char) => char === "/" || char === "\\" || char < " " || char === "\u007f"),
  { expected: "a file name without a folder" },
);

const MailFileName = TrimmedNonEmptyString.check(Schema.isMaxLength(255), isFileName);
const MailFileCaption = Schema.String.check(Schema.isMaxLength(2_000));

export const MailDraftFile = Schema.Union([
  Schema.Struct({
    path: TrimmedNonEmptyString,
    name: Schema.optionalKey(MailFileName),
    caption: Schema.optionalKey(MailFileCaption),
  }),
  Schema.Struct({ html: Schema.NonEmptyString, title: ShortText, height: PositiveInt }),
]);
export type MailDraftFile = typeof MailDraftFile.Type;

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

const MailDeliverAt = Schema.String.check(isInstantWithOffset).pipe(
  Schema.decodeTo(
    IsoDateTime,
    SchemaTransformation.transform({ decode: utcOf, encode: (time) => time }),
  ),
);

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
  deliverAt: Schema.optionalKey(MailDeliverAt),
};

const MailContentFields = Schema.Struct(mailContentFields);
export type MailContent = typeof MailContentFields.Type;

const repeated = (values: ReadonlyArray<string>) =>
  values.find((value, index) => values.indexOf(value) !== index);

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
    const picked = typeof choice === "string" ? [choice] : choice;
    const offered = question.options.map(optionValue);
    const problem = (what: string) =>
      `The combined answer "${label}" ${what} for question "${questionId}"`;
    const unknown = picked.find((value) => !offered.includes(value));
    if (unknown !== undefined) {
      return `${problem(`picks "${unknown}"`)}, which isn't one of its options: pass an option's \`value\`, or its \`label\` when it has no value.`;
    }
    const twice = repeated(picked);
    if (twice !== undefined) return `${problem(`picks "${twice}" twice`)}.`;
    if (question.multiSelect !== true) {
      if (picked.length !== 1) return `${problem("has to pick exactly one option")}.`;
    } else if (picked.length > 0 && picked.length < (question.minSelections ?? 1)) {
      return `${problem(`has to pick at least ${question.minSelections} options, or none,`)}.`;
    }
  }
  return null;
};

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

const mailContentProblem = (content: MailContent): string | null =>
  content.kind === "update" && content.userAskedIn === undefined
    ? "An update is only for what the user asked to hear about: pass `userAskedIn`, the thread they asked in."
    : questionsProblem(content.questions, content.combined ?? []);

const isSendable = Schema.makeFilter(
  (content: MailContent) => mailContentProblem(content) ?? undefined,
);

export const MailContent = MailContentFields.check(isSendable);

export const MailDraft = Schema.Struct({
  ...mailContentFields,
  files: Schema.optionalKey(Schema.Array(MailDraftFile)),
}).check(isSendable);
export type MailDraft = typeof MailDraft.Type;

export const MailFile = Schema.Struct({
  sha256: MailFileHash,
  name: MailFileName,
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  bytes: NonNegativeInt,
  caption: Schema.optionalKey(MailFileCaption),
  page: Schema.optionalKey(Schema.Struct({ title: ShortText, height: PositiveInt })),
});
export type MailFile = typeof MailFile.Type;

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

export const MailSaid = Schema.Struct({
  ...saidFields,
  files: Schema.Array(MailFile),
}).check(isAnswerable);
export type MailSaid = typeof MailSaid.Type;

export const MailSaidDraft = Schema.Struct({
  ...saidFields,
  files: Schema.optionalKey(Schema.Array(MailDraftFile)),
}).check(isAnswerable);
export type MailSaidDraft = typeof MailSaidDraft.Type;

export interface MailAsks {
  readonly questions: ReadonlyArray<MailQuestion>;
  readonly combined: ReadonlyArray<MailCombinedAnswer>;
}

type MaybeAsks = Pick<MailSaid, "questions" | "combined">;

export const mailAsks = (said: ReadonlyArray<MaybeAsks>): MailAsks => {
  const lastAsked = said.findLastIndex(({ questions }) => questions !== undefined);
  const sinceThen = said.slice(Math.max(lastAsked, 0));
  return {
    questions: said[lastAsked]?.questions ?? [],
    combined: sinceThen.findLast(({ combined }) => combined !== undefined)?.combined ?? [],
  };
};

export const mailWriteBackProblem = (
  earlier: ReadonlyArray<MaybeAsks>,
  said: MaybeAsks,
): string | null => {
  const used = new Set(earlier.flatMap(({ questions = [] }) => questions.map(({ id }) => id)));
  const reused = said.questions?.find(({ id }) => used.has(id));
  if (reused !== undefined) {
    return `This mail already has a question "${reused.id}": give the new one an id the mail hasn't used.`;
  }
  const { questions, combined } = mailAsks([...earlier, said]);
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
  origin: Schema.Literals(["internal", "external"]),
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
});
export type MailEnvelope = typeof MailEnvelope.Type;

export const MailOutcome = Schema.Literals(["answered", "done", "withdrawn", "returned"]);
export type MailOutcome = typeof MailOutcome.Type;

export const MailClosing = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("done"),
    closedAt: IsoDateTime,
    surface: MailSurface,
  }),
  Schema.Struct({ outcome: Schema.Literal("withdrawn"), closedAt: IsoDateTime }),
  Schema.Struct({
    outcome: Schema.Literal("returned"),
    closedAt: IsoDateTime,
    policyAgentWords: Schema.NonEmptyString,
  }),
]);
export type MailClosing = typeof MailClosing.Type;

const mailArrivals = [
  Schema.Struct({ reached: Schema.Literal("thread"), at: IsoDateTime }),
  Schema.Struct({
    reached: Schema.Literal("moved_thread"),
    at: IsoDateTime,
    thread: ScopedThreadRef,
  }),
  Schema.Struct({
    reached: Schema.Literal("nobody"),
    at: IsoDateTime,
    reason: Schema.Literals(["thread_deleted", "outside_client"]),
  }),
] as const;

export const MailArrival = Schema.Union(mailArrivals);
export type MailArrival = typeof MailArrival.Type;

export const MailDelivery = Schema.Union([
  Schema.Struct({ reached: Schema.Literal("not_yet") }),
  ...mailArrivals,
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

const userMessageFields = {
  ...messageFields,
  by: Schema.Literal("user"),
  lastSeen: MailSeq,
  surface: MailSurface,
  reply: MailReply,
};

export const MailUserMessage = Schema.Struct(userMessageFields);
export type MailUserMessage = typeof MailUserMessage.Type;

export const MailOrigin = Schema.Struct({
  arrivedOver: Schema.Union([
    Schema.Struct({ via: Schema.Literal("this_machine"), machine: Schema.String }),
    Schema.Struct({ via: Schema.Literal("link"), linkName: Schema.String }),
  ]),
  claimed: MailClaimedSender,
});
export type MailOrigin = typeof MailOrigin.Type;

export const MailStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("incoming"),
    waitsFor: Schema.Literals(["writer", "screener"]),
  }),
  Schema.Struct({ state: Schema.Literal("open") }),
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
  }),
]);
export type MailStatus = typeof MailStatus.Type;

export const MailBundle = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: ShortText,
  message: Schema.optionalKey(Schema.String),
});
export type MailBundle = typeof MailBundle.Type;

const mailSummaryFields = {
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
    files: Schema.Array(MailFileView),
  }),
  Schema.Struct({
    ...userMessageFields,
    undoUntil: Schema.optionalKey(IsoDateTime),
    delivery: MailDelivery,
  }),
]);
export type MailMessageView = typeof MailMessageView.Type;

export const MailDetail = Schema.Struct({
  ...mailSummaryFields,
  icon: ForwardCompatibleOptional(MailProjectIcon),
  originalTitle: Schema.String,
  written: Schema.NullOr(MailWritten),
  questions: Schema.Array(OpenMailQuestion),
  combined: Schema.Array(MailCombinedAnswer),
  predictions: Schema.Record(MailQuestionId, MailChoice),
  messages: Schema.NonEmptyArray(MailMessageView),
  about: Schema.Array(MailThreadRef),
  userAskedIn: Schema.optionalKey(MailThreadRef),
  closing: Schema.NullOr(MailClosing),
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
  ]),
});
export type MailStuck = typeof MailStuck.Type;

export const MailboxSnapshot = Schema.Struct({
  now: IsoDateTime,
  mails: Schema.Array(MailSummary),
  newIcons: MailIcons,
  counts: Schema.Struct({ open: NonNegativeInt, incoming: NonNegativeInt }),
  closedRevision: NonNegativeInt,
  stuck: Schema.Array(MailStuck),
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

export const MailPushSubscription = Schema.Struct({
  endpoint: MailPushEndpoint,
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
/** @public */
export const PEER_LINK_MAIL_ROUTE = PEER_LINK_MAIL_ROUTE_PREFIX;
/** @public */
export const PEER_LINK_MAIL_FILE_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/files/:sha256` as const;
/** @public */
export const PEER_LINK_MAIL_ANSWERS_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/answers`;
/** @public */
export const PEER_LINK_MAIL_WITHDRAW_ROUTE = `${PEER_LINK_MAIL_ROUTE_PREFIX}/withdraw`;
/** @public */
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

export const MailDeliverRequest = Schema.Struct({ envelope: MailEnvelope, key: MailKey });
export type MailDeliverRequest = typeof MailDeliverRequest.Type;

export const MailFileProgress = Schema.Struct({
  sha256: MailFileHash,
  state: MailFileState,
  receivedBytes: NonNegativeInt,
});
export type MailFileProgress = typeof MailFileProgress.Type;

export const MailDeliverResponse = Schema.Struct({ files: Schema.Array(MailFileProgress) });
export type MailDeliverResponse = typeof MailDeliverResponse.Type;

export const MailFileQuery = Schema.Struct({
  mailId: MailId,
  offset: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export type MailFileQuery = typeof MailFileQuery.Type;

export const MailAnswersRequest = Schema.Struct({
  asks: Schema.Array(
    Schema.Struct({
      ...MailAndKey.fields,
      after: NonNegativeInt,
      closedAt: Schema.NullOr(IsoDateTime),
    }),
  ).check(Schema.isMaxLength(MAIL_ANSWERS_ASK_MAX)),
  arrivals: Schema.Array(
    Schema.Struct({ ...MailAndKey.fields, messageId: MailMessageId, arrival: MailArrival }),
  ).check(Schema.isMaxLength(MAIL_ANSWERS_ASK_MAX)),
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
    }),
  ),
  notFound: Schema.Array(MailId),
});
export type MailAnswersResponse = typeof MailAnswersResponse.Type;

export const MailWithdrawRequest = MailAndKey;
export type MailWithdrawRequest = typeof MailWithdrawRequest.Type;

export const MailWithdrawResponse = Schema.Struct({ outcome: MailOutcome });
export type MailWithdrawResponse = typeof MailWithdrawResponse.Type;

export const MailRouteRefusal = Schema.Struct({
  refused: Schema.Literals([
    "mail_not_found",
    "invalid_mail",
    "wrong_offset",
    "wrong_hash",
    "not_available",
    "not_a_link",
    "link_read_only",
  ]),
  file: Schema.optionalKey(MailFileProgress),
});
export type MailRouteRefusal = typeof MailRouteRefusal.Type;
