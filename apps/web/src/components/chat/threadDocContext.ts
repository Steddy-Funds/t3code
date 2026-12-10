import { createContext, useState } from "react";
import { extractThreadDocFences, type ThreadDocFenceEntry } from "@t3tools/shared/docDiff";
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

function docEntriesSignature(entries: ReadonlyArray<ThreadDocFenceEntry>): string {
  if (entries.length === 0) return "";
  return entries
    .map(
      (entry) =>
        `${entry.docKey}\0${entry.title ?? ""}\0${entry.version ?? ""}\0${entry.body.length}\0${entry.body}`,
    )
    .join("\u0001");
}

function collectDocMessages(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<{ readonly id: string; readonly text: string }> {
  const messages: Array<{ readonly id: string; readonly text: string }> = [];
  for (const entry of timelineEntries) {
    if (
      entry.kind === "message" &&
      !entry.message.streaming &&
      entry.message.text.includes("doc")
    ) {
      messages.push({ id: entry.message.id, text: entry.message.text });
    } else if (entry.kind === "sent-message" && entry.text.includes("doc")) {
      messages.push({ id: entry.id, text: entry.text });
    }
  }
  return messages;
}

/** Keeps the thread's indexed doc fences referentially stable across streaming ticks. */
export function useStableThreadDocEntries(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyArray<ThreadDocFenceEntry> {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<TimelineEntry> | null;
    readonly signature: string;
    readonly value: ReadonlyArray<ThreadDocFenceEntry>;
  }>({ source: null, signature: "", value: EMPTY_THREAD_DOC_ENTRIES });

  if (state.source === timelineEntries) return state.value;
  const messages = collectDocMessages(timelineEntries);
  const nextEntries =
    messages.length === 0 ? EMPTY_THREAD_DOC_ENTRIES : extractThreadDocFences(messages);
  const signature = docEntriesSignature(nextEntries);
  const value = signature === state.signature ? state.value : nextEntries;
  setState({ source: timelineEntries, signature, value });
  return value;
}
