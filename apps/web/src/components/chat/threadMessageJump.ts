import type { MessageId } from "@t3tools/contracts";

const PENDING_JUMP_MS = 30_000;

export interface PendingThreadMessageJump {
  readonly messageId: MessageId;
  readonly token: number;
}

let nextToken = 1;
let pending: {
  readonly threadKey: string;
  readonly jump: PendingThreadMessageJump;
  readonly at: number;
} | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(threadKey: string, messageId: MessageId): void {
  pending = { threadKey, jump: { messageId, token: nextToken++ }, at: Date.now() };
  notify();
}

export function pendingThreadMessageJump(threadKey: string): PendingThreadMessageJump | null {
  if (pending === null || pending.threadKey !== threadKey) return null;
  if (Date.now() - pending.at >= PENDING_JUMP_MS) return null;
  return pending.jump;
}

export function finishThreadMessageJump(threadKey: string, token: number): void {
  if (pending === null || pending.threadKey !== threadKey || pending.jump.token !== token) return;
  pending = null;
  notify();
}

export function clearThreadMessageJump(): void {
  if (pending === null) return;
  pending = null;
  notify();
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
