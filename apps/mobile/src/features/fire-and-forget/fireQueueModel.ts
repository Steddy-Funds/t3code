import {
  isMessageSigningFailedError,
  extractSignedOnlyRejection,
} from "@t3tools/client-runtime/signed-message-ui";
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

export type FireMachine =
  | FireQueueTarget
  | { readonly environmentId: EnvironmentId; readonly method: "loading" | "unavailable" };

export interface FireTargets {
  readonly ready: boolean;
  readonly preferred: EnvironmentId | null;
  readonly targets: ReadonlyArray<FireMachine>;
}

function canSend(machine: FireMachine): machine is FireQueueTarget {
  return machine.method === WS_METHODS.fireSend || machine.method === "scratch";
}

export function resolveFireTarget(
  { targets, preferred, ready }: FireTargets,
  pinned?: FireQueueTarget,
  recent?: () => ReadonlyArray<EnvironmentId>,
): FireQueueTarget | "offline" | "loading" | "unavailable" {
  if (pinned) {
    const original = targets.find(({ environmentId }) => environmentId === pinned.environmentId);
    if (!original) return "offline";
    if (original.method === "loading") return "loading";
    return original.method === pinned.method ? pinned : "unavailable";
  }
  if (targets.length === 0) return "offline";
  if (!ready) return "loading";
  const selected = targets.find(({ environmentId }) => environmentId === preferred);
  if (selected?.method === "loading") return "loading";
  if (selected && canSend(selected)) return selected;
  const available = targets.filter(canSend);
  const capable = available.find(({ method }) => method === WS_METHODS.fireSend);
  if (capable) return capable;
  if (targets.some(({ method }) => method === "loading")) return "loading";
  if (!available.length) return "unavailable";
  if (available.length === 1 || !recent) return available[0]!;
  const fallback = promptLinkScratchEnvironmentId(
    recent(),
    available.map(({ environmentId }) => environmentId),
  );
  return available.find(({ environmentId }) => environmentId === fallback) ?? available[0]!;
}

export function fireTargetStatus(targets: FireTargets, pinned?: FireQueueTarget) {
  const choice = resolveFireTarget(targets, pinned);
  return typeof choice === "string" ? choice : "ready";
}

export function fireWaitReason(status: "loading" | "unavailable", resolve: M) {
  return status === "loading"
    ? resolve(msg("Checking available machines…"))
    : resolve(msg("No connected machine can accept this note."));
}

export function fireQueueStatusLabel(
  item: FireQueueItem,
  status: ReturnType<typeof fireTargetStatus>,
  machine: string | undefined,
  resolve: M,
) {
  if (item.status === "transcribing") return resolve(msg("Transcribing…"));
  if (item.status === "sending") return resolve(msg("Sending…"));
  if (item.status === "failed") return resolve(msg("Failed"));
  if (status === "ready")
    return item.target ? resolve(msg("Awaiting confirmation")) : resolve(msg("Queued"));
  if (item.target)
    return machine
      ? resolve(msg`Waiting for ${{ title: machine }}`)
      : resolve(msg("Waiting for the original machine"));
  return status === "offline" ? resolve(msg("Saved offline")) : fireWaitReason(status, resolve);
}

export function fireSubmission(item: FireQueueItem, target: FireQueueTarget, text: string) {
  const sending: FireQueueItem = { ...item, target, text, status: "sending", error: undefined };
  const input: FireInput = {
    commandId: CommandId.make(item.commandId),
    threadId: ThreadId.make(item.threadId),
    messageId: MessageId.make(item.messageId),
    firedAt: item.firedAt,
    clientSurface: "mobile",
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
  if (
    !isFireError(error) &&
    !isMessageSigningFailedError(error) &&
    !extractSignedOnlyRejection(error) &&
    (!connected || shouldRetryThreadOutboxDelivery(error))
  ) {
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
