import { createContext, useState } from "react";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH, type EnvironmentId } from "@t3tools/contracts";
import {
  DOC_FENCE_HINT_REGEX,
  docEntryKey,
  extractDocFencesFromText,
  isWorkspaceRelativeDocPath,
  type DocDiffMode,
  type DocFenceMeta,
  type ThreadDocFenceEntry,
} from "@t3tools/shared/docDiff";

export interface MobileDocUnitReplyInput {
  readonly messageId: string | null;
  readonly newText: string;
  readonly oldText: string;
}

export interface MobileThreadDocContextValue {
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | null;
  readonly onJumpToDoc?: ((sourceMessageId: string, sourceDocKey: string) => void) | undefined;
  readonly onReplyToDocUnit?: ((input: MobileDocUnitReplyInput) => void) | undefined;
}

export interface MobileThreadDocMessageSource {
  readonly id: string;
  readonly text: string;
}

export const MobileThreadDocContext = createContext<MobileThreadDocContextValue | null>(null);
export const MobileCurrentMessageIdContext = createContext<string | null>(null);

const EMPTY_MOBILE_THREAD_DOC_ENTRIES: ReadonlyArray<ThreadDocFenceEntry> = [];
const MAX_CACHED_MESSAGES = 512;

interface CachedMobileMessageDocs {
  readonly text: string;
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
}

const mobileMessageDocCache = new Map<string, CachedMobileMessageDocs>();

function cachedDocEntriesForMobileMessage(
  id: string,
  text: string,
): ReadonlyArray<ThreadDocFenceEntry> {
  const cached = mobileMessageDocCache.get(id);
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
  const result = entries.length === 0 ? EMPTY_MOBILE_THREAD_DOC_ENTRIES : entries;
  if (mobileMessageDocCache.size >= MAX_CACHED_MESSAGES) {
    const oldest = mobileMessageDocCache.keys().next().value;
    if (oldest !== undefined) mobileMessageDocCache.delete(oldest);
  }
  mobileMessageDocCache.set(id, { text, entries: result });
  return result;
}

export function collectMobileThreadDocEntries(
  messages: ReadonlyArray<MobileThreadDocMessageSource>,
): ReadonlyArray<ThreadDocFenceEntry> {
  let out: ThreadDocFenceEntry[] | null = null;
  for (const message of messages) {
    const messageEntries = cachedDocEntriesForMobileMessage(message.id, message.text);
    if (messageEntries.length === 0) continue;
    if (!out) out = [];
    for (const doc of messageEntries) out.push(doc);
  }
  return out ?? EMPTY_MOBILE_THREAD_DOC_ENTRIES;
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

/** Keeps the mobile thread's indexed doc fences referentially stable across streaming ticks. */
export function useStableMobileThreadDocEntries<T>(
  source: T,
  collect: (source: T) => ReadonlyArray<MobileThreadDocMessageSource>,
): ReadonlyArray<ThreadDocFenceEntry> {
  const [state, setState] = useState<{
    readonly source: T | null;
    readonly value: ReadonlyArray<ThreadDocFenceEntry>;
  }>({ source: null, value: EMPTY_MOBILE_THREAD_DOC_ENTRIES });

  if (state.source === source) return state.value;
  const nextEntries = collectMobileThreadDocEntries(collect(source));
  const value = areDocEntriesEqual(state.value, nextEntries) ? state.value : nextEntries;
  setState({ source, value });
  return value;
}

/** Formats plain fallback text as a Markdown blockquote for the mobile composer. */
export function formatMobileReplyQuote(text: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  const kept: string[] = [];
  for (const line of lines) {
    if (!line.trim() && !kept.at(-1)?.trim()) continue;
    kept.push(line);
  }
  while (kept.length > 0 && !kept.at(-1)?.trim()) kept.pop();
  let quoted = kept.join("\n");
  if (quoted.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
    let end = ASSISTANT_CITATION_MAX_TEXT_LENGTH;
    if (/[\uD800-\uDBFF]/.test(quoted[end - 1] ?? "")) end -= 1;
    quoted = quoted.slice(0, end).trimEnd();
  }
  if (!quoted) return null;
  return `${quoted
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}\n\n`;
}

/** Whether a changed mobile doc text block may enable OS text selection without leaking deletions or markers. */
export function isMobileDiffTextSelectable(mode: DocDiffMode, hasDiffMarkers: boolean): boolean {
  return !hasDiffMarkers || mode === "clean";
}

/** Resolves a workspace-relative `base=file:` path only when no inline or thread base applies. */
export function resolveMobileWorkspaceBasePath(input: {
  readonly meta: DocFenceMeta;
  readonly hasInlineBefore: boolean;
  readonly hasThreadBase: boolean;
}): string | null {
  if (input.hasInlineBefore || input.hasThreadBase) return null;
  if (input.meta.base.kind !== "file") return null;
  return isWorkspaceRelativeDocPath(input.meta.base.path) ? input.meta.base.path : null;
}

export type MobileDocUnitReplyOutcome<TSelector> =
  | { readonly kind: "citation"; readonly selector: TSelector }
  | { readonly kind: "quote"; readonly text: string }
  | { readonly kind: "none" };

/** Picks a real citation when revised text maps to the current assistant message, else falls back to a plain quote. */
export function resolveMobileDocUnitReply<TSelector>(input: {
  readonly newText: string;
  readonly oldText: string;
  readonly assistantMessageText: string | null;
  readonly findSelector: (markdown: string, text: string) => TSelector | null;
}): MobileDocUnitReplyOutcome<TSelector> {
  const newText = input.newText.trim();
  const oldText = input.oldText.trim();
  if (newText && input.assistantMessageText) {
    const selector = input.findSelector(input.assistantMessageText, newText);
    if (selector !== null) {
      return { kind: "citation", selector };
    }
  }
  const fallback = newText || oldText;
  return fallback ? { kind: "quote", text: fallback } : { kind: "none" };
}
