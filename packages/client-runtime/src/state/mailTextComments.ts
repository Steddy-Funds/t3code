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
import { truncate } from "@t3tools/shared/String";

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

export interface NewMailTextComment extends MailTextTarget, MailTextAnchor {
  readonly id: string;
  readonly text: string;
}

export type MailTextLabel =
  | { readonly kind: "row"; readonly label: string }
  | { readonly kind: "heading"; readonly label: string }
  | { readonly kind: "quote"; readonly label: string };

export interface ParsedMarkdownTableQuote {
  readonly kind: "row" | "table";
  readonly headerCells: ReadonlyArray<string>;
  readonly rowCells: ReadonlyArray<string>;
}

export type MarkdownTableAlignment = "left" | "center" | "right" | null;

const LABEL_MAX_CHARS = 48;
const TABLE_SEPARATOR_LINE = /^\|(?:\s*:?-+:?\s*\|)+$/;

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
  if (
    text === "" ||
    messages.some(
      (message) =>
        message.by === "user" && message.reply.comments.some((comment) => comment.id === input.id),
    )
  ) {
    return reply;
  }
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

function tableAlignmentMarker(alignment: MarkdownTableAlignment | undefined): string {
  if (alignment === "left") return ":---";
  if (alignment === "center") return ":---:";
  if (alignment === "right") return "---:";
  return "---";
}

function formatTableRowLine(cells: ReadonlyArray<string>, columns: number): string {
  const padded = Array.from({ length: columns }, (_, index) =>
    (cells[index] ?? "").replace(/\r?\n+/g, " ").trim(),
  );
  return `| ${padded.join(" | ")} |`;
}

/**
 * Formats a header + single body row in the same GFM shape that web's
 * `serializeRenderedMarkdownBlock(tr)` emits; callers pass pre-escaped Markdown cells.
 */
export function serializeMarkdownTableRowQuote(
  headerCells: ReadonlyArray<string>,
  rowCells: ReadonlyArray<string>,
  alignments?: ReadonlyArray<MarkdownTableAlignment>,
): string {
  const columns = Math.max(headerCells.length, rowCells.length);
  if (columns === 0) return "";
  const separator = `| ${Array.from({ length: columns }, (_, index) =>
    tableAlignmentMarker(alignments?.[index]),
  ).join(" | ")} |`;
  return [
    formatTableRowLine(headerCells, columns),
    separator,
    formatTableRowLine(rowCells, columns),
  ].join("\n");
}

export function serializeMarkdownTableQuote(
  headerCells: ReadonlyArray<string>,
  bodyRows: ReadonlyArray<ReadonlyArray<string>>,
  alignments?: ReadonlyArray<MarkdownTableAlignment>,
): string {
  const columns = Math.max(headerCells.length, ...bodyRows.map((row) => row.length));
  if (columns === 0) return "";
  const separator = `| ${Array.from({ length: columns }, (_, index) =>
    tableAlignmentMarker(alignments?.[index]),
  ).join(" | ")} |`;
  return [
    formatTableRowLine(headerCells, columns),
    separator,
    ...bodyRows.map((row) => formatTableRowLine(row, columns)),
  ].join("\n");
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

function sameCells(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return (
    left.length === right.length &&
    left.every((cell, index) => normalizeSpace(cell) === normalizeSpace(right[index]!))
  );
}

/** Matches a serialized table or row quote even when inline formatting differs slightly across clients. */
export function markdownTableQuotesMatch(candidateQuote: string, wantQuote: string): boolean {
  const candidate = candidateQuote.trim();
  const want = wantQuote.trim();
  if (candidate === want || normalizeSpace(candidate) === normalizeSpace(want)) return true;
  const parsedCandidate = parseMarkdownTableQuote(candidate);
  const parsedWant = parseMarkdownTableQuote(want);
  if (parsedCandidate === null || parsedWant === null) return false;
  if (parsedCandidate.kind !== parsedWant.kind) return false;
  if (!sameCells(parsedCandidate.headerCells, parsedWant.headerCells)) return false;
  if (parsedCandidate.kind === "row") {
    return sameCells(parsedCandidate.rowCells, parsedWant.rowCells);
  }
  const candidateLines = candidate
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const wantLines = want
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (candidateLines.length !== wantLines.length) return false;
  return candidateLines
    .slice(2)
    .every((line, index) =>
      sameCells(
        splitTableLine(line).map(stripCellMarkdown),
        splitTableLine(wantLines[index + 2]!).map(stripCellMarkdown),
      ),
    );
}

export function isWholeSingleRowTable(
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
