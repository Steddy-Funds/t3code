import type { EnvironmentId, MailDetail, MailId, MailMessageId } from "@t3tools/contracts";
import { create } from "zustand";

import type { MailRef } from "./mailStorage";

type ChatInView = MailRef & { readonly messageId: MailMessageId };
const useChat = create<{ readonly chat: ChatInView | null }>(() => ({ chat: null }));

export const rememberChat = (chat: ChatInView) => useChat.setState({ chat });

export const useChatInView = (environmentId: EnvironmentId, mailId: string | null) =>
  useChat(({ chat }) =>
    chat?.environmentId === environmentId && chat.mailId === mailId ? chat : null,
  );

export function lateAnswerInView(mail: MailDetail, messageId: MailMessageId | undefined) {
  if (
    messageId === undefined ||
    (mail.status.state !== "held" && mail.status.state !== "closed") ||
    mail.status.outcome !== "answered"
  )
    return undefined;
  const latest = mail.messages.at(-1);
  if (latest?.by !== "user" || latest.id !== messageId) return undefined;
  return (latest.kind?.by === "t3" && latest.kind.is === "answer") ||
    latest.delivery.reached === "moved_thread"
    ? latest
    : undefined;
}

export function stillReadingAnswer({ environmentId, mailId }: MailRef, mail: MailDetail) {
  const { chat } = useChat.getState();
  return (
    chat?.environmentId === environmentId &&
    chat.mailId === mailId &&
    lateAnswerInView(mail, chat.messageId) !== undefined
  );
}

export function leaveChat(environmentId: EnvironmentId, mailId: MailId) {
  const { chat } = useChat.getState();
  if (chat?.environmentId === environmentId && chat.mailId === mailId) {
    useChat.setState({ chat: null });
  }
}
