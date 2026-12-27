import { canAnswerMailQuestion } from "@t3tools/client-runtime/state/mailQuestions";
import { isUsersTurn, withMailAnswer } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  type MailDetail,
  mailOpenAsks,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { VoiceInputPersistentDraft } from "~/speech/useEnvironmentSpeechInput";
import {
  activeVoiceOwnerInGroup,
  divertVoiceInput,
  whenVoiceOwnerIdle,
} from "~/speech/voiceInputSession";
import { mailboxEnvironment } from "~/state/mailbox";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { bundleVoiceOwnerKey, composeBundleRowText } from "./bundle/mailBundle.logic";
import { changeMailDraft, readLoadedMail, readMailDraft } from "./mailDraft";
import { isMailBeingAnswered } from "./mailSend";
import type { MailRef } from "./mailStorage";

export interface AskedInMail {
  readonly mailRef: MailRef;
  readonly mailTitle: string;
  readonly seq: number;
  readonly question: OpenMailQuestion;
}

export const mailAnswerVoiceOwnerKey = ({
  mailRef: { environmentId, mailId },
  seq,
  question,
}: AskedInMail): string => JSON.stringify(["mail-answer", environmentId, mailId, seq, question.id]);

export function parseMailAnswerVoiceOwnerKey(ownerKey: string): {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailRef["mailId"];
  readonly seq: number;
  readonly questionId: string;
} | null {
  try {
    const parsed: unknown = JSON.parse(ownerKey);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 5 ||
      parsed[0] !== "mail-answer" ||
      typeof parsed[1] !== "string" ||
      typeof parsed[2] !== "string" ||
      typeof parsed[3] !== "number" ||
      typeof parsed[4] !== "string"
    ) {
      return null;
    }
    return {
      environmentId: parsed[1] as EnvironmentId,
      mailId: parsed[2] as MailRef["mailId"],
      seq: parsed[3],
      questionId: parsed[4],
    };
  } catch {
    return null;
  }
}

export function mailReplyVoiceOwnerKey(environmentId: EnvironmentId, mail: MailDetail): string {
  const openBundleId = mail.status.state === "open" ? mail.bundle?.id : undefined;
  return openBundleId === undefined
    ? JSON.stringify(["mail-reply", environmentId, mail.id])
    : bundleVoiceOwnerKey(environmentId, openBundleId);
}

export function toastUnsavedWords({
  title,
  text,
  copyLabel,
}: {
  readonly title: string;
  readonly text: string;
  readonly copyLabel: string;
}): void {
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "warning",
      title,
      description: text,
      timeout: 0,
      actionProps: {
        children: copyLabel,
        onClick: () => {
          void navigator.clipboard
            ?.writeText(text)
            .then(() => toastManager.close(toastId))
            .catch(() => undefined);
        },
      },
      data: { fullDescription: true },
    }),
  );
}

export function useToastDraftChangedElsewhere() {
  const gt = useGT();
  return (): void => {
    toastManager.add({
      type: "info",
      title: gt`Your answer changed on another device, so it wasn't sent.`,
    });
  };
}

export function useDivertOutsidePickedQuestion() {
  const gt = useGT();
  return (group: string): void => {
    const activeOwner = activeVoiceOwnerInGroup(group);
    if (activeOwner === null) return;
    const parsed = parseMailAnswerVoiceOwnerKey(activeOwner);
    if (parsed === null) return;
    const answer = readMailDraft({
      environmentId: parsed.environmentId,
      mailId: parsed.mailId,
    }).answers[parsed.questionId];
    if (answer !== undefined && "picked" in answer) {
      divertVoiceInput(activeOwner, (text) =>
        toastUnsavedWords({
          title: gt`Couldn't save dictated reply`,
          text,
          copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
        }),
      );
    }
  };
}

export function useToastLeftBeforeSending() {
  const gt = useGT();
  return ({
    title,
    areWordsKept,
  }: {
    readonly title: string;
    readonly areWordsKept: boolean;
  }): void => {
    toastManager.add({
      type: "info",
      title: gt`Nothing was sent`,
      description: areWordsKept
        ? gt`You left "${{ bundle: title }}" before dictation finished. Your words were kept in the draft.`
        : gt`You left "${{ bundle: title }}" before dictation finished.`,
    });
  };
}

const isNewestAsk = (mail: MailDetail, { seq, question }: AskedInMail): boolean =>
  mail.messages.findLast(
    (message) => message.by === "agent" && message.questions?.some(({ id }) => id === question.id),
  )?.seq === seq;

const isStillAsked = (mail: MailDetail, asked: AskedInMail): boolean =>
  isNewestAsk(mail, asked) &&
  mailOpenAsks(mail.messages).questions.some(({ id }) => id === asked.question.id) &&
  canAnswerMailQuestion(mail, asked.question);

type WhyNotKept = "too_long" | "not_theirs" | "unknown";

function writeReplyText(ref: MailRef, text: string): WhyNotKept | null {
  if (text.length > MAIL_REPLY_MAX_CHARS) return "too_long";
  changeMailDraft(ref, (before) => ({ ...before, text }));
  return null;
}

function keepAnswerWords(asked: AskedInMail, words: string): WhyNotKept | null {
  const { mailRef, question } = asked;
  const mail = readLoadedMail(mailRef);
  if (mail === null) return "unknown";
  if (isMailBeingAnswered(mailRef)) return "not_theirs";
  if (isStillAsked(mail, asked)) {
    if (words.length > MAIL_COMMENT_MAX_CHARS) return "too_long";
    changeMailDraft(mailRef, (before) => withMailAnswer(before, question.id, { typed: words }));
    return null;
  }
  if (!isUsersTurn(mail)) return "not_theirs";
  const { text } = readMailDraft(mailRef, mail);
  return writeReplyText(
    mailRef,
    mail.bundle !== undefined
      ? composeBundleRowText(text, words)
      : composeBundleRowText(words, text),
  );
}

function keepReplyWords(ref: MailRef, wasTheirs: boolean, text: string): WhyNotKept | null {
  const mail = readLoadedMail(ref);
  if (isMailBeingAnswered(ref) || (wasTheirs && mail !== null && !isUsersTurn(mail)))
    return "not_theirs";
  return writeReplyText(ref, text);
}

function useWordKeeper({
  mailRef: { environmentId, mailId },
  mailTitle,
  ownerKey,
}: {
  readonly mailRef: MailRef;
  readonly mailTitle: string;
  readonly ownerKey: string;
}) {
  const gt = useGT();
  const router = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a mail they left stays current until the words spoken for it are written out
  useEffect(() => {
    const release = appAtomRegistry.mount(
      mailboxEnvironment.mail({ environmentId, input: { mailId } }),
    );
    return () => whenVoiceOwnerIdle(ownerKey, release);
  }, [environmentId, mailId, ownerKey]);
  return {
    tellNotKept: (why: WhyNotKept, text: string) =>
      toastUnsavedWords({
        title:
          why === "too_long"
            ? gt`Couldn't save dictated reply: too long for one message`
            : why === "not_theirs"
              ? gt`"${{ mail: mailTitle }}" can't be answered any more`
              : gt`Couldn't save dictated reply`,
        text,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      }),
    open: () => void router.navigate({ to: "/mailbox/$mailId", params: { mailId } }),
  };
}

export function useSpokenAnswer(asked: AskedInMail) {
  const ownerKey = mailAnswerVoiceOwnerKey(asked);
  const { tellNotKept, open } = useWordKeeper({ ...asked, ownerKey });
  const persistentDraft: VoiceInputPersistentDraft = {
    endsOnLeave: true,
    readStoredText: () => {
      const mail = readLoadedMail(asked.mailRef);
      if (mail === null || !isNewestAsk(mail, asked)) return "";
      const answer = readMailDraft(asked.mailRef, mail).answers[asked.question.id];
      return answer !== undefined && "typed" in answer ? answer.typed : "";
    },
    commitStoredText: (words) => {
      const why = keepAnswerWords(asked, words);
      if (why !== null) tellNotKept(why, words);
      return why === null;
    },
    open,
  };
  const fitsAnswer = (words: string): boolean => {
    if (words.length <= MAIL_COMMENT_MAX_CHARS) return true;
    tellNotKept("too_long", words);
    return false;
  };
  return { ownerKey, persistentDraft, fitsAnswer };
}

export function useSetSpokenWordsAside() {
  const gt = useGT();
  return (asked: AskedInMail): void =>
    divertVoiceInput(mailAnswerVoiceOwnerKey(asked), (text) =>
      toastUnsavedWords({
        title: gt`You picked an option, so these words weren't used`,
        text,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      }),
    );
}

export function useSpokenReply({
  mailRef,
  mail,
  isTheirs,
}: {
  readonly mailRef: MailRef;
  readonly mail: MailDetail;
  readonly isTheirs: boolean;
}) {
  const ownerKey = mailReplyVoiceOwnerKey(mailRef.environmentId, mail);
  const { tellNotKept, open } = useWordKeeper({ mailRef, mailTitle: mail.title, ownerKey });
  const persistentDraft: VoiceInputPersistentDraft = {
    endsOnLeave: true,
    readStoredText: () => readMailDraft(mailRef).text,
    commitStoredText: (text) => {
      const why = keepReplyWords(mailRef, isTheirs, text);
      if (why !== null) tellNotKept(why, text);
      return why === null;
    },
    open,
  };
  const fitsReply = (text: string): boolean => {
    if (text.length <= MAIL_REPLY_MAX_CHARS) return true;
    tellNotKept("too_long", text);
    return false;
  };
  return { ownerKey, persistentDraft, fitsReply };
}
