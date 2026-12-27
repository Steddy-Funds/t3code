import type { EnvironmentId, MailDetail, MailId, MailSummary } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import type { MailRef } from "./mailStorage";

type WaitingInView = MailRef & { readonly waitingAt: string | null };

let current: WaitingInView | null = null;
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

const matches = (chat: WaitingInView | null, environmentId: EnvironmentId, mailId: string | null) =>
  chat?.environmentId === environmentId && chat.mailId === mailId ? chat : null;

export const isAgentClosed = (status: MailSummary["status"]) =>
  status.state === "closed" && status.outcome === "answered" && status.closedBy === "agent";

export function rememberWaiting(ref: MailRef, waitingAt?: string) {
  const existing = matches(current, ref.environmentId, ref.mailId);
  const nextWaitingAt = waitingAt ?? existing?.waitingAt ?? null;
  if (existing !== null && existing.waitingAt === nextWaitingAt) return;
  current = { ...ref, waitingAt: nextWaitingAt };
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

export const agentClosedInView = (mail: MailDetail, waiting: WaitingInView | null) =>
  waiting !== null && isAgentClosed(mail.status);
