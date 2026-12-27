import type { MailId, MailMessageId, ThreadId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

const FIRE_REMINDER_OUTCOMES_KEY = "t3:fire:reminder-outcomes";
const OUTCOME_RETENTION_MS = 30 * 24 * 60 * 60_000;

export type FireReminderStaleReason = "edited" | "already_fired" | "deleted" | "gone" | "no_words";

export type FireReminderOutcome =
  | {
      readonly status: "fired";
      readonly at: string;
      readonly threadId?: ThreadId;
      readonly draftId?: string;
    }
  | { readonly status: "opened"; readonly at: string }
  | { readonly status: "kept"; readonly at: string }
  | { readonly status: "deleted"; readonly at: string }
  | {
      readonly status: "stale";
      readonly at: string;
      readonly choice: string;
      readonly reason: FireReminderStaleReason;
    };

interface StoredOutcomes {
  readonly byQuestion: Readonly<Record<string, FireReminderOutcome>>;
  readonly handled: Readonly<Record<string, string>>;
  readonly processedRevisions: Readonly<Record<string, number>>;
  readonly closedWatermarkAt?: string;
}

const EMPTY_STORE: StoredOutcomes = {
  byQuestion: {},
  handled: {},
  processedRevisions: {},
};

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedStore: StoredOutcomes = EMPTY_STORE;
let listeningStorage = false;

function ensureStorageListener() {
  if (listeningStorage || typeof window === "undefined") return;
  listeningStorage = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== FIRE_REMINDER_OUTCOMES_KEY) return;
    cachedRaw = undefined;
    for (const listener of listeners) listener();
  });
}

function isOutcomeRecord(value: unknown): value is FireReminderOutcome {
  if (!value || typeof value !== "object" || !("status" in value) || !("at" in value)) return false;
  const status = (value as { status: unknown }).status;
  const at = (value as { at: unknown }).at;
  if (typeof at !== "string") return false;
  if (status === "fired" || status === "opened" || status === "kept" || status === "deleted") {
    return true;
  }
  if (status === "stale") {
    const record = value as { choice?: unknown; reason?: unknown };
    return (
      typeof record.choice === "string" &&
      (record.reason === "edited" ||
        record.reason === "already_fired" ||
        record.reason === "deleted" ||
        record.reason === "gone" ||
        record.reason === "no_words")
    );
  }
  return false;
}

function readStore(): StoredOutcomes {
  ensureStorageListener();
  let raw: string | null = null;
  try {
    raw =
      typeof localStorage !== "undefined" ? localStorage.getItem(FIRE_REMINDER_OUTCOMES_KEY) : null;
  } catch {
    return cachedStore;
  }
  if (raw === cachedRaw) return cachedStore;
  cachedRaw = raw;
  if (!raw) {
    cachedStore = EMPTY_STORE;
    return cachedStore;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      cachedStore = EMPTY_STORE;
      return cachedStore;
    }
    const obj = parsed as Partial<Record<keyof StoredOutcomes, unknown>>;
    const byQuestion: Record<string, FireReminderOutcome> = {};
    if (obj.byQuestion && typeof obj.byQuestion === "object") {
      for (const [key, value] of Object.entries(obj.byQuestion)) {
        if (isOutcomeRecord(value)) byQuestion[key] = value;
      }
    }
    const handled: Record<string, string> = {};
    if (obj.handled && typeof obj.handled === "object") {
      for (const [key, value] of Object.entries(obj.handled)) {
        if (typeof value === "string") handled[key] = value;
      }
    }
    const processedRevisions: Record<string, number> = {};
    if (obj.processedRevisions && typeof obj.processedRevisions === "object") {
      for (const [key, value] of Object.entries(obj.processedRevisions)) {
        if (typeof value === "number" && Number.isInteger(value)) processedRevisions[key] = value;
      }
    }
    const closedWatermarkAt =
      typeof obj.closedWatermarkAt === "string" ? obj.closedWatermarkAt : undefined;
    cachedStore = {
      byQuestion,
      handled,
      processedRevisions,
      ...(closedWatermarkAt !== undefined ? { closedWatermarkAt } : {}),
    };
    return cachedStore;
  } catch {
    cachedStore = EMPTY_STORE;
    return cachedStore;
  }
}

function writeStore(next: StoredOutcomes) {
  const cutoff = Date.now() - OUTCOME_RETENTION_MS;
  const byQuestion: Record<string, FireReminderOutcome> = {};
  for (const [key, value] of Object.entries(next.byQuestion)) {
    const ms = Date.parse(value.at);
    if (!Number.isFinite(ms) || ms >= cutoff) byQuestion[key] = value;
  }
  const handled: Record<string, string> = {};
  for (const [key, value] of Object.entries(next.handled)) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms >= cutoff) handled[key] = value;
  }
  const pruned: StoredOutcomes = {
    byQuestion,
    handled,
    processedRevisions: next.processedRevisions,
    ...(next.closedWatermarkAt !== undefined ? { closedWatermarkAt: next.closedWatermarkAt } : {}),
  };
  const serialized = JSON.stringify(pruned);
  cachedRaw = serialized;
  cachedStore = pruned;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(FIRE_REMINDER_OUTCOMES_KEY, serialized);
    }
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

function reminderQuestionKey(mailId: MailId, questionId: string): string {
  return JSON.stringify([mailId, questionId]);
}

function reminderAnswerKey(mailId: MailId, messageId: MailMessageId, questionId: string): string {
  return JSON.stringify([mailId, messageId, questionId]);
}

export function readFireReminderOutcome(
  mailId: MailId,
  questionId: string,
): FireReminderOutcome | undefined {
  return readStore().byQuestion[reminderQuestionKey(mailId, questionId)];
}

export function hasHandledReminderAnswer(
  mailId: MailId,
  messageId: MailMessageId,
  questionId: string,
): boolean {
  return Object.hasOwn(readStore().handled, reminderAnswerKey(mailId, messageId, questionId));
}

export function recordFireReminderOutcome(
  mailId: MailId,
  messageId: MailMessageId,
  questionId: string,
  outcome: FireReminderOutcome,
): void {
  const current = readStore();
  writeStore({
    ...current,
    byQuestion: {
      ...current.byQuestion,
      [reminderQuestionKey(mailId, questionId)]: outcome,
    },
    handled: {
      ...current.handled,
      [reminderAnswerKey(mailId, messageId, questionId)]: outcome.at,
    },
  });
}

export function readProcessedReminderMailRevision(mailId: MailId): number | undefined {
  return readStore().processedRevisions[mailId];
}

export function markProcessedReminderMailRevision(mailId: MailId, revision: number): void {
  const current = readStore();
  if (current.processedRevisions[mailId] === revision) return;
  writeStore({
    ...current,
    processedRevisions: {
      ...current.processedRevisions,
      [mailId]: revision,
    },
  });
}

export function readClosedReminderWatermarkAt(): string | undefined {
  return readStore().closedWatermarkAt;
}

export function writeClosedReminderWatermarkAt(closedAt: string): void {
  const current = readStore();
  if (current.closedWatermarkAt === closedAt) return;
  writeStore({
    ...current,
    closedWatermarkAt: closedAt,
  });
}

function subscribeFireReminderOutcomes(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFireReminderOutcome(
  mailId: MailId,
  questionId: string,
): FireReminderOutcome | undefined {
  return useSyncExternalStore(
    subscribeFireReminderOutcomes,
    () => readFireReminderOutcome(mailId, questionId),
    () => undefined,
  );
}

export function __resetFireReminderOutcomesForTests(): void {
  cachedRaw = undefined;
  cachedStore = EMPTY_STORE;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(FIRE_REMINDER_OUTCOMES_KEY);
    }
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}
