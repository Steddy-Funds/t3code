import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailComment,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { serializeRenderedMarkdownBlock } from "@t3tools/shared/markdownClipboard";
import { truncate } from "@t3tools/shared/String";

import {
  captureAssistantMessageSelector,
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "~/lib/assistantTextSelection";

import { tableDataRows } from "../chat/MessageSwipeReply";

export type MailTextComment = MailComment & {
  readonly on: Extract<MailComment["on"], { readonly what: "text" }>;
};

export interface MailTextTarget {
  readonly seq: number;
  readonly file: string | null;
}

export interface MailTextAnchor {
  readonly heading?: string | undefined;
  readonly quote: string;
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly suffix: string;
}

interface NewMailTextComment extends MailTextTarget, MailTextAnchor {
  readonly id: string;
  readonly text: string;
}

type MailTextLabel =
  | { readonly kind: "row"; readonly label: string }
  | { readonly kind: "heading"; readonly label: string }
  | { readonly kind: "quote"; readonly label: string };

interface ParsedMarkdownTableQuote {
  readonly kind: "row" | "table";
  readonly headerCells: ReadonlyArray<string>;
  readonly rowCells: ReadonlyArray<string>;
}

export interface ResolvedMailTextComment {
  readonly kind: "range" | "row" | "table";
  readonly range: Range;
  readonly anchorBlock: HTMLElement;
  readonly row: HTMLElement | null;
}

const LABEL_MAX_CHARS = 48;
const TABLE_SEPARATOR_LINE = /^\|(?:\s*:?-+:?\s*\|)+$/;
const HEADING_SKIPPED_SELECTOR =
  '[data-citation-exclude="true"], [data-swipe-reply-ignore], [aria-hidden="true"], .select-none, .sr-only, button, script, style, svg';

export const isMailTextComment = (comment: MailComment): comment is MailTextComment =>
  comment.on.what === "text";

export const mailTextSourceKey = ({ seq, file }: MailTextTarget): string =>
  JSON.stringify([seq, file]);

export function parseMailTextSourceKey(raw: string): MailTextTarget | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [seq, file] = parsed as [unknown, unknown];
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return null;
    if (file !== null && (typeof file !== "string" || file.length === 0)) return null;
    return { seq, file };
  } catch {
    return null;
  }
}

function clampStart(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let end = maxChars;
  if (splitsSurrogatePair(value, end)) end -= 1;
  return value.slice(0, end);
}

function clampEnd(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let start = value.length - maxChars;
  if (splitsSurrogatePair(value, start)) start += 1;
  return value.slice(start);
}

const normalizeSpace = (text: string) => text.replace(/\s+/g, " ").trim();

export function canCommentOnMailTextTarget(
  messages: ReadonlyArray<MailMessageView>,
  target: MailTextTarget,
): boolean {
  const said = messages.find((message) => message.by === "agent" && message.seq === target.seq);
  if (said === undefined || said.by !== "agent") return false;
  return target.file === null || said.files.some((file) => file.name === target.file);
}

const matchesTarget =
  (target: MailTextTarget) =>
  (comment: MailComment): comment is MailTextComment =>
    isMailTextComment(comment) && comment.seq === target.seq && comment.on.file === target.file;

export function mailTextCommentsOn(
  messages: ReadonlyArray<MailMessageView>,
  comments: ReadonlyArray<MailComment>,
  target: MailTextTarget,
): {
  readonly sent: ReadonlyArray<MailTextComment>;
  readonly waiting: ReadonlyArray<MailTextComment>;
} {
  const match = matchesTarget(target);
  return {
    sent: messages.flatMap((message) =>
      message.by === "user" ? message.reply.comments.filter(match) : [],
    ),
    waiting: comments.filter(match),
  };
}

export function withMailTextComment(
  messages: ReadonlyArray<MailMessageView>,
  reply: MailReply,
  input: NewMailTextComment,
): MailReply {
  if (!canCommentOnMailTextTarget(messages, input)) return reply;
  const text = clampStart(input.text.trim(), MAIL_COMMENT_MAX_CHARS);
  if (text === "") return reply;
  if (reply.comments.some((comment) => comment.id === input.id)) {
    return {
      ...reply,
      comments: reply.comments.map((comment) =>
        comment.id === input.id ? { ...comment, text } : comment,
      ),
    };
  }
  if (reply.comments.length >= MAIL_REPLY_MAX_COMMENTS) return reply;
  const heading = input.heading
    ? clampStart(input.heading.trim(), COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS)
    : "";
  const start = Math.max(0, Math.trunc(input.start));
  const end = Math.max(start, Math.trunc(input.end));
  const comment: MailTextComment = {
    id: input.id,
    seq: input.seq,
    text,
    on: {
      what: "text",
      file: input.file,
      ...(heading ? { heading } : {}),
      quote: clampStart(input.quote, COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
      start,
      end,
      prefix: clampEnd(input.prefix, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS),
      suffix: clampStart(input.suffix, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS),
    },
  };
  return { ...reply, comments: [...reply.comments, comment] };
}

export function withUpdatedMailTextComment(
  reply: MailReply,
  id: string,
  rawText: string,
): MailReply {
  const text = clampStart(rawText.trim(), MAIL_COMMENT_MAX_CHARS);
  if (text === "") return reply;
  if (!reply.comments.some((comment) => comment.id === id)) return reply;
  return {
    ...reply,
    comments: reply.comments.map((comment) => (comment.id === id ? { ...comment, text } : comment)),
  };
}

export function withoutMailTextComments(reply: MailReply, ids: ReadonlyArray<string>): MailReply {
  return {
    ...reply,
    comments: reply.comments.filter(({ id }) => !ids.includes(id)),
  };
}

export function withMailTextCommentsBack(
  reply: MailReply,
  removed: ReadonlyArray<MailComment>,
): MailReply {
  const present = new Set(reply.comments.map(({ id }) => id));
  return {
    ...reply,
    comments: [...removed.filter(({ id }) => !present.has(id)), ...reply.comments].slice(
      0,
      MAIL_REPLY_MAX_COMMENTS,
    ),
  };
}

function splitTableLine(line: string): string[] {
  const inner = line.slice(1, -1);
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (const char of inner) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      current += char;
      continue;
    }
    if (char === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function stripCellMarkdown(cell: string): string {
  return cell
    .replaceAll("\\|", "|")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseMarkdownTableQuote(quote: string): ParsedMarkdownTableQuote | null {
  const lines = quote
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 3) return null;
  if (!TABLE_SEPARATOR_LINE.test(lines[1]!)) return null;
  if (lines.some((line) => !line.startsWith("|") || !line.endsWith("|"))) return null;
  return {
    kind: lines.length === 3 ? "row" : "table",
    headerCells: splitTableLine(lines[0]!).map(stripCellMarkdown),
    rowCells: splitTableLine(lines[2]!).map(stripCellMarkdown),
  };
}

function isWholeSingleRowTable(
  on: Pick<MailTextAnchor, "quote"> & Partial<Pick<MailTextAnchor, "start" | "end" | "prefix">>,
  table: ParsedMarkdownTableQuote,
): boolean {
  if (table.kind !== "row") return true;
  const headerText = normalizeSpace(table.headerCells.join(" "));
  if (headerText.length === 0) return false;
  const rowText = normalizeSpace(table.rowCells.join(" "));
  const fullText = rowText ? `${headerText} ${rowText}` : headerText;
  const span = (on.end ?? 0) - (on.start ?? 0);
  if (span <= 0) return false;
  const expectedRow = Math.min(rowText.length, ASSISTANT_CITATION_MAX_TEXT_LENGTH);
  const expectedFull = Math.min(fullText.length, ASSISTANT_CITATION_MAX_TEXT_LENGTH);
  if (expectedFull > expectedRow) {
    return Math.abs(span - expectedFull) < Math.abs(span - expectedRow);
  }
  const prefix = normalizeSpace(on.prefix ?? "");
  if (prefix.length === 0) return false;
  const tail = headerText.slice(-Math.min(headerText.length, prefix.length));
  return !prefix.endsWith(tail);
}

export function mailTextCommentLabel(
  on: Pick<MailTextAnchor, "quote" | "heading"> &
    Partial<Pick<MailTextAnchor, "start" | "end" | "prefix">>,
): MailTextLabel {
  const table = parseMarkdownTableQuote(on.quote);
  if (table !== null) {
    if (!isWholeSingleRowTable(on, table)) {
      const first = table.rowCells.find((cell) => cell.length > 0) ?? table.headerCells[0] ?? "";
      const label = truncate(first || on.heading || "", LABEL_MAX_CHARS);
      return { kind: "row", label };
    }
    const heading = on.heading?.trim();
    if (heading) {
      return { kind: "heading", label: truncate(normalizeSpace(heading), LABEL_MAX_CHARS) };
    }
    const headers = table.headerCells.filter((cell) => cell.length > 0).join(" · ");
    return {
      kind: "quote",
      label: truncate(headers || normalizeSpace(on.quote), LABEL_MAX_CHARS),
    };
  }
  const heading = on.heading?.trim();
  if (heading && normalizeSpace(on.quote) === normalizeSpace(heading)) {
    return { kind: "heading", label: truncate(normalizeSpace(heading), LABEL_MAX_CHARS) };
  }
  const quoteLine = normalizeSpace(on.quote);
  return {
    kind: "quote",
    label: truncate(quoteLine || normalizeSpace(heading ?? ""), LABEL_MAX_CHARS),
  };
}

function cleanElementText(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const skipped of clone.querySelectorAll(HEADING_SKIPPED_SELECTOR)) {
    skipped.remove();
  }
  return normalizeSpace(clone.textContent ?? "");
}

function headingForNode(source: HTMLElement, target: Node): string | undefined {
  const element =
    target.nodeType === Node.ELEMENT_NODE ? (target as Element) : target.parentElement;
  if (!element || !source.contains(element)) return undefined;
  const ownHeading = element.closest("h1, h2, h3, h4, h5, h6");
  if (ownHeading && source.contains(ownHeading)) {
    const text = cleanElementText(ownHeading);
    return text || undefined;
  }
  const headings = [...source.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter(
    (heading) =>
      !heading.closest('[data-citation-exclude="true"], [data-swipe-reply-ignore], .sr-only'),
  );
  let nearest: Element | undefined;
  for (const heading of headings) {
    if (heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) {
      nearest = heading;
    } else {
      break;
    }
  }
  if (!nearest) return undefined;
  const text = cleanElementText(nearest);
  return text || undefined;
}

export function captureMailSectionAnchor(
  source: HTMLElement,
  section: HTMLElement,
): MailTextAnchor | null {
  if (!source.contains(section)) return null;
  const heading = headingForNode(source, section);
  if (section.tagName === "TR") {
    const quote = serializeRenderedMarkdownBlock(section).trim();
    if (!quote) return null;
    const selector = captureAssistantMessageSelector(source, section);
    return {
      ...(heading ? { heading } : {}),
      quote,
      start: selector?.start ?? 0,
      end: selector?.end ?? 0,
      prefix: selector?.prefix ?? "",
      suffix: selector?.suffix ?? "",
    };
  }
  const table =
    section.tagName === "TABLE"
      ? section
      : section.classList.contains("chat-markdown-table-container")
        ? section.querySelector<HTMLElement>("table")
        : null;
  if (table) {
    const quote = serializeRenderedMarkdownBlock(table).trim();
    if (!quote) return null;
    const selector = captureAssistantMessageSelector(source, section);
    return {
      ...(heading ? { heading } : {}),
      quote,
      start: selector?.start ?? 0,
      end: selector?.end ?? 0,
      prefix: selector?.prefix ?? "",
      suffix: selector?.suffix ?? "",
    };
  }
  const selector = captureAssistantMessageSelector(source, section);
  if (!selector) return null;
  return {
    ...(heading ? { heading } : {}),
    quote: selector.text,
    start: selector.start,
    end: selector.end,
    prefix: selector.prefix,
    suffix: selector.suffix,
  };
}

export function captureMailSelectionAnchor(
  viewport: HTMLElement,
  selection: Selection | null,
): {
  readonly source: HTMLElement;
  readonly target: MailTextTarget;
  readonly anchor: MailTextAnchor;
  readonly range: Range;
} | null {
  const captured = captureAssistantTextSelection(viewport, selection);
  if (!captured) return null;
  const rawKey = captured.source.dataset.assistantCitationSource;
  if (!rawKey) return null;
  const target = parseMailTextSourceKey(rawKey);
  if (!target) return null;
  const heading = headingForNode(captured.source, captured.range.startContainer);
  return {
    source: captured.source,
    target,
    anchor: {
      ...(heading ? { heading } : {}),
      quote: captured.selector.text,
      start: captured.selector.start,
      end: captured.selector.end,
      prefix: captured.selector.prefix,
      suffix: captured.selector.suffix,
    },
    range: captured.range,
  };
}

function disambiguateByContext(
  source: HTMLElement,
  candidates: ReadonlyArray<HTMLElement>,
  on: Pick<MailTextComment["on"], "prefix" | "suffix" | "start" | "end">,
): HTMLElement | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const wantPrefix = on.prefix.replace(/\s+/g, " ");
  const wantSuffix = on.suffix.replace(/\s+/g, " ");
  const matched = candidates.filter((candidate) => {
    const selector = captureAssistantMessageSelector(source, candidate);
    if (!selector) return false;
    const prefix = selector.prefix.replace(/\s+/g, " ");
    const suffix = selector.suffix.replace(/\s+/g, " ");
    const prefixOk =
      wantPrefix.length === 0 || prefix.endsWith(wantPrefix) || wantPrefix.endsWith(prefix);
    const suffixOk =
      wantSuffix.length === 0 || suffix.startsWith(wantSuffix) || wantSuffix.startsWith(suffix);
    return prefixOk && suffixOk;
  });
  return matched.length === 1 ? matched[0]! : null;
}

function rangeOfElement(element: HTMLElement): Range {
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  return range;
}

function anchorBlockForNode(source: HTMLElement, node: Node): HTMLElement {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!element || !source.contains(element)) return source;
  const tableContainer = element.closest<HTMLElement>(".chat-markdown-table-container");
  if (tableContainer && source.contains(tableContainer)) return tableContainer;
  const root = element.closest<HTMLElement>(".chat-markdown");
  if (root && source.contains(root)) {
    let current: Element | null = element;
    while (current && current.parentElement !== root) current = current.parentElement;
    if (current instanceof HTMLElement) return current;
  }
  return element instanceof HTMLElement ? element : source;
}

export function resolveMailTextComment(
  source: HTMLElement,
  on: MailTextComment["on"],
): ResolvedMailTextComment | null {
  const tableQuote = parseMarkdownTableQuote(on.quote);
  if (tableQuote !== null) {
    const want = on.quote.trim();
    const wantNormalized = normalizeSpace(want);
    if (!isWholeSingleRowTable(on, tableQuote)) {
      const allRows = [...source.querySelectorAll<HTMLElement>("table")]
        .filter((table) => !table.closest("[data-swipe-reply-ignore]"))
        .flatMap((table) => tableDataRows(table));
      let matches = allRows.filter((row) => serializeRenderedMarkdownBlock(row).trim() === want);
      if (matches.length === 0) {
        matches = allRows.filter(
          (row) => normalizeSpace(serializeRenderedMarkdownBlock(row)) === wantNormalized,
        );
      }
      const row = disambiguateByContext(source, matches, on);
      if (row) {
        const anchorBlock =
          row.closest<HTMLElement>(".chat-markdown-table-container") ??
          row.closest<HTMLElement>("table") ??
          row;
        return { kind: "row", range: rangeOfElement(row), anchorBlock, row };
      }
    } else {
      const tables = [...source.querySelectorAll<HTMLElement>("table")].filter(
        (table) => !table.closest("[data-swipe-reply-ignore]"),
      );
      let matches = tables.filter((table) => serializeRenderedMarkdownBlock(table).trim() === want);
      if (matches.length === 0) {
        matches = tables.filter(
          (table) => normalizeSpace(serializeRenderedMarkdownBlock(table)) === wantNormalized,
        );
      }
      const table = disambiguateByContext(source, matches, on);
      if (table) {
        const anchorBlock = table.closest<HTMLElement>(".chat-markdown-table-container") ?? table;
        return { kind: "table", range: rangeOfElement(table), anchorBlock, row: null };
      }
    }
  }
  const range = resolveAssistantCitationRange(source, {
    text: on.quote,
    start: on.start,
    end: on.end,
    prefix: on.prefix,
    suffix: on.suffix,
  });
  if (!range) return null;
  return {
    kind: "range",
    range,
    anchorBlock: anchorBlockForNode(source, range.endContainer),
    row: null,
  };
}
