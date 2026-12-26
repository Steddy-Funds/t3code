import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  answerableMailQuestions,
  isPolicyOnlyReply,
} from "@t3tools/client-runtime/state/mailQuestions";
import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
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
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { mailboxEnvironment } from "~/state/mailbox";

import { toastManager } from "../ui/toast";
import { changeMailDraft, readMailDraft, resumeMailDraft, useMailDraft } from "./mailDraft";
import { finishMail, type MailSendResult, sendMailReply, useIsMailSending } from "./mailSend";
import type { MailRef } from "./mailStorage";
import { addMailFiles, stopMailUpload, useMailUploads } from "./mailUploads";
import { useMailboxAway } from "./useMailboxAway";

export type MailReplyControl = ReturnType<typeof useMailReply>;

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
  const draft = useMailDraft(ref, mail);
  const resume = useStableCallback(() => resumeMailDraft(ref));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft kept in this browser goes to the mailbox once its mail is read
  useEffect(resume, [resume]);
  const uploads = useMailUploads(ref);
  const sending = useIsMailSending(ref);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(ref.environmentId));
  const awayReason = useMailboxAway()?.says ?? null;
  const [shownBefore, setShownSeq] = useState(() => newestAgentSeq(mail.messages));
  const shownSeq = nextShownSeq(
    mail.messages,
    shownBefore,
    isMailReplyEmpty(draft) && uploads.length === 0,
  );
  if (shownSeq !== shownBefore) setShownSeq(shownSeq);

  const messages = shownMailMessages(mail.messages, shownSeq);
  const seen = newestAgentSeq(messages);
  const waiting = waitingAgentMessages(mail.messages, shownSeq);
  const usersTurn = isUsersTurn(mail);
  const { questions } = mailOpenAsks(messages);
  const answerableQuestions = answerableMailQuestions(mail, questions);
  const reply = openMailReply(draft, answerableQuestions);
  const isEmpty = isMailReplyEmpty(reply);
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
  const settle = (result: MailSendResult, staysOpen = false) => {
    if (result.state === "sent") onSent(staysOpen);
    if (result.state === "moved_on") tellMovedOn(result.newest);
    if (result.state === "unclear") {
      toastManager.add({
        type: "warning",
        title: gt`Lost the connection while sending`,
        description:
          result.what === "done"
            ? gt`This mail may be closed already.`
            : gt`Your reply may have gone already. If it's still in the composer, send it again: it won't go twice.`,
      });
    }
    if (result.state === "refused") {
      toastManager.add({
        type: "error",
        title: gt`"${{ mail: mail.title }}": not sent`,
        description: m(result.why),
      });
    }
  };
  const send = useStableCallback(async (text: string, seen: number, chip?: MailChip) => {
    const latest = openMailReply(readMailDraft(ref, mail), answerableQuestions);
    const typed = chip ? replyWithChip({ ...latest, text }, chip) : { ...latest, text };
    if (!canReply || awayReason !== null || uploads.length > 0 || isMailReplyEmpty(typed)) return;
    const newest = newestAgentSeq(mail.messages);
    if (seen < newest) return tellMovedOn(newest);
    settle(await sendMailReply(ref, mail, seen, typed), isPolicyOnlyReply(messages, typed));
  });

  return {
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
    isEmpty,
    uploads,
    chips: usersTurn ? mailChips(messages) : [],
    takesDone: isEmpty && uploads.length === 0 && mailTakesDone({ status: mail.status, messages }),
    setText: (text: string) => change((before) => ({ ...before, text })),
    setAnswer: (questionId: string, answer: MailAnswer | null) =>
      change((before) => withMailAnswer(before, questionId, answer)),
    removeFile: (name: string) =>
      change((before) => ({ ...before, files: before.files.filter((file) => file.name !== name) })),
    addFiles: (files: ReadonlyArray<File>) => {
      if (!canReply || sending || files.length === 0) return;
      if (reply.files.length + uploads.length + files.length > MAIL_REPLY_MAX_FILES) {
        toastManager.add({
          type: "error",
          title: gt`${{ count: MAIL_REPLY_MAX_FILES }} files is the most for one message. Send it in two.`,
        });
        return;
      }
      addMailFiles(ref, mail.messages, files, (file, error) =>
        toastManager.add({
          type: "error",
          title: gt`"${{ name: file.name }}" couldn't be attached`,
          description: errorDisplayMessage(error, m) ?? undefined,
        }),
      );
    },
    stopUpload: (upload: (typeof uploads)[number]) => stopMailUpload(ref, upload),
    seen,
    send,
    finish: async () => settle(await finishMail(ref, seen)),
  };
}
