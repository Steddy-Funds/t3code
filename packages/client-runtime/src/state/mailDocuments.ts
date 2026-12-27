import {
  isMarkdownDocumentName,
  MAIL_DOCUMENT_MAX_BYTES,
  type MailComment,
  type MailDocument,
  type MailFileView,
  type MailMessageView,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import type { AgentMailMessage } from "./mailReply.ts";

export const VERY_LONG_DOCUMENT_CHARS = 80_000;
const LONG_DOCUMENT_LOOKAHEAD_CHARS = 16_000;

export interface MailDocumentCommentCount {
  readonly waiting: number;
  readonly sent: number;
}

export interface SplitLongDocumentResult {
  readonly shown: string;
  readonly truncated: boolean;
}

export interface AdjacentMailDocument {
  readonly index: number;
  readonly document: MailDocument;
}

export function isDisplayableMailDocument(
  document: MailDocument,
  file: MailFileView | undefined,
): boolean {
  if (!isMarkdownDocumentName(document.file)) return false;
  if (
    file !== undefined &&
    (!isMarkdownDocumentName(file.name) || file.bytes > MAIL_DOCUMENT_MAX_BYTES)
  ) {
    return false;
  }
  return true;
}

export function mailDocumentsOf(
  message: Pick<AgentMailMessage, "documents" | "files">,
): ReadonlyArray<MailDocument> {
  const documents = message.documents;
  if (documents === undefined || documents.length === 0) return [];
  return documents.filter((document) =>
    isDisplayableMailDocument(document, mailDocumentFile(message, document.file)),
  );
}

export function withoutDocumentFiles(message: AgentMailMessage): AgentMailMessage {
  const documents = mailDocumentsOf(message);
  if (documents.length === 0) return message;
  const documentFiles = new Set(documents.map(({ file }) => file));
  return {
    ...message,
    files: message.files.filter(({ name }) => !documentFiles.has(name)),
  };
}

export function mailDocumentFile(
  message: Pick<AgentMailMessage, "files">,
  fileName: string,
): MailFileView | undefined {
  return message.files.find(({ name }) => name === fileName);
}

export function resolveActiveDocumentIndex(
  documents: ReadonlyArray<MailDocument>,
  selectedFile: string | null,
): number {
  if (documents.length === 0) return -1;
  if (selectedFile === null) return 0;
  const found = documents.findIndex(({ file }) => file === selectedFile);
  return found === -1 ? 0 : found;
}

export function adjacentMailDocuments(
  documents: ReadonlyArray<MailDocument>,
  activeIndex: number,
): {
  readonly previous: AdjacentMailDocument | null;
  readonly next: AdjacentMailDocument | null;
} {
  const previousDocument = activeIndex > 0 ? documents[activeIndex - 1] : undefined;
  const nextDocument =
    activeIndex >= 0 && activeIndex + 1 < documents.length ? documents[activeIndex + 1] : undefined;
  return {
    previous:
      previousDocument === undefined
        ? null
        : { index: activeIndex - 1, document: previousDocument },
    next: nextDocument === undefined ? null : { index: activeIndex + 1, document: nextDocument },
  };
}

export function mailDocumentCommentCounts(
  messages: ReadonlyArray<MailMessageView>,
  comments: ReadonlyArray<MailComment>,
  seq: number,
): ReadonlyMap<string, MailDocumentCommentCount> {
  const counts = new Map<string, { waiting: number; sent: number }>();
  const bump = (file: string, bucket: "waiting" | "sent") => {
    const existing = counts.get(file);
    if (existing === undefined) {
      counts.set(file, bucket === "waiting" ? { waiting: 1, sent: 0 } : { waiting: 0, sent: 1 });
    } else {
      existing[bucket] += 1;
    }
  };
  for (const message of messages) {
    if (message.by !== "user") continue;
    for (const comment of message.reply.comments) {
      if (comment.seq === seq && comment.on.what === "text" && comment.on.file !== null) {
        bump(comment.on.file, "sent");
      }
    }
  }
  for (const comment of comments) {
    if (comment.seq === seq && comment.on.what === "text" && comment.on.file !== null) {
      bump(comment.on.file, "waiting");
    }
  }
  return counts;
}

export function highestDocumentCommentOffset(
  messages: ReadonlyArray<MailMessageView>,
  comments: ReadonlyArray<MailComment>,
  seq: number,
  file: string,
): number {
  let highest = 0;
  const consider = (comment: MailComment) => {
    if (comment.seq === seq && comment.on.what === "text" && comment.on.file === file) {
      highest = Math.max(highest, comment.on.end);
    }
  };
  for (const message of messages) {
    if (message.by !== "user") continue;
    for (const comment of message.reply.comments) consider(comment);
  }
  for (const comment of comments) consider(comment);
  return highest;
}

export function mailDocumentTitleForComment(
  messages: ReadonlyArray<MailMessageView>,
  comment: { readonly seq: number; readonly on: { readonly file: string | null } },
): string | null {
  const file = comment.on.file;
  if (file === null) return null;
  const message = messages.find((entry) => entry.by === "agent" && entry.seq === comment.seq);
  if (message?.by !== "agent") return null;
  return (
    message.documents?.find((document) => document.file === file)?.title ??
    Object.values(message.cards ?? {}).find(({ full }) =>
      full.preset === "document"
        ? full.file === file
        : full.preset === "before_after" &&
          full.pairs.some(({ before, after }) => before === file || after === file),
    )?.title ??
    null
  );
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

function fenceEndMatch(line: string, marker: "`" | "~", length: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, "");
  let run = 0;
  while (run < trimmed.length && trimmed[run] === marker) run += 1;
  if (run < length) return false;
  return trimmed.slice(run).trim() === "";
}

function safeSliceEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return splitsSurrogatePair(text, index) ? index - 1 : index;
}

export function splitLongDocument(
  markdown: string,
  maxChars = VERY_LONG_DOCUMENT_CHARS,
  minIncludeOffset = 0,
): SplitLongDocumentResult {
  const minRequired = minIncludeOffset > 0 ? Math.ceil(minIncludeOffset * 1.5) + 4_000 : 0;
  const target = Math.max(maxChars, minRequired);
  if (markdown.length <= target) {
    return { shown: markdown, truncated: false };
  }

  let openFence: { readonly marker: "`" | "~"; readonly length: number } | null = null;
  let offset = 0;
  let bestBeforeTarget = -1;
  let firstAfterTarget = -1;
  const minUsefulSplit = Math.max(minRequired, Math.floor(target * 0.5));
  const maxLookahead = target + LONG_DOCUMENT_LOOKAHEAD_CHARS;

  while (offset < markdown.length) {
    const newline = markdown.indexOf("\n", offset);
    const lineEnd = newline === -1 ? markdown.length : newline;
    const rawLine = markdown.slice(offset, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = newline === -1 ? markdown.length : newline + 1;

    if (openFence === null) {
      const openMatch = FENCE_OPEN.exec(line);
      if (openMatch !== null) {
        const token = openMatch[1]!;
        const marker = token[0] as "`" | "~";
        if (marker !== "`" || !line.slice(openMatch[0].length).includes("`")) {
          openFence = { marker, length: token.length };
        }
      } else if (line.trim() === "" && offset > 0) {
        if (offset <= target) {
          if (offset >= minUsefulSplit) bestBeforeTarget = offset;
        } else if (offset <= maxLookahead) {
          firstAfterTarget = offset;
          break;
        } else {
          break;
        }
      }
    } else if (fenceEndMatch(line, openFence.marker, openFence.length)) {
      openFence = null;
    }

    offset = nextOffset;
  }

  let cut = bestBeforeTarget;
  if (cut === -1) cut = firstAfterTarget;
  if (cut === -1) {
    const nextNewline = markdown.indexOf("\n", target);
    cut =
      nextNewline !== -1 && nextNewline <= maxLookahead
        ? nextNewline
        : safeSliceEnd(markdown, target);
  }

  if (cut >= markdown.length || markdown.slice(cut).trim() === "") {
    return { shown: markdown, truncated: false };
  }
  return {
    shown: markdown.slice(0, cut).trimEnd(),
    truncated: true,
  };
}

export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}
