import { createContext, useState } from "react";
import {
  DOC_FENCE_HINT_REGEX,
  docEntryKey,
  extractDocFencesFromText,
  type ThreadDocFenceEntry,
} from "@t3tools/shared/docDiff";
import type { TimelineEntry } from "../../session-logic";

export interface DocUnitReplyInput {
  readonly messageId: string | null;
  readonly docTitle: string | null;
  readonly unitElement: HTMLElement | null;
  readonly newText: string;
  readonly oldText: string;
}

export interface ThreadDocContextValue {
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
  readonly onJumpToDoc: (sourceMessageId: string, sourceDocKey: string) => void;
  readonly onReplyToDocUnit?: ((input: DocUnitReplyInput) => void) | undefined;
}

export const ThreadDocContext = createContext<ThreadDocContextValue | null>(null);
export const CurrentMessageIdContext = createContext<string | null>(null);

const EMPTY_THREAD_DOC_ENTRIES: ReadonlyArray<ThreadDocFenceEntry> = [];
const MAX_CACHED_MESSAGES = 512;

interface CachedMessageDocs {
  readonly text: string;
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
}

const messageDocCache = new Map<string, CachedMessageDocs>();

function cachedDocEntriesForMessage(id: string, text: string): ReadonlyArray<ThreadDocFenceEntry> {
  const cached = messageDocCache.get(id);
  if (cached && cached.text === text) {
    return cached.entries;
  }
  const entries: ThreadDocFenceEntry[] = [];
  if (DOC_FENCE_HINT_REGEX.test(text)) {
    for (const fence of extractDocFencesFromText(text)) {
      if (!fence.closed || !fence.after.trim()) continue;
      entries.push({
        docKey: docEntryKey(id, fence.fenceIndex),
        messageId: id,
        fenceIndex: fence.fenceIndex,
        title: fence.meta.title,
        version: fence.meta.version,
        body: fence.after,
      });
    }
  }
  const result = entries.length === 0 ? EMPTY_THREAD_DOC_ENTRIES : entries;
  if (messageDocCache.size >= MAX_CACHED_MESSAGES) {
    const oldest = messageDocCache.keys().next().value;
    if (oldest !== undefined) messageDocCache.delete(oldest);
  }
  messageDocCache.set(id, { text, entries: result });
  return result;
}

function collectThreadDocEntries(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<ThreadDocFenceEntry> {
  let out: ThreadDocFenceEntry[] | null = null;
  for (const entry of timelineEntries) {
    let id: string | null = null;
    let text: string | null = null;
    if (entry.kind === "message" && !entry.message.streaming) {
      id = entry.message.id;
      text = entry.message.text;
    } else if (entry.kind === "sent-message") {
      id = entry.id;
      text = entry.text;
    }
    if (id === null || text === null) continue;
    const messageEntries = cachedDocEntriesForMessage(id, text);
    if (messageEntries.length === 0) continue;
    if (!out) out = [];
    for (const doc of messageEntries) out.push(doc);
  }
  return out ?? EMPTY_THREAD_DOC_ENTRIES;
}

function areDocEntriesEqual(
  prev: ReadonlyArray<ThreadDocFenceEntry>,
  next: ReadonlyArray<ThreadDocFenceEntry>,
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.docKey !== b.docKey ||
      a.title !== b.title ||
      a.version !== b.version ||
      a.body !== b.body
    ) {
      return false;
    }
  }
  return true;
}

/** Keeps the thread's indexed doc fences referentially stable across streaming ticks. */
export function useStableThreadDocEntries(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<ThreadDocFenceEntry> {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<TimelineEntry> | null;
    readonly value: ReadonlyArray<ThreadDocFenceEntry>;
  }>({ source: null, value: EMPTY_THREAD_DOC_ENTRIES });

  if (state.source === timelineEntries) return state.value;
  const nextEntries = collectThreadDocEntries(timelineEntries);
  const value = areDocEntriesEqual(state.value, nextEntries) ? state.value : nextEntries;
  setState({ source: timelineEntries, value });
  return value;
}
