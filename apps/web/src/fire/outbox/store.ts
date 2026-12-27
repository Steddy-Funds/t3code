import {
  CommandId,
  type DesktopSnapShotId,
  type EnvironmentId,
  type ThreadId,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react";
import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { DRAFT_RESUME_WINDOW_MS, isDraftWorthKeeping } from "../drafts/model";
import {
  FIRE_DATABASE,
  fireDatabase,
  type FireEntry,
  type FireEntryPicture,
  type FireRecord,
} from "./database";
import { markLocallyFiredThread } from "./origin";

type DiscardCapture = (captureId: DesktopSnapShotId, pending: boolean) => Promise<void>;

export type FireRevActionResult =
  | { readonly status: "fired"; readonly threadId: ThreadId }
  | { readonly status: "kept" }
  | { readonly status: "deleted" }
  | { readonly status: "match" }
  | { readonly status: "edited" | "already_fired" | "deleted" | "gone" | "no_words" };

type Edit = Partial<
  Omit<FireEntry, "id" | "rev" | "environmentId" | "createdAt" | "updatedAt" | "state">
> & {
  readonly text?: string;
};

export function pendingPicture(id: DesktopSnapShotId, app = ""): FireEntryPicture {
  return {
    id,
    captureId: id,
    pendingCapture: true,
    blob: new Blob(),
    mimeType: "image/png",
    name: app,
  };
}

export function isQueued(row: FireRecord) {
  return row.order !== undefined && !row.editing && !row.entry.deletedAt;
}

function readyState(row: FireRecord): FireEntry["state"] {
  if (row.recording && row.recording.inserted === undefined) return "transcribing";
  if (!isQueued(row)) return "draft";
  return row.entry.pictures.some((picture) => picture.pendingCapture) ? "capturing" : "waiting";
}

function withoutErrors(entry: FireEntry) {
  const {
    transcriptionError: _transcription,
    signingError: _signing,
    sendError: _send,
    signedOnly: _signedOnly,
    ...rest
  } = entry;
  return rest;
}

function edited(row: FireRecord, patch: Edit): FireRecord {
  const { text, input, ...changes } = patch;
  const { entry } = row;
  const changed =
    text !== undefined ||
    input !== undefined ||
    patch.pictures !== undefined ||
    patch.viewLeftOut !== undefined ||
    patch.recording !== undefined;
  const updatedAt = changed ? new Date().toISOString() : entry.updatedAt;
  const next = {
    ...entry,
    ...changes,
    updatedAt,
    rev: entry.rev + (changed ? 1 : 0),
    input: {
      ...entry.input,
      text: text ?? input?.text ?? entry.input.text,
      context: input?.context ?? entry.input.context,
      ...(changed && row.order !== undefined ? { firedAt: updatedAt } : {}),
    },
  };
  return changed
    ? { ...row, entry: next, wire: undefined, unsigned: false }
    : { ...row, entry: next };
}

function insertSpeech(text: string, at: number, words: string) {
  const speech = words.trim();
  if (!speech) return text;
  const before = text.slice(0, at);
  const after = text.slice(at);
  const left = before && !/\s$/.test(before) ? " " : "";
  const right = after && !/^[\s.,;!?)]/.test(after) ? " " : "";
  return before + left + speech + right + after;
}

export function createFireEntries(name = FIRE_DATABASE) {
  let rows: readonly FireRecord[] = [];
  let entries: readonly FireEntry[] = [];
  const listeners = new Set<() => void>();
  const localRecordings = new Set<string>();
  const db = fireDatabase(name, (next) => {
    rows = next;
    entries = next.map((row) => row.entry);
    for (const notify of listeners) notify();
  });

  const record = (id: string) => rows.find((row) => row.entry.id === id);
  const change = (id: string, update: (row: FireRecord) => FireRecord | undefined) =>
    db.change(id, (row) => (row ? update(row) : undefined));

  async function revise(
    id: string,
    update: (row: FireRecord) => FireRecord,
    source: "edit" | "capture" = "edit",
  ) {
    const next = await change(id, (row) =>
      row.entry.state === "sending" || (row.entry.deletedAt && source !== "capture")
        ? row
        : update(row),
    );
    return next?.entry;
  }

  async function queue(id: string, action: "fire" | "retry" | "unsigned", firedAt?: string) {
    let fired = false;
    const next = await db.change(
      id,
      (row, order) => {
        if (!row || row.entry.state === "sending" || row.entry.deletedAt) return row;
        const { entry } = row;
        if (action === "unsigned" && (entry.state !== "not_signed" || entry.signedOnly)) return row;
        const outstanding = row.recording && row.recording.inserted === undefined;
        if (!entry.input.text.trim() && !outstanding) return row;
        if (action === "fire" && isQueued(row)) return row;
        const time = new Date().toISOString();
        fired = action === "fire";
        const draftRetry = action === "retry" && !isQueued(row) && outstanding;
        const next: FireRecord = {
          ...row,
          wire: undefined,
          unsigned: action === "unsigned",
          editing: draftRetry ? row.editing : false,
          resumable: draftRetry ? row.resumable : false,
          order: draftRetry ? row.order : (row.order ?? order),
          entry: {
            ...withoutErrors(entry),
            draft: draftRetry ? true : undefined,
            input: {
              ...entry.input,
              firedAt: action === "fire" ? (firedAt ?? time) : entry.input.firedAt,
            },
            updatedAt: time,
          },
        };
        return { ...next, entry: { ...next.entry, state: readyState(next) } };
      },
      true,
      (saved) => {
        if (fired && saved) {
          markLocallyFiredThread(saved.entry.input.threadId, saved.entry.input.firedAt);
        }
      },
    );
    return next?.entry;
  }

  return {
    all: () => entries,
    records: () => rows,
    record,
    isLocalRecording: (id: string) => localRecordings.has(id),
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    refresh: db.refresh,
    close: db.close,
    listen: db.listen,
    async clearEnvironment(environmentId: EnvironmentId) {
      const captures = await db.clearEnvironment(environmentId);
      await Promise.all(captures.map((capture) => window.desktopBridge?.discardCapture?.(capture)));
    },
    current(now: number) {
      return rows
        .filter((row) => {
          const { entry } = row;
          if (entry.deletedAt || row.order !== undefined || row.resumable === false) return false;
          if (
            entry.state !== "draft" &&
            entry.state !== "transcribing" &&
            entry.state !== "untranscribed"
          ) {
            return false;
          }
          const closedAt = Date.parse(entry.closedAt ?? entry.updatedAt);
          return Number.isFinite(closedAt) && now - closedAt < DRAFT_RESUME_WINDOW_MS;
        })
        .sort((left, right) => {
          const rightAt = Date.parse(right.entry.closedAt ?? right.entry.updatedAt);
          const leftAt = Date.parse(left.entry.closedAt ?? left.entry.updatedAt);
          return rightAt - leftAt || right.entry.updatedAt.localeCompare(left.entry.updatedAt);
        })[0]?.entry;
    },
    async create(
      environmentId: EnvironmentId,
      view: ViewContextRecord,
      picture?: FireEntryPicture,
    ) {
      const id = randomUUID();
      const time = new Date().toISOString();
      const entry: FireEntry = {
        id,
        environmentId,
        rev: 1,
        createdAt: time,
        updatedAt: time,
        draft: true,
        state: "draft",
        input: {
          commandId: CommandId.make(randomUUID()),
          threadId: newThreadId(),
          messageId: newMessageId(),
          text: "",
          firedAt: time,
          attachments: [],
          clientSurface: window.desktopBridge ? "desktop" : "web",
          context: { version: 1, records: [view] },
        },
        pictures: picture ? [picture] : [],
      };
      await db.change(id, () => ({ version: 0, resumable: true, entry }), {
        claimCurrentDraft: true,
      });
      return entry;
    },
    async open(id: string) {
      const saved = await db.change(
        id,
        (row) => {
          if (!row || row.entry.state === "sending" || row.entry.deletedAt) return row;
          const { closedAt: _closed, sendError: _send, ...entry } = row.entry;
          return {
            ...row,
            editing: true,
            resumable: true,
            wire: undefined,
            unsigned: false,
            entry: {
              ...entry,
              draft: row.order === undefined ? true : undefined,
              updatedAt: new Date().toISOString(),
              state: row.recording && row.recording.inserted === undefined ? entry.state : "draft",
            },
          };
        },
        { claimCurrentDraft: true },
      );
      const entry = saved?.entry;
      return entry?.state === "sending" || entry?.deletedAt ? undefined : entry;
    },
    edit(id: string, patch: Edit) {
      return revise(id, (row) => {
        const next = edited(row, patch);
        if (!isQueued(row) || next.entry.rev === row.entry.rev) return next;
        return { ...next, entry: { ...withoutErrors(next.entry), state: readyState(next) } };
      });
    },
    type(id: string, text: string, renderedTranscript?: string) {
      return revise(id, (row) => {
        const take = row.recording;
        const value =
          take?.inserted && take.id !== renderedTranscript
            ? insertSpeech(text, take.at, take.inserted)
            : text;
        return edited(row, { text: value });
      });
    },
    async recordSpeech(
      id: string,
      recording: Blob,
      duration: number,
      at: number,
      grantId: string,
      firedAt?: string,
    ) {
      const takeId = randomUUID();
      let storedTake = false;
      const stored = await db.change(
        id,
        (row, order) => {
          if (!row || row.entry.deletedAt || row.entry.state === "sending") return row;
          storedTake = true;
          const activePending = row.recording && row.recording.inserted === undefined;
          if (activePending) {
            const pendingRecordings = [
              ...(row.pendingRecordings ?? []),
              { id: takeId, at, grantId, blob: recording, durationMs: duration },
            ];
            return {
              ...row,
              pendingRecordings,
              ...(firedAt ? { order: row.order ?? order, editing: false, resumable: false } : {}),
              entry: {
                ...withoutErrors(row.entry),
                draft: firedAt || row.order !== undefined ? undefined : true,
                state: "transcribing",
                updatedAt: new Date().toISOString(),
                ...(firedAt ? { input: { ...row.entry.input, firedAt } } : {}),
              },
            };
          }
          const next = edited(row, { recording, recordingDurationMs: duration });
          const priorWasSilent =
            row.recording?.inserted !== undefined && row.recording.inserted.trim().length === 0;
          return {
            ...next,
            recording: { id: takeId, at, grantId },
            previousRecordings:
              row.entry.recording && !priorWasSilent
                ? [...(row.previousRecordings ?? []), row.entry.recording]
                : row.previousRecordings,
            ...(firedAt ? { order: row.order ?? order, editing: false, resumable: false } : {}),
            entry: {
              ...withoutErrors(next.entry),
              draft: firedAt || row.order !== undefined ? undefined : true,
              state: "transcribing",
              ...(firedAt ? { input: { ...next.entry.input, firedAt } } : {}),
            },
          };
        },
        !!firedAt,
        (saved) => {
          if (!storedTake || !saved) return;
          localRecordings.add(saved.entry.id);
          if (firedAt) markLocallyFiredThread(saved.entry.input.threadId, firedAt);
        },
      );
      return stored?.entry;
    },
    transcript(id: string, takeId: string, result: { words: string } | { error: string }) {
      return revise(id, (row) => {
        const { recording, entry } = row;
        if (recording?.id !== takeId || entry.state !== "transcribing") return row;
        if ("error" in result) {
          return {
            ...row,
            entry: { ...entry, state: "untranscribed", transcriptionError: result.error },
          };
        }
        const pending = row.pendingRecordings ?? [];
        if (!result.words.trim() && !entry.input.text.trim() && isQueued(row) && !pending.length) {
          return {
            ...row,
            entry: {
              ...entry,
              state: "untranscribed",
              transcriptionError: mSource(msg("No speech was detected.")),
            },
          };
        }
        const text = insertSpeech(entry.input.text, recording.at, result.words);
        const delta = text.length - entry.input.text.length;
        if (pending.length) {
          const shifted = pending.map((item) =>
            item.at >= recording.at ? { ...item, at: item.at + delta } : item,
          );
          const [nextTake, ...rest] = shifted;
          return {
            ...row,
            recording: { id: nextTake!.id, at: nextTake!.at, grantId: nextTake!.grantId },
            pendingRecordings: rest.length ? rest : undefined,
            previousRecordings: entry.recording
              ? [...(row.previousRecordings ?? []), entry.recording]
              : row.previousRecordings,
            entry: {
              ...withoutErrors(entry),
              rev: entry.rev + 1,
              recording: nextTake!.blob,
              recordingDurationMs: nextTake!.durationMs,
              state: "transcribing",
              input: { ...entry.input, text },
            },
          };
        }
        const next = {
          ...row,
          recording: { ...recording, inserted: result.words },
          order: text.trim() ? row.order : undefined,
          entry: {
            ...withoutErrors(entry),
            draft: text.trim() && row.order !== undefined ? undefined : true,
            rev: entry.rev + 1,
            input: { ...entry.input, text },
          },
        };
        return { ...next, entry: { ...next.entry, state: readyState(next) } };
      });
    },
    updatePictures(
      id: string,
      update: (current: readonly FireEntryPicture[]) => readonly FireEntryPicture[],
      source: "edit" | "capture" = "edit",
    ) {
      return revise(
        id,
        (row) => {
          const { entry } = row;
          const pictures = update(entry.pictures);
          if (pictures === entry.pictures) return row;
          const state =
            entry.state === "capturing" && !pictures.some((picture) => picture.pendingCapture)
              ? "waiting"
              : entry.state;
          return { ...row, entry: { ...entry, state, rev: entry.rev + 1, pictures } };
        },
        source,
      );
    },
    pause(id: string) {
      return revise(id, (row) => {
        const time = new Date().toISOString();
        const abandoned = row.editing && row.order !== undefined;
        return {
          ...row,
          resumable: true,
          ...(abandoned ? { editing: false, order: undefined } : {}),
          entry: {
            ...row.entry,
            draft: abandoned || row.order === undefined ? true : row.entry.draft,
            closedAt: time,
            updatedAt: time,
          },
        };
      });
    },
    shelve(id: string) {
      return revise(id, (row) => {
        const time = new Date().toISOString();
        const abandoned = row.editing && row.order !== undefined;
        return {
          ...row,
          resumable: false,
          ...(abandoned ? { editing: false, order: undefined } : {}),
          entry: {
            ...row.entry,
            draft: abandoned || row.order === undefined ? true : row.entry.draft,
            closedAt: row.entry.closedAt ?? time,
            updatedAt: time,
          },
        };
      });
    },
    async remove(id: string) {
      await revise(id, (row) => ({
        ...row,
        resumable: false,
        entry: { ...row.entry, deletedAt: new Date().toISOString() },
      }));
    },
    async discard(
      id: string,
      discardCapture: DiscardCapture = (captureId) =>
        window.desktopBridge?.discardCapture?.(captureId) ?? Promise.resolve(),
    ) {
      const captures: Array<{ id: DesktopSnapShotId; pending: boolean }> = [];
      await change(id, (row) => {
        if (
          row.entry.deletedAt ||
          row.order !== undefined ||
          row.entry.state === "sending" ||
          isDraftWorthKeeping(row.entry, row)
        ) {
          return row;
        }
        for (const picture of row.entry.pictures) {
          if (picture.captureId) {
            captures.push({ id: picture.captureId, pending: Boolean(picture.pendingCapture) });
          }
        }
        return undefined;
      });
      await Promise.all(captures.map((capture) => discardCapture(capture.id, capture.pending)));
    },
    async purge(
      id: string,
      discardCapture: DiscardCapture = (captureId) =>
        window.desktopBridge?.discardCapture?.(captureId) ?? Promise.resolve(),
    ) {
      const captures: Array<{ id: DesktopSnapShotId; pending: boolean }> = [];
      await change(id, (row) => {
        if (!row.entry.deletedAt || row.entry.state === "sending") return row;
        for (const picture of row.entry.pictures) {
          if (picture.captureId) {
            captures.push({ id: picture.captureId, pending: Boolean(picture.pendingCapture) });
          }
        }
        return undefined;
      });
      await Promise.all(captures.map((capture) => discardCapture(capture.id, capture.pending)));
    },
    async restore(id: string) {
      const next = await change(id, (row) => {
        const { deletedAt, ...entry } = row.entry;
        return deletedAt ? { ...row, entry } : row;
      });
      return next?.entry;
    },
    fire: (id: string, firedAt?: string) => queue(id, "fire", firedAt),
    retry: (id: string) => queue(id, "retry"),
    sendUnsigned: (id: string) => queue(id, "unsigned"),
    async fireIfRev(id: string, rev: number, firedAt?: string): Promise<FireRevActionResult> {
      let outcome: FireRevActionResult = { status: "gone" };
      await db.change(
        id,
        (row, order) => {
          if (!row) {
            outcome = { status: "gone" };
            return row;
          }
          const { entry } = row;
          if (entry.deletedAt) {
            outcome = { status: "deleted" };
            return row;
          }
          if (row.order !== undefined || entry.state === "sending") {
            outcome = { status: "already_fired" };
            return row;
          }
          if (entry.rev !== rev) {
            outcome = { status: "edited" };
            return row;
          }
          if (!entry.input.text.trim()) {
            outcome = { status: "no_words" };
            return row;
          }
          const time = new Date().toISOString();
          const next: FireRecord = {
            ...row,
            wire: undefined,
            unsigned: false,
            editing: false,
            resumable: false,
            order,
            entry: {
              ...withoutErrors(entry),
              draft: undefined,
              input: {
                ...entry.input,
                firedAt: firedAt ?? time,
              },
              updatedAt: time,
            },
          };
          outcome = { status: "fired", threadId: entry.input.threadId };
          return { ...next, entry: { ...next.entry, state: readyState(next) } };
        },
        true,
        (saved) => {
          if (outcome.status === "fired" && saved) {
            markLocallyFiredThread(saved.entry.input.threadId, saved.entry.input.firedAt);
          }
        },
      );
      return outcome;
    },
    async keepIfRev(id: string, rev: number): Promise<FireRevActionResult> {
      let outcome: FireRevActionResult = { status: "gone" };
      await db.change(id, (row) => {
        if (!row) {
          outcome = { status: "gone" };
          return row;
        }
        const { entry } = row;
        if (entry.deletedAt) {
          outcome = { status: "deleted" };
          return row;
        }
        if (row.order !== undefined || entry.state === "sending") {
          outcome = { status: "already_fired" };
          return row;
        }
        if (entry.rev !== rev) {
          outcome = { status: "edited" };
          return row;
        }
        outcome = { status: "kept" };
        if (entry.keptFor === rev) return row;
        return { ...row, entry: { ...entry, keptFor: rev } };
      });
      return outcome;
    },
    async deleteIfRev(id: string, rev: number): Promise<FireRevActionResult> {
      let outcome: FireRevActionResult = { status: "gone" };
      await db.change(id, (row) => {
        if (!row) {
          outcome = { status: "gone" };
          return row;
        }
        const { entry } = row;
        if (entry.deletedAt) {
          outcome = { status: "deleted" };
          return row;
        }
        if (row.order !== undefined || entry.state === "sending") {
          outcome = { status: "already_fired" };
          return row;
        }
        if (entry.rev !== rev) {
          outcome = { status: "edited" };
          return row;
        }
        outcome = { status: "deleted" };
        return {
          ...row,
          resumable: false,
          entry: { ...entry, deletedAt: new Date().toISOString() },
        };
      });
      return outcome;
    },
    checkDraftRev(id: string, rev: number): FireRevActionResult {
      const row = record(id);
      if (!row) return { status: "gone" };
      const { entry } = row;
      if (entry.deletedAt) return { status: "deleted" };
      if (row.order !== undefined || entry.state === "sending") return { status: "already_fired" };
      if (entry.rev !== rev) return { status: "edited" };
      return { status: "match" };
    },
    async commit(expected: FireRecord, next: FireRecord | undefined) {
      let applied = false;
      const result = await change(expected.entry.id, (row) => {
        if (row.version !== expected.version) return row;
        applied = true;
        return next;
      });
      return applied ? result : undefined;
    },
  };
}

export type FireEntries = ReturnType<typeof createFireEntries>;

export const fireEntries = createFireEntries();
