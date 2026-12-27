export type FireQueueSource = "siri" | "voice-note" | "in-app";
export type FireQueueStatus = "pending" | "transcribing" | "sending" | "failed";

/**
 * On-device entry for fire-and-forget messages and voice notes.
 * Matches T3FireQueueStore in T3AppShortcuts.swift and keeps `commandId`, `threadId`,
 * `messageId`, and `firedAt` aligned with the planned `fire.send` contract.
 */
export interface FireQueueItem {
  readonly id: string;
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly firedAt: string;
  readonly source: FireQueueSource;
  readonly status: FireQueueStatus;
  readonly text?: string;
  readonly audioFileName?: string;
  readonly durationMs?: number;
  readonly transcriptionModel?: string;
  readonly error?: string;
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
    ...(text !== undefined ? { text } : {}),
    ...(audioFileName !== undefined ? { audioFileName } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(transcriptionModel !== undefined ? { transcriptionModel } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function sortFireQueueItems(items: ReadonlyArray<FireQueueItem>): FireQueueItem[] {
  return [...items].sort((left, right) => left.firedAt.localeCompare(right.firedAt));
}

export function formatFireDuration(durationMs: number | undefined): string {
  const totalSeconds = Math.max(0, Math.round((durationMs ?? 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
