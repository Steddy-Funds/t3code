import {
  type EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  type MailDetail,
  type MailId,
  mailOpenAsks,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";

import { bundleVoiceOwnerKey, composeBundleRowText } from "./mailBundle.ts";
import { canAnswerMailQuestion } from "./mailQuestions.ts";
import { isUsersTurn } from "./mailReply.ts";

export interface AskedInMail {
  readonly mailRef: {
    readonly environmentId: EnvironmentId;
    readonly mailId: MailId;
  };
  readonly mailTitle: string;
  readonly seq: number;
  readonly question: OpenMailQuestion;
}

export type WhyMailDictationNotKept = "too_long" | "not_theirs" | "unknown";

export const mailAnswerVoiceOwnerKey = ({
  mailRef: { environmentId, mailId },
  seq,
  question,
}: Pick<AskedInMail, "mailRef" | "seq" | "question">): string =>
  JSON.stringify(["mail-answer", environmentId, mailId, seq, question.id]);

export function mailReplyVoiceOwnerKey(
  environmentId: EnvironmentId,
  mail: Pick<MailDetail, "id" | "status" | "bundle">,
): string {
  const openBundleId = mail.status.state === "open" ? mail.bundle?.id : undefined;
  return openBundleId === undefined
    ? JSON.stringify(["mail-reply", environmentId, mail.id])
    : bundleVoiceOwnerKey(environmentId, openBundleId);
}

export const isBundleMailTheirs = ({ status }: Pick<MailDetail, "status">): boolean =>
  status.state === "open" || status.state === "delayed";

const isNewestMailQuestionAsk = (
  mail: Pick<MailDetail, "messages">,
  { seq, question }: Pick<AskedInMail, "seq" | "question">,
): boolean =>
  mail.messages.findLast(
    (message) => message.by === "agent" && message.questions?.some(({ id }) => id === question.id),
  )?.seq === seq;

const isMailQuestionStillAsked = (
  mail: MailDetail,
  asked: Pick<AskedInMail, "seq" | "question">,
): boolean =>
  isNewestMailQuestionAsk(mail, asked) &&
  mailOpenAsks(mail.messages).questions.some(({ id }) => id === asked.question.id) &&
  canAnswerMailQuestion(mail, asked.question);

export function readSpokenAnswerDraft(
  mail: MailDetail | null,
  asked: Pick<AskedInMail, "seq" | "question">,
  readDraft: (loaded: MailDetail) => MailReply,
): string {
  if (mail === null || !isNewestMailQuestionAsk(mail, asked)) return "";
  const answer = readDraft(mail).answers[asked.question.id];
  return answer !== undefined && "typed" in answer ? answer.typed : "";
}

export function resolveSpokenAnswerWrite({
  mail,
  asked,
  isBeingAnswered,
  readDraftText,
  words,
}: {
  readonly mail: MailDetail | null;
  readonly asked: Pick<AskedInMail, "seq" | "question">;
  readonly isBeingAnswered: boolean;
  readonly readDraftText: (loaded: MailDetail) => string;
  readonly words: string;
}):
  | { readonly ok: true; readonly target: "answer"; readonly words: string }
  | { readonly ok: true; readonly target: "reply"; readonly text: string }
  | { readonly ok: false; readonly why: WhyMailDictationNotKept } {
  if (mail === null) return { ok: false, why: "unknown" };
  if (isBeingAnswered) return { ok: false, why: "not_theirs" };
  if (isMailQuestionStillAsked(mail, asked)) {
    if (words.length > MAIL_COMMENT_MAX_CHARS) return { ok: false, why: "too_long" };
    return { ok: true, target: "answer", words };
  }
  if (!isUsersTurn(mail)) return { ok: false, why: "not_theirs" };
  const existing = readDraftText(mail);
  const text =
    mail.bundle !== undefined
      ? composeBundleRowText(existing, words)
      : composeBundleRowText(words, existing);
  if (text.length > MAIL_REPLY_MAX_CHARS) return { ok: false, why: "too_long" };
  return { ok: true, target: "reply", text };
}

export function resolveSpokenReplyWrite({
  mail,
  wasTheirs,
  isBeingAnswered,
  text,
}: {
  readonly mail: MailDetail | null;
  readonly wasTheirs: boolean;
  readonly isBeingAnswered: boolean;
  readonly text: string;
}):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly why: Exclude<WhyMailDictationNotKept, "unknown"> } {
  if (isBeingAnswered || (wasTheirs && mail !== null && !isUsersTurn(mail))) {
    return { ok: false, why: "not_theirs" };
  }
  if (text.length > MAIL_REPLY_MAX_CHARS) return { ok: false, why: "too_long" };
  return { ok: true, text };
}
