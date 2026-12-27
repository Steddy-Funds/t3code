import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { answerableMailQuestions } from "@t3tools/client-runtime/state/mailQuestions";
import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  isMailReplyEmpty,
  isUsersTurn,
  type MailChip,
  mailChips,
  type MailMessages,
  mailTakesDone,
  newestAgentSeq,
  nextShownSeq,
  openMailReply,
  replyWithChip,
  shownMailMessages,
  waitingAgentMessages,
  withMailAnswer,
} from "@t3tools/client-runtime/state/mailReply";
import {
  MAIL_REPLY_MAX_FILES,
  type MailAnswer,
  type MailDetail,
  mailOpenAsks,
  type MailReply,
  type MailReplyKind,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import {
  activeVoiceOwnerInGroup,
  isVoiceSendPending,
  type SpokenSubmission,
  useIsVoiceSendPending,
  whenVoiceOwnerIdle,
  withdrawVoiceSubmissions,
} from "~/speech/voiceInputSession";
import { mailboxEnvironment } from "~/state/mailbox";

import { toastManager } from "../ui/toast";
import {
  mailReplyVoiceOwnerKey,
  parseMailAnswerVoiceOwnerKey,
  useDivertOutsidePickedQuestion,
  useToastDraftChangedElsewhere,
  useToastLeftBeforeSending,
} from "./mailDictation";
import {
  captureMailDraftOutsideBaseline,
  changeMailDraft,
  hasOutsideDraftChange,
  mailDraftBasedOn,
  type MailDraftOutsideBaseline,
  mailKindAtSend,
  readLoadedMail,
  readMailDraft,
  restoreMailDraftKind,
  resumeMailDraft,
  useExternalMailDraftVersion,
  useMailDraft,
  useMailDraftKind,
} from "./mailDraft";
import { finishMail, type MailSendResult, sendMailReply, useIsMailSending } from "./mailSend";
import type { MailRef } from "./mailStorage";
import { addMailFiles, stopMailUpload, useMailUploads } from "./mailUploads";
import { useMailboxAway } from "./useMailboxAway";

export interface MailSendSnapshot {
  readonly reply: MailReply;
  readonly kind: MailReplyKind | undefined;
  readonly outsideBaseline: MailDraftOutsideBaseline;
}

export type MailReplyControl = ReturnType<typeof useMailReply>;

export function readMailTurn(
  mail: MailDetail,
  draft: MailReply,
  shownBefore: number,
  canAdvance: boolean,
) {
  const shownSeq = nextShownSeq(mail.messages, shownBefore, canAdvance);
  const messages = shownMailMessages(mail.messages, shownSeq);
  const seen = newestAgentSeq(messages);
  const waiting = waitingAgentMessages(mail.messages, shownSeq);
  const usersTurn = isUsersTurn(mail);
  const { questions } = mailOpenAsks(messages);
  const answerableQuestions = answerableMailQuestions(mail, questions);
  const reply = openMailReply(draft, answerableQuestions);
  return { shownSeq, messages, seen, waiting, usersTurn, questions, answerableQuestions, reply };
}

export function useAttachMailFiles() {
  const gt = useGT();
  const m = useMessages();
  return ({
    ref,
    messages,
    existingCount,
    files,
  }: {
    readonly ref: MailRef;
    readonly messages: MailMessages;
    readonly existingCount: number;
    readonly files: ReadonlyArray<File>;
  }): void => {
    if (files.length === 0) return;
    if (existingCount + files.length > MAIL_REPLY_MAX_FILES) {
      toastManager.add({
        type: "error",
        title: gt`${{ count: MAIL_REPLY_MAX_FILES }} files is the most for one message. Send it in two.`,
      });
      return;
    }
    addMailFiles(ref, messages, files, (file, error) =>
      toastManager.add({
        type: "error",
        title: gt`"${{ name: file.name }}" couldn't be attached`,
        description: errorDisplayMessage(error, m) ?? undefined,
      }),
    );
  };
}

export function useToastUnclearMailSend(isBundle = false) {
  const gt = useGT();
  return (what: "reply" | "done"): void => {
    toastManager.add({
      type: "warning",
      title: gt`Lost the connection while sending`,
      description:
        what === "done"
          ? isBundle
            ? gt`These mails may be closed already.`
            : gt`This mail may be closed already.`
          : gt`Your reply may have gone already. If it's still in the composer, send it again: it won't go twice.`,
    });
  };
}

export function useMailReply(
  ref: MailRef,
  mail: MailDetail,
  {
    refresh,
    onSent,
  }: { readonly refresh: () => void; readonly onSent: (staysOpen: boolean) => void },
) {
  const gt = useGT();
  const m = useMessages();
  const attachFiles = useAttachMailFiles();
  const toastUnclear = useToastUnclearMailSend();
  const toastLeftBeforeSending = useToastLeftBeforeSending();
  const toastDraftChangedElsewhere = useToastDraftChangedElsewhere();
  const divertOutsidePickedQuestion = useDivertOutsidePickedQuestion();
  const isMountedRef = useRef(false);
  const waitingSendRef = useRef<MailSendSnapshot | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a send that waits for dictation has to know whether they left the mail
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const draft = useMailDraft(ref, mail);
  const resume = useStableCallback(() => resumeMailDraft(ref));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft kept in this browser goes to the mailbox once its mail is read
  useEffect(resume, [resume]);
  const uploads = useMailUploads(ref);
  const sending = useIsMailSending(ref);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(ref.environmentId));
  const awayReason = useMailboxAway()?.says ?? null;
  const [shownBefore, setShownSeq] = useState(() => newestAgentSeq(mail.messages));
  const { shownSeq, messages, seen, waiting, usersTurn, questions, answerableQuestions, reply } =
    readMailTurn(mail, draft, shownBefore, isMailReplyEmpty(draft) && uploads.length === 0);
  if (shownSeq !== shownBefore) setShownSeq(shownSeq);

  const isEmpty = isMailReplyEmpty(reply);
  const { kind, flip } = useMailDraftKind(ref, mail, reply);
  const agent = mailAgentName(mail.origin);
  const change = (update: (reply: MailReply) => MailReply) => changeMailDraft(ref, update);

  const showWaiting = () => setShownSeq(newestAgentSeq(mail.messages));
  const tellMovedOn = (newest: number) => {
    setShownSeq((seq) => Math.max(seq, newest));
    refresh();
    toastManager.add({
      type: "info",
      title: gt`${{ agent }} wrote first`,
      description: gt`Nothing was sent. Read the new message, then send again.`,
    });
  };
  const settle = (result: MailSendResult) => {
    if (result.state === "sent") onSent(result.staysOpen === true);
    if (result.state === "moved_on") tellMovedOn(result.newest);
    if (result.state === "unclear") toastUnclear(result.what);
    if (result.state === "refused") {
      toastManager.add({
        type: "error",
        title: gt`"${{ mail: mail.title }}": not sent`,
        description: m(result.why),
      });
    }
  };
  const [failed, setFailed] = useState<{
    readonly message: string;
    readonly seen: number;
    readonly chip: MailChip | undefined;
    readonly draft: MailReply;
  } | null>(null);
  if (
    failed &&
    (uploads.length > 0 || failed.seen !== seen || !Equal.equals(failed.draft, reply))
  ) {
    setFailed(null);
  }
  const voiceGroup = mailReplyVoiceOwnerKey(ref.environmentId, mail);
  const voiceSendPending = useIsVoiceSendPending(voiceGroup);
  const externalDraftVersion = useExternalMailDraftVersion(ref);
  const withdrawSend = (snapshot: MailSendSnapshot) => {
    waitingSendRef.current = null;
    const chosen = snapshot.kind;
    if (chosen?.by === "user") {
      const owner = activeVoiceOwnerInGroup(voiceGroup);
      restoreMailDraftKind(ref, chosen);
      if (owner !== null) whenVoiceOwnerIdle(owner, () => restoreMailDraftKind(ref, chosen));
    }
    toastDraftChangedElsewhere();
  };
  const checkOutsideDraftChange = useStableCallback(
    (liveMail: MailDetail | null = readLoadedMail(ref), liveExternalVersion?: number): boolean => {
      const snapshot = waitingSendRef.current;
      if (snapshot === null || !isVoiceSendPending(voiceGroup)) return false;
      if (!hasOutsideDraftChange(ref, snapshot.outsideBaseline, liveMail, liveExternalVersion))
        return false;
      withdrawSend(snapshot);
      divertOutsidePickedQuestion(voiceGroup);
      withdrawVoiceSubmissions(new Set([voiceGroup]));
      return true;
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraws a waiting dictated Send when another device changes this mail's draft
  useEffect(() => {
    if (!voiceSendPending) {
      waitingSendRef.current = null;
      return;
    }
    checkOutsideDraftChange(mail, externalDraftVersion);
  }, [voiceSendPending, mail, externalDraftVersion, checkOutsideDraftChange]);
  const captureSendSnapshot = (): MailSendSnapshot => {
    const { action: _ignoredAction, ...captured } = openMailReply(
      readMailDraft(ref, mail),
      answerableQuestions,
    );
    const outsideBaseline = captureMailDraftOutsideBaseline(ref, mail);
    const snapshot = { reply: captured, kind, outsideBaseline };
    waitingSendRef.current = snapshot;
    return snapshot;
  };
  const send = useStableCallback(
    async (
      text: string,
      seen: number,
      chip?: MailChip,
      snapshot?: MailSendSnapshot,
      spoken?: SpokenSubmission,
      retry?: { draft: MailReply; unsigned: boolean },
    ) => {
      if (!isMountedRef.current) {
        toastLeftBeforeSending({ title: mail.title, areWordsKept: true });
        return;
      }
      const liveMail = readLoadedMail(ref);
      if (
        snapshot !== undefined &&
        hasOutsideDraftChange(ref, snapshot.outsideBaseline, liveMail)
      ) {
        if (waitingSendRef.current === snapshot) withdrawSend(snapshot);
        return;
      }
      waitingSendRef.current = null;
      const current = openMailReply(readMailDraft(ref, mail), answerableQuestions);
      if (retry && !Equal.equals(current, retry.draft)) {
        setFailed(null);
        return;
      }
      const { action: _ignoredAction, ...latest } = current;
      const base = snapshot?.reply ?? latest;
      let merged: MailReply;
      if (snapshot === undefined || spoken === undefined) {
        merged = { ...base, text };
      } else if (spoken.ownerKey === voiceGroup) {
        merged = spoken.diverted ? base : { ...base, text: spoken.text };
      } else {
        const spokenAnswer = parseMailAnswerVoiceOwnerKey(spoken.ownerKey);
        merged =
          !spoken.diverted &&
          spokenAnswer !== null &&
          spokenAnswer.environmentId === ref.environmentId &&
          spokenAnswer.mailId === ref.mailId
            ? withMailAnswer(base, spokenAnswer.questionId, { typed: spoken.text })
            : base;
      }
      const typed = chip ? replyWithChip(merged, chip) : merged;
      if (!canReply || awayReason !== null || uploads.length > 0 || isMailReplyEmpty(typed)) return;
      const newest = newestAgentSeq(mail.messages);
      if (seen < newest) return tellMovedOn(newest);
      const sendKind =
        mailKindAtSend(ref, mail, merged, snapshot?.kind) ??
        (chip ? mailKindAtSend(ref, mail, typed) : undefined);
      setFailed(null);
      const result = await sendMailReply(
        ref,
        mail,
        seen,
        typed,
        sendKind,
        retry?.unsigned,
        mailDraftBasedOn(ref, snapshot !== undefined ? (liveMail ?? mail) : mail),
      );
      if (result.state === "signing_failed") {
        if (snapshot?.kind?.by === "user") restoreMailDraftKind(ref, snapshot.kind);
        setFailed({ message: result.message, seen, chip, draft: { ...current, ...merged } });
        return;
      }
      settle(result);
    },
  );

  return {
    signing: {
      error: failed?.message,
      retry: (unsigned: boolean) => {
        if (failed)
          void send(reply.text, failed.seen, failed.chip, undefined, undefined, {
            draft: failed.draft,
            unsigned,
          });
      },
      dismiss: () => setFailed(null),
    },
    mailRef: ref,
    mail,
    agent,
    messages,
    waiting,
    showWaiting,
    questions,
    answerableQuestions,
    usersTurn,
    canReply,
    sending,
    awayReason,
    reply,
    kind,
    flip,
    isEmpty,
    uploads,
    chips: usersTurn ? mailChips(messages) : [],
    takesDone: isEmpty && uploads.length === 0 && mailTakesDone({ status: mail.status, messages }),
    setText: (text: string) => change((before) => ({ ...before, text })),
    setAnswer: (questionId: string, answer: MailAnswer | null) =>
      change((before) => withMailAnswer(before, questionId, answer)),
    removeFile: (name: string) => {
      if (!canReply || sending || isVoiceSendPending(voiceGroup)) return;
      change((before) => ({ ...before, files: before.files.filter((file) => file.name !== name) }));
    },
    addFiles: (files: ReadonlyArray<File>) => {
      if (!canReply || sending || isVoiceSendPending(voiceGroup)) return;
      attachFiles({
        ref,
        messages: mail.messages,
        existingCount: reply.files.length + uploads.length,
        files,
      });
    },
    stopUpload: (upload: (typeof uploads)[number]) => {
      if (isVoiceSendPending(voiceGroup)) return;
      stopMailUpload(ref, upload);
    },
    seen,
    captureSendSnapshot,
    checkOutsideDraftChange,
    send,
    finish: async () => settle(await finishMail(ref, seen)),
  };
}
