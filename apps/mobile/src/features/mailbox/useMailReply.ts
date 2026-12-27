import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  answerableMailQuestions,
  isPolicyOnlyReply,
} from "@t3tools/client-runtime/state/mailQuestions";
import {
  isMailReplyEmpty,
  isUsersTurn,
  type MailChip,
  mailChips,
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
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../lib/useStableCallback";
import {
  clearDeliveredUnclearNotices,
  clearKeyedBundleNotice,
  hasUnclearNoticeFor,
  isUnclearNoticeDelivered,
  mailNoticeKey,
  pushBundleNotice,
  setKeyedBundleNotice,
} from "./bundle/MailBundleNotice";
import { mailboxEnvironment } from "./mailboxState";
import {
  changeMailDraft,
  readMailDraft,
  resumeMailDraft,
  useIsMailDraftRestored,
  useMailDraft,
} from "./mailDraft";
import {
  finishMail,
  isMailSending,
  type MailSendResult,
  sendMailReply,
  unclearMessageIdsFor,
  useIsMailSending,
} from "./mailSend";
import type { MailRef } from "./mailStorage";
import type { LocalMailUploadFile } from "./mailUpload";
import {
  addMailFiles,
  isMailUploading,
  releaseMailUploadFiles,
  stopMailUpload,
  useIsMailUploading,
  useMailPreparingCount,
  useMailUploads,
} from "./mailUploads";
import { useMailboxAway } from "./useMailboxAway";

export interface MailReplyNotice {
  readonly tone: "default" | "danger";
  readonly message: string;
}

export type MailReplyControl = ReturnType<typeof useMailReply>;

export function readMailTurn(
  mail: MailDetail,
  draft: MailReply,
  shownBefore: number,
  showNewest: boolean,
) {
  const shownSeq = nextShownSeq(mail.messages, shownBefore, showNewest);
  const messages = shownMailMessages(mail.messages, shownSeq);
  const seen = newestAgentSeq(messages);
  const waiting = waitingAgentMessages(mail.messages, shownSeq);
  const usersTurn = isUsersTurn(mail);
  const { questions } = mailOpenAsks(messages);
  const answerableQuestions = answerableMailQuestions(mail, questions);
  const reply = openMailReply(draft, answerableQuestions);
  return {
    shownSeq,
    messages,
    seen,
    waiting,
    usersTurn,
    questions,
    answerableQuestions,
    reply,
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
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks unmount so an in-flight signing failure still alerts the user globally
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const draft = useMailDraft(ref, mail);
  const draftRestored = useIsMailDraftRestored(ref);
  const resume = useStableCallback(() => resumeMailDraft(ref));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft kept on this device goes to the mailbox once its mail is read and disk storage finishes hydrating
  useEffect(() => {
    if (draftRestored) resume();
  }, [draftRestored, resume]);
  const uploads = useMailUploads(ref);
  const preparingCount = useMailPreparingCount(ref);
  const uploading = useIsMailUploading(ref);
  const sending = useIsMailSending(ref);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(ref.environmentId));
  const awayReason = useMailboxAway(ref.environmentId)?.says ?? null;
  const noticeKey = mailNoticeKey(ref);
  const [notice, setNotice] = useState<MailReplyNotice | null>(null);
  const [shownBefore, setShownSeq] = useState(() => newestAgentSeq(mail.messages));
  if (
    hasUnclearNoticeFor(ref.environmentId, [ref.mailId]) &&
    isUnclearNoticeDelivered(ref.environmentId, [mail])
  ) {
    queueMicrotask(() => clearDeliveredUnclearNotices(ref.environmentId, [mail]));
  }
  const turn = readMailTurn(mail, draft, shownBefore, isMailReplyEmpty(draft) && !uploading);
  if (turn.shownSeq !== shownBefore) setShownSeq(turn.shownSeq);

  const { messages, seen, waiting, usersTurn, questions, answerableQuestions, reply } = turn;
  const isEmpty = isMailReplyEmpty(reply);
  const agent = mailAgentName(mail.origin);
  const change = (update: (reply: MailReply) => MailReply) => {
    if (!canReply || isMailSending(ref)) return;
    changeMailDraft(ref, update);
  };

  const showWaiting = () => {
    setNotice(null);
    setShownSeq(newestAgentSeq(mail.messages));
  };

  const tellMovedOn = (newest: number) => {
    setShownSeq((seq) => Math.max(seq, newest));
    refresh();
    setNotice({
      tone: "default",
      message: `${gt`${{ agent }} wrote first`}. ${gt`Nothing was sent. Read the new message, then send again.`}`,
    });
  };

  const settle = (result: MailSendResult, staysOpen = false) => {
    if (result.state === "sent") {
      setNotice(null);
      clearKeyedBundleNotice(noticeKey);
      onSent(staysOpen);
      return;
    }
    if (result.state === "moved_on") {
      clearKeyedBundleNotice(noticeKey);
      tellMovedOn(result.newest);
      return;
    }
    if (result.state === "unclear") {
      setNotice(null);
      setKeyedBundleNotice(noticeKey, {
        tone: "warning",
        title: gt`Lost the connection while sending`,
        description:
          result.what === "done"
            ? gt`This mail may be closed already.`
            : gt`Your reply may have gone already. If it's still in the composer, send it again: it won't go twice.`,
        unclearTrack: {
          environmentId: ref.environmentId,
          mailIds: [ref.mailId],
          ...(result.what === "reply"
            ? { messageIds: unclearMessageIdsFor(ref.environmentId, [ref.mailId]) }
            : {}),
        },
      });
      return;
    }
    if (result.state === "refused") {
      clearKeyedBundleNotice(noticeKey);
      setNotice({
        tone: "danger",
        message: `${gt`"${{ mail: mail.title }}": not sent`}. ${m(result.why)}`,
      });
    }
  };

  const [failed, setFailed] = useState<{
    readonly message: string;
    readonly seen: number;
    readonly chip: MailChip | undefined;
    readonly draft: MailReply;
  } | null>(null);
  if (failed && (uploading || failed.seen !== seen || !Equal.equals(failed.draft, reply))) {
    setFailed(null);
  }

  const send = useStableCallback(
    async (
      text: string,
      atSeen: number,
      chip?: MailChip,
      retry?: { readonly draft: MailReply; readonly unsigned: boolean },
    ) => {
      const latest = openMailReply(readMailDraft(ref, mail), answerableQuestions);
      if (retry && !Equal.equals(latest, retry.draft)) {
        setFailed(null);
        return;
      }
      const merged = { ...latest, text };
      const typed = chip ? replyWithChip(merged, chip) : merged;
      if (
        !canReply ||
        awayReason !== null ||
        isMailSending(ref) ||
        isMailUploading(ref) ||
        isMailReplyEmpty(typed)
      ) {
        return;
      }
      const newest = newestAgentSeq(mail.messages);
      if (atSeen < newest) return tellMovedOn(newest);
      setNotice(null);
      setFailed(null);
      const result = await sendMailReply(
        ref,
        mail,
        atSeen,
        typed,
        retry?.unsigned ?? false,
        retry !== undefined && !retry.unsigned,
      );
      if (result.state === "signing_failed") {
        const message = typeof result.message === "string" ? result.message : m(result.message);
        if (!mountedRef.current) {
          pushBundleNotice({
            tone: "danger",
            title: gt`"${{ mail: mail.title }}": not sent`,
            description: message,
          });
          return;
        }
        setFailed({ message, seen: atSeen, chip, draft: merged });
        return;
      }
      settle(result, isPolicyOnlyReply(messages, typed));
    },
  );

  return {
    signing: {
      error: failed?.message,
      retry: (unsigned: boolean) => {
        if (failed) {
          void send(reply.text, failed.seen, failed.chip, { draft: failed.draft, unsigned });
        }
      },
      dismiss: () => setFailed(null),
    },
    mailRef: ref,
    mail,
    agent,
    messages,
    seen,
    waiting,
    showWaiting,
    questions,
    answerableQuestions,
    usersTurn,
    canReply,
    awayReason,
    sending,
    reply,
    isEmpty,
    uploads,
    preparingCount,
    uploading,
    notice,
    dismissNotice: () => setNotice(null),
    setNoticeError: (message: string) => setNotice({ tone: "danger", message }),
    chips: usersTurn ? mailChips(messages) : [],
    takesDone: isEmpty && !uploading && mailTakesDone({ status: mail.status, messages }),
    setText: (text: string) => change((before) => ({ ...before, text })),
    setAnswer: (questionId: string, answer: MailAnswer | null) =>
      change((before) => withMailAnswer(before, questionId, answer)),
    removeFile: (name: string) =>
      change((before) => ({
        ...before,
        files: before.files.filter((file) => file.name !== name),
      })),
    addFiles: (files: ReadonlyArray<LocalMailUploadFile>, pickerError?: string | null) => {
      if (!canReply || sending || isMailSending(ref) || files.length === 0) {
        releaseMailUploadFiles(files);
        if (pickerError) setNotice({ tone: "danger", message: pickerError });
        return;
      }
      if (reply.files.length + uploads.length + files.length > MAIL_REPLY_MAX_FILES) {
        releaseMailUploadFiles(files);
        setNotice({
          tone: "danger",
          message: gt`${{ count: MAIL_REPLY_MAX_FILES }} files is the most for one message. Send it in two.`,
        });
        return;
      }
      setNotice(pickerError ? { tone: "danger", message: pickerError } : null);
      addMailFiles(ref, mail.messages, files, (file, error) => {
        const detail = errorDisplayMessage(error, m);
        pushBundleNotice({
          tone: "danger",
          title: gt`"${{ name: file.name }}" couldn't be attached`,
          ...(detail ? { description: detail } : {}),
        });
      });
    },
    stopUpload: (upload: (typeof uploads)[number]) => stopMailUpload(ref, upload),
    send,
    finish: async () => {
      if (!canReply || awayReason !== null || isMailSending(ref) || isMailUploading(ref)) return;
      setNotice(null);
      settle(await finishMail(ref, seen));
    },
  };
}
