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

interface FinishedMessageDocs {
  readonly id: string;
  readonly text: string;
  readonly docs: ReadonlyArray<ThreadDocFenceEntry>;
}

interface ThreadDocIndex {
  readonly messages: ReadonlyArray<FinishedMessageDocs>;
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
}

const NO_DOCS: ReadonlyArray<ThreadDocFenceEntry> = [];
const EMPTY_INDEX: ThreadDocIndex = { messages: [], entries: NO_DOCS };

function docsInMessage(id: string, text: string): ReadonlyArray<ThreadDocFenceEntry> {
  if (!DOC_FENCE_HINT_REGEX.test(text)) return NO_DOCS;
  return extractDocFencesFromText(text).flatMap((fence) =>
    fence.closed && fence.after.trim()
      ? [
          {
            docKey: docEntryKey(id, fence.fenceIndex),
            messageId: id,
            fenceIndex: fence.fenceIndex,
            title: fence.meta.title,
            version: fence.meta.version,
            body: fence.after,
          },
        ]
      : [],
  );
}

function finishedMessage(entry: TimelineEntry) {
  if (entry.kind === "message" && !entry.message.streaming) return entry.message;
  return entry.kind === "sent-message" ? entry : null;
}

/** Returns `previous` itself while no finished message was added, removed or rewritten. */
function indexThreadDocs(
  previous: ThreadDocIndex,
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ThreadDocIndex {
  const finished = timelineEntries.flatMap((entry) => finishedMessage(entry) ?? []);
  const unchanged =
    finished.length === previous.messages.length &&
    finished.every(({ id, text }, index) => {
      const known = previous.messages[index]!;
      return known.id === id && known.text === text;
    });
  if (unchanged) return previous;

  const knownById = new Map(previous.messages.map((message) => [message.id, message]));
  const messages = finished.map(({ id, text }): FinishedMessageDocs => {
    const known = knownById.get(id);
    return known?.text === text ? known : { id, text, docs: docsInMessage(id, text) };
  });
  const entries = messages.flatMap((message) => message.docs);
  const sameDocs =
    entries.length === previous.entries.length &&
    entries.every((doc, index) => doc === previous.entries[index]);
  return { messages, entries: sameDocs ? previous.entries : entries };
}

/** The docs in the thread's finished messages; the same array until one of them changes. */
export function useStableThreadDocEntries(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<ThreadDocFenceEntry> {
  const [index, setIndex] = useState(EMPTY_INDEX);
  const next = indexThreadDocs(index, timelineEntries);
  // A streamed update changes no finished message, so it neither rescans the thread nor renders twice.
  if (next !== index) setIndex(next);
  return next.entries;
}
