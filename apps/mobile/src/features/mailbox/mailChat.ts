import type { EnvironmentId, MailDetail, MailId, MailSummary } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import type { MailRef } from "./mailStorage";

let current: MailRef | null = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const matches = (chat: MailRef | null, environmentId: EnvironmentId, mailId: string | null) =>
  chat?.environmentId === environmentId && chat.mailId === mailId ? chat : null;

export const isAgentClosed = (status: MailSummary["status"]) =>
  status.state === "closed" && status.outcome === "answered" && status.closedBy === "agent";

export function rememberWaiting(ref: MailRef) {
  if (matches(current, ref.environmentId, ref.mailId) !== null) return;
  current = ref;
  notify();
}

export function leaveWaiting(environmentId: EnvironmentId, mailId: MailId) {
  if (matches(current, environmentId, mailId) === null) return;
  current = null;
  notify();
}

export const useWaitingInView = (environmentId: EnvironmentId, mailId: string | null) =>
  useSyncExternalStore(
    subscribe,
    () => matches(current, environmentId, mailId),
    () => null,
  );

export const agentClosedInView = (mail: MailDetail, waiting: MailRef | null) =>
  waiting !== null && isAgentClosed(mail.status);
