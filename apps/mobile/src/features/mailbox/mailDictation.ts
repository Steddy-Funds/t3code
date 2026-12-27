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
import {
  type EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  type MailDetail,
  type MailId,
} from "@t3tools/contracts";
import { StackActions, useFocusEffect } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useCallback } from "react";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import type { VoiceInputPersistentDraft } from "../voice-input/useVoiceInputController";
import { divertVoiceInput, whenVoiceOwnerIdle } from "../voice-input/VoiceInputProvider";
import { pushBundleNotice } from "./bundle/MailBundleNotice";
import { mailboxEnvironment } from "./mailboxState";
import { changeMailDraft, readLoadedMail, readMailDraft } from "./mailDraft";
import { isMailBeingAnswered } from "./mailSend";
import type { MailRef } from "./mailStorage";

export { type AskedInMail, mailReplyVoiceOwnerKey };

export function notifyUnsavedSpokenWords({
  title,
  text,
  copyLabel,
}: {
  readonly title: string;
  readonly text: string;
  readonly copyLabel: string;
}): void {
  pushBundleNotice({
    tone: "warning",
    title,
    description: text,
    copyText: text,
    copyLabel,
    copyTarget: "spoken words",
  });
}

export function useNotifyLeftBeforeSending() {
  const gt = useGT();
  return ({
    title,
    areWordsKept,
  }: {
    readonly title: string;
    readonly areWordsKept: boolean;
  }): void => {
    pushBundleNotice({
      tone: "default",
      title: gt`Nothing was sent`,
      description: areWordsKept
        ? gt`You left "${{ bundle: title }}" before dictation finished. Your words were kept in the draft.`
        : gt`You left "${{ bundle: title }}" before dictation finished.`,
    });
  };
}

export function openMailForVoice(environmentId: EnvironmentId, mailId: MailId): void {
  if (!rootNavigationRef.isReady()) return;
  const root = rootNavigationRef.getRootState();
  if (!root) return;
  const params = { environmentId: String(environmentId), mailId: String(mailId) };
  const { routes, index } = root;
  const at = routes.findLastIndex((entry) => {
    if (entry.name !== "Mail") return false;
    const entryParams = entry.params as
      | { readonly environmentId?: string; readonly mailId?: string }
      | undefined;
    return (
      entryParams?.mailId === params.mailId &&
      (entryParams.environmentId === undefined ||
        entryParams.environmentId === params.environmentId)
    );
  });
  if (at !== -1) {
    if (at !== index) rootNavigationRef.dispatch(StackActions.pop(index - at));
    return;
  }
  rootNavigationRef.dispatch(StackActions.push("Mail", params));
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
  useFocusEffect(
    useCallback(() => {
      const release = appAtomRegistry.mount(
        mailboxEnvironment.mail({ environmentId, input: { mailId } }),
      );
      return () => whenVoiceOwnerIdle(ownerKey, release);
    }, [environmentId, mailId, ownerKey]),
  );
  return {
    tellNotKept: (why: WhyMailDictationNotKept, text: string) =>
      notifyUnsavedSpokenWords({
        title:
          why === "too_long"
            ? gt`Couldn't save dictated reply: too long for one message`
            : why === "not_theirs"
              ? gt`"${{ mail: mailTitle }}" can't be answered any more`
              : gt`Couldn't save dictated reply`,
        text,
        copyLabel: gt({ context: "verb, copies text to the clipboard" })`Copy`,
      }),
    open: () => openMailForVoice(environmentId, mailId),
  };
}

export function useSpokenAnswer(asked: AskedInMail) {
  const ownerKey = mailAnswerVoiceOwnerKey(asked);
  const { tellNotKept, open } = useWordKeeper({ ...asked, ownerKey });
  const persistentDraft: VoiceInputPersistentDraft = {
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
      notifyUnsavedSpokenWords({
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
    readStoredText: () => readMailDraft(mailRef).text,
    commitStoredText: (text) => {
      const why = keepReplyWords(mailRef, isTheirs, text);
      if (why !== null) tellNotKept(why, text);
      return why === null;
    },
    open,
  };
  const fitsReply = (words: string): boolean => {
    if (words.length <= MAIL_REPLY_MAX_CHARS) return true;
    tellNotKept("too_long", words);
    return false;
  };
  return { ownerKey, persistentDraft, fitsReply };
}
