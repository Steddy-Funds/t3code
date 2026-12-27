import type {
  EnvironmentId,
  MailDetail,
  MailId,
  MailMessageId,
  MailSummary,
} from "@t3tools/contracts";
import { create } from "zustand";

import type { MailRef } from "./mailStorage";

type ChatInView = MailRef & {
  readonly messageIds: ReadonlySet<MailMessageId>;
  readonly sawWaiting: boolean;
};
const useChat = create<{ readonly chat: ChatInView | null }>(() => ({ chat: null }));

const chatFor = (
  chat: ChatInView | null,
  environmentId: EnvironmentId | null,
  mailId: string | null,
) =>
  environmentId !== null && chat?.environmentId === environmentId && chat.mailId === mailId
    ? chat
    : null;

export const isAgentClosed = (status: MailSummary["status"]) =>
  status.state === "closed" && status.outcome === "answered" && status.closedBy === "agent";

export function rememberChat(ref: MailRef, messageId: MailMessageId) {
  const previous = chatFor(useChat.getState().chat, ref.environmentId, ref.mailId);
  useChat.setState({
    chat: {
      ...ref,
      messageIds: new Set(previous?.messageIds).add(messageId),
      sawWaiting: true,
    },
  });
}

export function rememberWaiting(ref: MailRef) {
  const previous = chatFor(useChat.getState().chat, ref.environmentId, ref.mailId);
  if (previous?.sawWaiting) return;
  useChat.setState({
    chat: { ...ref, messageIds: previous?.messageIds ?? new Set(), sawWaiting: true },
  });
}

export const useChatInView = (environmentId: EnvironmentId | null, mailId: string | null) =>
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

export const agentClosedInView = (mail: MailDetail, chat: ChatInView | null) =>
  chat !== null && chat.sawWaiting && isAgentClosed(mail.status);

export function stillReadingAnswer({ environmentId, mailId }: MailRef, mail: MailDetail) {
  const chat = chatFor(useChat.getState().chat, environmentId, mailId);
  return lateAnswerInView(mail, chat) !== undefined || agentClosedInView(mail, chat);
}

export function leaveChat(environmentId: EnvironmentId, mailId: MailId) {
  if (chatFor(useChat.getState().chat, environmentId, mailId)) {
    useChat.setState({ chat: null });
  }
}
