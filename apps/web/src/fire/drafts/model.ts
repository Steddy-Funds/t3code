import type { FireRemindDraft } from "@t3tools/contracts";
import type { FireEntry, FireEntryPicture, FireRecord } from "../outbox/database";

export const DRAFT_RESUME_WINDOW_MS = 5 * 60_000;
export const DRAFT_DELETE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export function isDraftEntry(entry: FireEntry, row?: Pick<FireRecord, "order">): boolean {
  if (row) {
    return (
      row.order === undefined &&
      (entry.state === "draft" || entry.state === "transcribing" || entry.state === "untranscribed")
    );
  }
  return entry.state === "draft" || entry.draft === true;
}

function isOnlySilentRecording(
  row?: Pick<FireRecord, "recording" | "pendingRecordings" | "previousRecordings">,
): boolean {
  if (!row) return false;
  if ((row.pendingRecordings?.length ?? 0) > 0) return false;
  if ((row.previousRecordings?.length ?? 0) > 0) return false;
  return row.recording?.inserted !== undefined && row.recording.inserted.trim().length === 0;
}

export function isDraftWorthKeeping(
  entry: FireEntry,
  row?: Pick<FireRecord, "recording" | "pendingRecordings" | "previousRecordings">,
): boolean {
  if (entry.input.text.trim().length > 0) return true;
  if (entry.state === "transcribing" || entry.state === "untranscribed") return true;
  if (entry.transcriptionError) return true;
  if (row?.recording && row.recording.inserted === undefined) return true;
  if ((row?.pendingRecordings?.length ?? 0) > 0) return true;
  if (entry.recording && !isOnlySilentRecording(row)) return true;
  if (entry.pictures.some((picture) => !picture.source && !picture.captureId)) return true;
  if (entry.pictures.length > 1) return true;
  return false;
}

export function canFireDraft(entry: FireEntry): boolean {
  return (
    !entry.deletedAt &&
    entry.state !== "transcribing" &&
    entry.state !== "sending" &&
    entry.input.text.trim().length > 0
  );
}

function visibleDraftPictures(pictures: readonly FireEntryPicture[]): FireEntryPicture[] {
  return pictures.filter((picture) => !picture.pendingCapture && !picture.hidden);
}

function draftPictureApps(pictures: readonly FireEntryPicture[]): string[] {
  const seen = new Set<string>();
  const apps: string[] = [];
  for (const picture of pictures) {
    const app = picture.source?.appName.trim();
    if (!app || seen.has(app)) continue;
    seen.add(app);
    apps.push(app);
  }
  return apps;
}

export function draftPictureSummaryInfo(
  entry: FireEntry,
  options?: { readonly includeHiddenFallback?: boolean },
): { readonly count: number; readonly apps: string[] } {
  const visible = visibleDraftPictures(entry.pictures);
  if (visible.length > 0 || !options?.includeHiddenFallback) {
    return { count: visible.length, apps: draftPictureApps(visible) };
  }
  const ready = entry.pictures.filter((picture) => !picture.pendingCapture);
  return { count: ready.length, apps: draftPictureApps(ready) };
}

export function isPictureOnlyDraft(entry: FireEntry): boolean {
  return (
    entry.input.text.trim().length === 0 &&
    entry.state === "draft" &&
    !entry.transcriptionError &&
    entry.pictures.length > 0
  );
}

export function isDeletedEntryExpired(entry: FireEntry, now: number): boolean {
  if (!entry.deletedAt) return false;
  const deletedMs = Date.parse(entry.deletedAt);
  return Number.isFinite(deletedMs) && now - deletedMs >= DRAFT_DELETE_RETENTION_MS;
}

export function draftHistoryPartitions(
  entries: readonly FireEntry[],
  records: ReadonlyMap<string, FireRecord> | undefined,
  now: number,
): {
  readonly active: FireEntry[];
  readonly deleted: FireEntry[];
  readonly expiredDeleted: FireEntry[];
} {
  const active: FireEntry[] = [];
  const deleted: FireEntry[] = [];
  const expiredDeleted: FireEntry[] = [];
  for (const entry of entries) {
    const row = records?.get(entry.id);
    if (entry.deletedAt) {
      if (isDeletedEntryExpired(entry, now)) {
        expiredDeleted.push(entry);
      } else if (isDraftEntry(entry, row) && isDraftWorthKeeping(entry, row)) {
        deleted.push(entry);
      }
      continue;
    }
    if (isDraftEntry(entry, row) && isDraftWorthKeeping(entry, row)) {
      active.push(entry);
    }
  }
  active.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  deleted.sort((left, right) => (right.deletedAt ?? "").localeCompare(left.deletedAt ?? ""));
  return { active, deleted, expiredDeleted };
}

export function eligibleReminderDrafts(
  entries: readonly FireEntry[],
  records?: ReadonlyMap<string, FireRecord>,
): FireRemindDraft[] {
  const drafts: Array<{ readonly updatedAt: string; readonly draft: FireRemindDraft }> = [];
  for (const entry of entries) {
    if (entry.deletedAt) continue;
    const row = records?.get(entry.id);
    if (!isDraftEntry(entry, row)) continue;
    if (entry.state === "transcribing") continue;
    if (entry.keptFor === entry.rev) continue;
    if (!isDraftWorthKeeping(entry, row)) continue;
    const text = entry.input.text.trim();
    const { count, apps } = draftPictureSummaryInfo(entry, { includeHiddenFallback: false });
    if (!text && count === 0) continue;
    drafts.push({
      updatedAt: entry.updatedAt,
      draft: {
        id: entry.id,
        rev: entry.rev,
        text,
        pictures: count,
        apps,
      },
    });
  }
  drafts.sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.draft.id.localeCompare(right.draft.id),
  );
  return drafts.map((item) => item.draft);
}
