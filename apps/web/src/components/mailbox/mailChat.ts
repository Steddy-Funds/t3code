import type { EnvironmentId, MailDetail, MailId, MailMessageId } from "@t3tools/contracts";
import { create } from "zustand";

import type { MailRef } from "./mailStorage";

type ChatInView = MailRef & { readonly messageIds: ReadonlySet<MailMessageId> };
const useChat = create<{ readonly chat: ChatInView | null }>(() => ({ chat: null }));

const chatFor = (chat: ChatInView | null, environmentId: EnvironmentId, mailId: string | null) =>
  chat?.environmentId === environmentId && chat.mailId === mailId ? chat : null;

export function rememberChat(ref: MailRef, messageId: MailMessageId) {
  const previous = chatFor(useChat.getState().chat, ref.environmentId, ref.mailId);
  useChat.setState({ chat: { ...ref, messageIds: new Set(previous?.messageIds).add(messageId) } });
}

export const useChatInView = (environmentId: EnvironmentId, mailId: string | null) =>
  useChat(({ chat }) => chatFor(chat, environmentId, mailId));

export function lateAnswerInView(mail: MailDetail, chat: ChatInView | null) {
  if (
    chat === null ||
    (mail.status.state !== "held" && mail.status.state !== "closed") ||
    mail.status.outcome !== "answered"
  )
    return undefined;
  const latest = mail.messages.at(-1);
  if (latest?.by !== "user" || !chat.messageIds.has(latest.id)) return undefined;
  return (latest.kind?.by === "t3" && latest.kind.is === "answer") ||
    latest.delivery.reached === "moved_thread"
    ? latest
    : undefined;
}

export function stillReadingAnswer({ environmentId, mailId }: MailRef, mail: MailDetail) {
  const chat = chatFor(useChat.getState().chat, environmentId, mailId);
  return lateAnswerInView(mail, chat) !== undefined;
}

export function leaveChat(environmentId: EnvironmentId, mailId: MailId) {
  if (chatFor(useChat.getState().chat, environmentId, mailId)) {
    useChat.setState({ chat: null });
  }
}
