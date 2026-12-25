import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
} from "@t3tools/client-runtime/state/mailReply";
import { type MailAnswer, type MailDetail, mailOpenAsks, type MailReply } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { mailboxEnvironment } from "~/state/mailbox";

import { toastManager } from "../ui/toast";
import { changeMailDraft, type MailRef, useMailDraft } from "./mailDraft";
import { finishMail, type MailSendResult, sendMailReply, useIsMailSending } from "./mailSend";
import { addMailFiles, stopMailUpload, useMailUploads } from "./mailUploads";

export type MailReplyControl = ReturnType<typeof useMailReply>;

export function useMailReply(
  ref: MailRef,
  mail: MailDetail,
  { refresh, onSent }: { readonly refresh: () => void; readonly onSent: () => void },
) {
  const gt = useGT();
  const m = useMessages();
  const draft = useMailDraft(ref, mail);
  const uploads = useMailUploads(ref);
  const sending = useIsMailSending(ref);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(ref.environmentId));
  const [shownBefore, setShownSeq] = useState(() => newestAgentSeq(mail.messages));
  const shownSeq = nextShownSeq(
    mail.messages,
    shownBefore,
    isMailReplyEmpty(draft) && uploads.length === 0,
  );
  if (shownSeq !== shownBefore) setShownSeq(shownSeq);

  const messages = shownMailMessages(mail.messages, shownSeq);
  const waiting = waitingAgentMessages(mail.messages, shownSeq);
  const usersTurn = isUsersTurn(mail);
  const { questions } = mailOpenAsks(messages);
  const reply = openMailReply(draft, usersTurn ? questions : []);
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
  const settle = (result: MailSendResult) => {
    if (result.state === "sent") onSent();
    if (result.state === "moved_on") tellMovedOn(result.newest);
    if (result.state === "unclear") {
      toastManager.add({
        type: "warning",
        title: gt`Lost the connection while sending`,
        description: gt`Your reply may have gone already. If it's still in the composer, send it again: it won't go twice.`,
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
  const send = async (typed: MailReply) => {
    if (!canReply || uploads.length > 0 || isMailReplyEmpty(typed)) return;
    if (waiting.length > 0) return tellMovedOn(newestAgentSeq(mail.messages));
    settle(await sendMailReply(ref, mail, newestAgentSeq(messages), typed));
  };

  return {
    mailRef: ref,
    mail,
    agent,
    messages,
    waiting,
    showWaiting,
    questions,
    usersTurn,
    canReply,
    sending,
    reply,
    isEmpty,
    uploads,
    chips: usersTurn ? mailChips(messages) : [],
    takesDone: isEmpty && uploads.length === 0 && mailTakesDone({ status: mail.status, messages }),
    setText: (text: string) => change((before) => ({ ...before, text })),
    setAnswer: (questionId: string, answer: MailAnswer | null) =>
      change((before) => {
        const { [questionId]: _, ...others } = before.answers;
        return {
          ...before,
          answers: answer === null ? others : { ...others, [questionId]: answer },
        };
      }),
    removeFile: (name: string) =>
      change((before) => ({ ...before, files: before.files.filter((file) => file.name !== name) })),
    addFiles: (files: ReadonlyArray<File>) => {
      if (!canReply || sending || files.length === 0) return;
      addMailFiles(ref, mail.messages, files, (file, error) =>
        toastManager.add({
          type: "error",
          title: gt`"${{ name: file.name }}" couldn't be attached`,
          description: errorDisplayMessage(error, m) ?? undefined,
        }),
      );
    },
    stopUpload: (upload: (typeof uploads)[number]) => stopMailUpload(ref, upload),
    send: (text: string) => void send({ ...reply, text }),
    sendChip: (chip: MailChip, text: string) => void send(replyWithChip({ ...reply, text }, chip)),
    finish: async () => settle(await finishMail(ref, newestAgentSeq(messages))),
  };
}
