import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "./chatAttachment.ts";
import { ComposerAction } from "./composerAction.ts";
import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  ImageCommentAnchor,
} from "./composerContext.ts";
import { MailCardId, MailResultRow } from "./mailCard.ts";
import { MailFile, MailFileName } from "./mailFile.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";

export const MAIL_REPLY_MAX_CHARS = 50_000;
export const MAIL_REPLY_MAX_COMMENTS = 100;
export const MAIL_REPLY_MAX_FILES = PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
export const MAIL_COMMENT_MAX_CHARS = COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS;

export const MailQuestionId = OrchestrationV2UserInputQuestion.fields.id;

const Words = Schema.String.check(Schema.isMaxLength(MAIL_COMMENT_MAX_CHARS));
const Quote = Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS));
const Beside = Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS));

export const MailAnswer = Schema.Union([
  Schema.Struct({ picked: Schema.Array(Schema.String) }),
  Schema.Struct({ typed: Words }),
]);
export type MailAnswer = typeof MailAnswer.Type;

export const MailAnswers = Schema.Record(MailQuestionId, MailAnswer);
export type MailAnswers = typeof MailAnswers.Type;

const { x, y, pin } = ImageCommentAnchor.fields;

export const MailCommentTarget = Schema.Union([
  Schema.Struct({
    what: Schema.Literal("picture"),
    file: MailFileName,
    x,
    y,
    pin,
    marked: Schema.optionalKey(MailFileName),
  }),
  Schema.Struct({
    what: Schema.Literal("text"),
    file: Schema.NullOr(MailFileName),
    heading: Schema.optionalKey(Beside),
    quote: Quote,
    start: NonNegativeInt,
    end: NonNegativeInt,
    prefix: Beside,
    suffix: Beside,
  }).check(Schema.makeFilter(({ start, end }) => end >= start || "`end` comes before `start`")),
  Schema.Struct({
    what: Schema.Literal("result"),
    card: MailCardId,
    row: MailResultRow.fields.id,
  }),
  Schema.Struct({
    what: Schema.Literal("html"),
    card: MailCardId,
    part: Schema.optionalKey(Beside),
    quote: Schema.optionalKey(Quote),
  }),
  Schema.Struct({ what: Schema.Literal("question"), question: MailQuestionId }),
]);
export type MailCommentTarget = typeof MailCommentTarget.Type;

export const MailComment = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: Words,
  seq: PositiveInt,
  on: MailCommentTarget,
});
export type MailComment = typeof MailComment.Type;

export const MailReply = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(MAIL_REPLY_MAX_CHARS)),
  action: Schema.optionalKey(
    Schema.Struct({ id: ComposerAction.fields.id, label: ComposerAction.fields.label }),
  ),
  answers: MailAnswers,
  comments: Schema.Array(MailComment).check(Schema.isMaxLength(MAIL_REPLY_MAX_COMMENTS)),
  files: Schema.Array(MailFile).check(Schema.isMaxLength(MAIL_REPLY_MAX_FILES)),
});
export type MailReply = typeof MailReply.Type;

export const MailReplyDraft = Schema.Struct({ reply: MailReply, savedAt: IsoDateTime });
export type MailReplyDraft = typeof MailReplyDraft.Type;
