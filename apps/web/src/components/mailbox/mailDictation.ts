import {
  type AskedInMail,
  mailAnswerVoiceOwnerKey,
  mailReplyVoiceOwnerKey,
  readSpokenAnswerDraft,
  resolveSpokenAnswerWrite,
  resolveSpokenReplyWrite,
  type WhyMailDictationNotKept,
} from "@t3tools/client-runtime/state/mailDictation";
import { withMailAnswer } from "@t3tools/client-runtime/state/mailReply";
import { MAIL_COMMENT_MAX_CHARS, type MailDetail } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { VoiceInputPersistentDraft } from "~/speech/useEnvironmentSpeechInput";
import { divertVoiceInput, whenVoiceOwnerIdle } from "~/speech/voiceInputSession";
import { mailboxEnvironment } from "~/state/mailbox";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { changeMailDraft, readLoadedMail, readMailDraft } from "./mailDraft";
import { isMailBeingAnswered } from "./mailSend";
import type { MailRef } from "./mailStorage";

export { type AskedInMail, mailAnswerVoiceOwnerKey, mailReplyVoiceOwnerKey };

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

function keepAnswerWords(asked: AskedInMail, words: string): WhyMailDictationNotKept | null {
  const { mailRef, question } = asked;
  const written = resolveSpokenAnswerWrite({
    mail: readLoadedMail(mailRef),
    asked,
    isBeingAnswered: isMailBeingAnswered(mailRef),
    readDraftText: (mail) => readMailDraft(mailRef, mail).text,
    words,
  });
  if (!written.ok) return written.why;
  if (written.target === "answer") {
    changeMailDraft(mailRef, (before) =>
      withMailAnswer(before, question.id, { typed: written.words }),
    );
    return null;
  }
  changeMailDraft(mailRef, (before) => ({ ...before, text: written.text }));
  return null;
}

function keepReplyWords(
  ref: MailRef,
  wasTheirs: boolean,
  text: string,
): WhyMailDictationNotKept | null {
  const written = resolveSpokenReplyWrite({
    mail: readLoadedMail(ref),
    wasTheirs,
    isBeingAnswered: isMailBeingAnswered(ref),
    text,
  });
  if (!written.ok) return written.why;
  changeMailDraft(ref, (before) => ({ ...before, text: written.text }));
  return null;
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
    tellNotKept: (why: WhyMailDictationNotKept, text: string) =>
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
    readStoredText: () =>
      readSpokenAnswerDraft(readLoadedMail(asked.mailRef), asked, (mail) =>
        readMailDraft(asked.mailRef, mail),
      ),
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
  return { ownerKey, persistentDraft };
}
