import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import {
  CommandId,
  EnvironmentId,
  FireError,
  type FireInput,
  MessageId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { msg, type M } from "gt-react-native";
import * as Schema from "effect/Schema";

import { promptLinkScratchEnvironmentId } from "../prompt-links/prompt-link-model";

export type FireQueueSource = "siri" | "voice-note" | "in-app";
export type FireQueueStatus = "pending" | "transcribing" | "sending" | "failed";

const FireQueueTarget = Schema.Struct({
  environmentId: EnvironmentId,
  method: Schema.Literals([WS_METHODS.fireSend, "scratch"]),
});
export type FireQueueTarget = typeof FireQueueTarget.Type;
const isFireQueueTarget = Schema.is(FireQueueTarget);

export interface FireQueueItem {
  readonly id: string;
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly firedAt: string;
  readonly source: FireQueueSource;
  readonly status: FireQueueStatus;
  readonly target?: FireQueueTarget;
  readonly text?: string;
  readonly audioFileName?: string;
  readonly durationMs?: number;
  readonly transcriptionModel?: string;
  readonly error?: string;
}

export function resolveFireTarget(
  targets: ReadonlyArray<FireQueueTarget>,
  preferred: EnvironmentId | null,
  pinned: FireQueueTarget | undefined,
  recent: () => ReadonlyArray<EnvironmentId>,
): FireQueueTarget | null {
  if (pinned) {
    return (
      targets.find(
        (target) =>
          target.environmentId === pinned.environmentId && target.method === pinned.method,
      ) ?? null
    );
  }
  if (preferred !== null) {
    return targets.find((target) => target.environmentId === preferred) ?? null;
  }
  const capable = targets.find(({ method }) => method === WS_METHODS.fireSend);
  if (capable || targets.length < 2) return capable ?? targets[0] ?? null;
  const fallback = promptLinkScratchEnvironmentId(
    recent(),
    targets.map(({ environmentId }) => environmentId),
  );
  return targets.find(({ environmentId }) => environmentId === fallback) ?? null;
}

export function fireSubmission(item: FireQueueItem, target: FireQueueTarget, text: string) {
  const sending: FireQueueItem = { ...item, target, text, status: "sending", error: undefined };
  const input: FireInput = {
    commandId: CommandId.make(item.commandId),
    threadId: ThreadId.make(item.threadId),
    messageId: MessageId.make(item.messageId),
    firedAt: item.firedAt,
    text,
    attachments: [],
  };
  return { sending, input };
}

const isFireError = Schema.is(FireError);

export function fireQueueFailure(
  item: FireQueueItem,
  error: unknown,
  connected: boolean,
  resolve: M,
): FireQueueItem {
  if (!isFireError(error) && (!connected || shouldRetryThreadOutboxDelivery(error))) {
    return { ...item, status: "pending" };
  }
  return {
    ...item,
    status: "failed",
    error: errorDisplayMessage(error, resolve) ?? resolve(msg("Could not send the note.")),
  };
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asSource(value: unknown): FireQueueSource {
  return value === "siri" || value === "voice-note" || value === "in-app" ? value : "siri";
}

function asStatus(value: unknown): FireQueueStatus {
  // Crash recovery: items interrupted mid-flight return to pending on restart.
  return value === "failed" ? "failed" : "pending";
}

export function parseFireQueueItem(raw: unknown): FireQueueItem | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = asNonEmptyString(record.id);
  const commandId = asNonEmptyString(record.commandId);
  const threadId = asNonEmptyString(record.threadId);
  const messageId = asNonEmptyString(record.messageId);
  const firedAt = asNonEmptyString(record.firedAt);
  if (!id || !commandId || !threadId || !messageId || !firedAt) return null;
  const target = record.target;
  if (target !== undefined && !isFireQueueTarget(target)) return null;
  const text = typeof record.text === "string" ? record.text : undefined;
  const audioFileName = asNonEmptyString(record.audioFileName);
  if (!text && !audioFileName) return null;
  const durationMs =
    typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
      ? record.durationMs
      : undefined;
  const transcriptionModel = asNonEmptyString(record.transcriptionModel);
  const error = asNonEmptyString(record.error);
  return {
    id,
    commandId,
    threadId,
    messageId,
    firedAt,
    source: asSource(record.source),
    status: asStatus(record.status),
    ...(target !== undefined ? { target } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(audioFileName !== undefined ? { audioFileName } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(transcriptionModel !== undefined ? { transcriptionModel } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function sortFireQueueItems(items: ReadonlyArray<FireQueueItem>): FireQueueItem[] {
  return [...items].sort((left, right) => Date.parse(left.firedAt) - Date.parse(right.firedAt));
}

export function formatFireDuration(durationMs: number | undefined): string {
  const totalSeconds = Math.max(0, Math.round((durationMs ?? 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
