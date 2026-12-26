import { headingSlug, mailDocumentsOf } from "@t3tools/client-runtime/state/mailDocuments";
import { linkedMailFile } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  isWholeSingleRowTable,
  type MailTextAnchor,
  type MailTextComment,
  type MarkdownTableAlignment,
  markdownTableQuotesMatch,
  parseMarkdownTableQuote,
  serializeMarkdownTableQuote,
  serializeMarkdownTableRowQuote,
} from "@t3tools/client-runtime/state/mailTextComments";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
} from "@t3tools/shared/assistantCitations";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { isDocFenceLanguage, splitDocFenceBody } from "@t3tools/shared/docDiff";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import type { PhrasingContent, Root, RootContent, Table, TableCell } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  markdownReferenceDefinitions,
  markdownWithHtml,
  splitLeadingBom,
  withReferenceDefinitions,
  type MarkdownNode,
} from "../../lib/markdownDocument";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

const normalizeSpace = (text: string) => text.replace(/\s+/g, " ").trim();
const normalizeWhitespace = (text: string) => text.replace(/\s+/g, " ");

export interface MailCommentHeadingBlock {
  readonly kind: "heading";
  readonly id: string;
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly slug: string;
  readonly heading: string;
  readonly plainStart: number;
  readonly plainEnd: number;
  readonly anchor: MailTextAnchor;
}

export interface MailCommentTableCell {
  readonly key: string;
  readonly plain: string;
  readonly markdown: string;
}

export interface MailCommentTableRow {
  readonly id: string;
  readonly index: number;
  readonly cells: ReadonlyArray<MailCommentTableCell>;
  readonly quote: string;
  readonly plainStart: number;
  readonly plainEnd: number;
  readonly anchor: MailTextAnchor;
}

export interface MailCommentTableBlock {
  readonly kind: "table";
  readonly id: string;
  readonly heading?: string | undefined;
  readonly alignments: ReadonlyArray<MarkdownTableAlignment>;
  readonly headers: ReadonlyArray<MailCommentTableCell>;
  readonly rows: ReadonlyArray<MailCommentTableRow>;
  readonly tableQuote: string;
  readonly tablePlainStart: number;
  readonly tablePlainEnd: number;
  readonly tableAnchor: MailTextAnchor;
}

export interface MailCommentProseBlock {
  readonly kind: "prose";
  readonly id: string;
  readonly heading?: string | undefined;
  readonly markdown: string;
  readonly plainText: string;
  readonly plainStart: number;
  readonly plainEnd: number;
}

export type MailCommentBlock =
  | MailCommentHeadingBlock
  | MailCommentTableBlock
  | MailCommentProseBlock;

export interface MailCommentDocument {
  readonly blocks: ReadonlyArray<MailCommentBlock>;
  readonly fullPlainText: string;
}

export interface MailCommentEntry {
  readonly comment: MailTextComment;
  readonly sent: boolean;
}

export interface ResolvedMobileComments {
  readonly headingComments: ReadonlyMap<string, ReadonlyArray<MailCommentEntry>>;
  readonly proseComments: ReadonlyMap<string, ReadonlyArray<MailCommentEntry>>;
  readonly rowComments: ReadonlyMap<string, ReadonlyArray<MailCommentEntry>>;
  readonly tableComments: ReadonlyMap<string, ReadonlyArray<MailCommentEntry>>;
  readonly unresolved: ReadonlyArray<MailCommentEntry>;
  readonly commentBlockId: ReadonlyMap<string, string>;
}

export interface PassageMatchCandidate {
  readonly anchor: MailTextAnchor;
  readonly index: number;
  readonly count: number;
}

const MAIL_FILE_HREF_LINK =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)|(?<!!)\[([^[\]\n]+)\]\((t3-context:\/\/v1\/mail-file\/[^)\s]+)\)/g;

/** Replaces bare document filenames in link labels with the document's agent title. */
export function rewriteDocumentLinkLabels(markdown: string, message: AgentMailMessage): string {
  const documents = mailDocumentsOf(message);
  if (documents.length === 0 || !markdown.includes("t3-context://v1/mail-file/")) return markdown;
  const titleByFile = new Map(documents.map((doc) => [doc.file, doc.title]));
  return markdown.replace(
    MAIL_FILE_HREF_LINK,
    (whole, code: string | undefined, label?: string, href?: string) => {
      if (code !== undefined || label === undefined || href === undefined) return whole;
      const parsed = parseComposerContextHref(href);
      if (parsed === null) return whole;
      const file = linkedMailFile(message.files, parsed);
      if (file === undefined) return whole;
      const docTitle = titleByFile.get(file.name);
      if (docTitle === undefined || label.trim() !== file.name) return whole;
      const safeTitle = docTitle.replace(/[\\[\]]/g, "\\$&");
      return `[${safeTitle}](${href})`;
    },
  );
}

function wrapInlineCodeForCell(code: string): string {
  const longestRun = [...(code.match(/`+/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const fence = "`".repeat(Math.max(1, longestRun + (longestRun > 0 ? 1 : 0)));
  const spaceEdges = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const pad = spaceEdges || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

function serializeCellPhrasing(nodes: ReadonlyArray<PhrasingContent>): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        out += node.value.replace(/\r?\n+/g, " ").replaceAll("|", "\\|");
        break;
      case "inlineCode": {
        const value = node.value.replace(/\r?\n+/g, " ");
        if (value.includes("|")) {
          const spans = value.split(/(?<=(?:^|[^\\])(?:\\\\)*\\)\|/);
          out += spans
            .map((span) => (span ? wrapInlineCodeForCell(span.replaceAll("|", "\\|")) : ""))
            .join("\\|");
        } else {
          out += wrapInlineCodeForCell(value);
        }
        break;
      }
      case "strong":
        out += `**${serializeCellPhrasing(node.children)}**`;
        break;
      case "emphasis":
        out += `*${serializeCellPhrasing(node.children)}*`;
        break;
      case "delete":
        out += `~~${serializeCellPhrasing(node.children)}~~`;
        break;
      case "link": {
        const label = serializeCellPhrasing(node.children);
        const href = node.url;
        if (href.startsWith("#") || /^(?:https?:\/\/|mailto:)/i.test(href)) {
          const escapedHref = href.replaceAll("|", "\\|");
          out += label === href ? escapedHref : `[${label}](${escapedHref})`;
        } else {
          out += label;
        }
        break;
      }
      case "linkReference":
        out += serializeCellPhrasing(node.children);
        break;
      case "break":
        out += " ";
        break;
      case "image":
      case "imageReference":
        out += (node.alt ?? "").replaceAll("|", "\\|");
        break;
      default:
        break;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function inlinePlainText(node: MarkdownNode): string {
  if (
    node.type === "definition" ||
    node.type === "image" ||
    node.type === "imageReference" ||
    node.type === "html"
  ) {
    return "";
  }
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if ("children" in node) {
    return node.children.map((child) => inlinePlainText(child as MarkdownNode)).join("");
  }
  return "";
}

/** Collects plain-text chunks mirroring web's `readAssistantText` block separators (`\n`). */
function collectBlockPlainChunks(node: MarkdownNode, out: string[]): void {
  if (
    node.type === "definition" ||
    node.type === "image" ||
    node.type === "imageReference" ||
    node.type === "html" ||
    node.type === "thematicBreak"
  ) {
    return;
  }
  if (node.type === "code") {
    if (node.lang === "mermaid") return;
    if (isDocFenceLanguage(node.lang ?? undefined)) {
      const split = splitDocFenceBody(node.value);
      const body = split.beforeComplete ? split.after : node.value;
      collectBlockPlainChunks(parser.parse(body), out);
      return;
    }
    if (node.value.length > 0) out.push(node.value);
    return;
  }
  if (node.type === "heading" || node.type === "paragraph" || node.type === "tableCell") {
    const text = inlinePlainText(node);
    if (text.length > 0) out.push(text);
    return;
  }
  if ("children" in node) {
    for (const child of node.children) {
      collectBlockPlainChunks(child as MarkdownNode, out);
    }
  }
}

interface PendingHeading {
  readonly kind: "heading";
  readonly id: string;
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly slug: string;
  readonly plainStart: number;
  readonly plainEnd: number;
}

interface PendingTableRow {
  readonly id: string;
  readonly index: number;
  readonly cells: ReadonlyArray<MailCommentTableCell>;
  readonly quote: string;
  readonly plainStart: number;
  readonly plainEnd: number;
}

interface PendingTable {
  readonly kind: "table";
  readonly id: string;
  readonly heading?: string | undefined;
  readonly alignments: ReadonlyArray<MarkdownTableAlignment>;
  readonly headers: ReadonlyArray<MailCommentTableCell>;
  readonly rows: ReadonlyArray<PendingTableRow>;
  readonly tableQuote: string;
  readonly tablePlainStart: number;
  readonly tablePlainEnd: number;
}

interface PendingProse {
  readonly kind: "prose";
  readonly id: string;
  readonly heading?: string | undefined;
  readonly markdown: string;
  readonly plainStart: number;
  readonly plainEnd: number;
}

type PendingBlock = PendingHeading | PendingTable | PendingProse;

function makeTableCell(key: string, cell: TableCell | undefined): MailCommentTableCell {
  if (cell === undefined) return { key, plain: "", markdown: "" };
  return {
    key,
    plain: normalizeSpace(inlinePlainText(cell)),
    markdown: serializeCellPhrasing(cell.children),
  };
}

function makeAnchor(
  fullPlainText: string,
  plainStart: number,
  plainEnd: number,
  heading: string | undefined,
  quoteOverride?: string,
): MailTextAnchor {
  const selector =
    plainEnd > plainStart ? createAssistantTextSelector(fullPlainText, plainStart, plainEnd) : null;
  return {
    ...(heading ? { heading } : {}),
    quote: quoteOverride ?? selector?.text ?? "",
    start: selector?.start ?? 0,
    end: selector?.end ?? 0,
    prefix: selector?.prefix ?? "",
    suffix: selector?.suffix ?? "",
  };
}

export function parseMailCommentDocument(markdown: string): MailCommentDocument {
  const clean = markdownWithHtml(markdown);
  const [, source] = splitLeadingBom(clean);
  const definitions = markdownReferenceDefinitions(clean);
  const root: Root = parser.parse(clean);

  const plainParts: string[] = [];
  let plainLength = 0;
  const appendChunk = (chunk: string): { start: number; end: number } => {
    if (chunk.length === 0) return { start: plainLength, end: plainLength };
    if (plainLength > 0) {
      plainParts.push("\n");
      plainLength += 1;
    }
    const start = plainLength;
    plainParts.push(chunk);
    plainLength += chunk.length;
    return { start, end: plainLength };
  };

  const pending: PendingBlock[] = [];
  let currentHeading: string | undefined;
  let blockIndex = 0;

  let proseNodes: RootContent[] = [];
  let proseHeading: string | undefined;

  const flushProse = () => {
    if (proseNodes.length === 0) return;
    const first = proseNodes[0]!;
    const last = proseNodes.at(-1)!;
    const srcStart = first.position?.start.offset;
    const srcEnd = last.position?.end.offset;
    const rawSlice =
      srcStart !== undefined && srcEnd !== undefined ? source.slice(srcStart, srcEnd).trim() : "";
    const chunks: string[] = [];
    for (const node of proseNodes) collectBlockPlainChunks(node, chunks);
    let plainStart = plainLength;
    let plainEnd = plainLength;
    for (const [index, chunk] of chunks.entries()) {
      const span = appendChunk(chunk);
      if (index === 0) plainStart = span.start;
      plainEnd = span.end;
    }
    if (rawSlice.length > 0) {
      pending.push({
        kind: "prose",
        id: `prose-${blockIndex++}`,
        heading: proseHeading,
        markdown: withReferenceDefinitions(rawSlice, definitions),
        plainStart,
        plainEnd,
      });
    }
    proseNodes = [];
  };

  const appendTable = (table: Table) => {
    const tableId = `table-${blockIndex++}`;
    const [headerAst, ...bodyAst] = table.children;
    if (headerAst === undefined) return;
    const alignments: ReadonlyArray<MarkdownTableAlignment> = (table.align ?? []).map(
      (align) => align ?? null,
    );
    const columnCount = Math.max(
      headerAst.children.length,
      ...bodyAst.map((row) => row.children.length),
    );
    const headers: MailCommentTableCell[] = Array.from({ length: columnCount }, (_, col) =>
      makeTableCell(`${tableId}-h-${col}`, headerAst.children[col]),
    );
    const headerMarkdowns = headers.map((cell) => cell.markdown);

    let tablePlainStart = -1;
    let tablePlainEnd = plainLength;
    for (const header of headers) {
      if (header.plain.length > 0) {
        const span = appendChunk(header.plain);
        if (tablePlainStart === -1) tablePlainStart = span.start;
        tablePlainEnd = span.end;
      }
    }

    const rows: PendingTableRow[] = [];
    const allRowMarkdowns: Array<ReadonlyArray<string>> = [];
    bodyAst.forEach((rowAst, rowIndex) => {
      const cells: MailCommentTableCell[] = Array.from({ length: columnCount }, (_, col) =>
        makeTableCell(`${tableId}-r-${rowIndex}-c-${col}`, rowAst.children[col]),
      );
      const rowMarkdowns = cells.map((cell) => cell.markdown);
      allRowMarkdowns.push(rowMarkdowns);

      let rowStart = -1;
      let rowEnd = plainLength;
      for (const cell of cells) {
        if (cell.plain.length > 0) {
          const span = appendChunk(cell.plain);
          if (rowStart === -1) rowStart = span.start;
          rowEnd = span.end;
          if (tablePlainStart === -1) tablePlainStart = span.start;
          tablePlainEnd = span.end;
        }
      }
      if (rowStart === -1) {
        rowStart = plainLength;
        rowEnd = plainLength;
      }
      rows.push({
        id: `${tableId}-row-${rowIndex}`,
        index: rowIndex,
        cells,
        quote: serializeMarkdownTableRowQuote(headerMarkdowns, rowMarkdowns, alignments),
        plainStart: rowStart,
        plainEnd: rowEnd,
      });
    });

    if (tablePlainStart === -1) {
      tablePlainStart = plainLength;
      tablePlainEnd = plainLength;
    }

    pending.push({
      kind: "table",
      id: tableId,
      heading: currentHeading,
      alignments,
      headers,
      rows,
      tableQuote: serializeMarkdownTableQuote(headerMarkdowns, allRowMarkdowns, alignments),
      tablePlainStart,
      tablePlainEnd,
    });
  };

  for (const child of root.children) {
    if (child.type === "definition") continue;
    if (child.type === "heading") {
      flushProse();
      const text = normalizeSpace(inlinePlainText(child));
      const span = appendChunk(text);
      if (text.length > 0) {
        currentHeading = text;
        pending.push({
          kind: "heading",
          id: `heading-${blockIndex++}`,
          depth: child.depth,
          text,
          slug: headingSlug(text),
          plainStart: span.start,
          plainEnd: span.end,
        });
      }
      continue;
    }
    if (child.type === "table") {
      flushProse();
      appendTable(child);
      continue;
    }
    if (proseNodes.length === 0) proseHeading = currentHeading;
    proseNodes.push(child);
  }
  flushProse();

  const fullPlainText = plainParts.join("");
  const blocks: MailCommentBlock[] = pending.map((block): MailCommentBlock => {
    switch (block.kind) {
      case "heading":
        return {
          ...block,
          heading: block.text,
          anchor: makeAnchor(
            fullPlainText,
            block.plainStart,
            block.plainEnd,
            block.text,
            block.text,
          ),
        };
      case "table":
        return {
          kind: "table",
          id: block.id,
          heading: block.heading,
          alignments: block.alignments,
          headers: block.headers,
          rows: block.rows.map((row) => ({
            ...row,
            anchor: makeAnchor(
              fullPlainText,
              row.plainStart,
              row.plainEnd,
              block.heading,
              row.quote,
            ),
          })),
          tableQuote: block.tableQuote,
          tablePlainStart: block.tablePlainStart,
          tablePlainEnd: block.tablePlainEnd,
          tableAnchor: makeAnchor(
            fullPlainText,
            block.tablePlainStart,
            block.tablePlainEnd,
            block.heading,
            block.tableQuote,
          ),
        };
      case "prose":
        return {
          ...block,
          plainText: fullPlainText.slice(block.plainStart, block.plainEnd),
        };
    }
  });

  return { blocks, fullPlainText };
}

/**
 * Narrow 2-3 column tables stay a table when every column comfortably fits single-line
 * in the available container width; wider tables stack into one card per row.
 */
export function tableFitsAsGrid(table: MailCommentTableBlock, availableWidth: number): boolean {
  const columns = table.headers.length;
  if (columns === 0 || columns > 3 || availableWidth <= 0) return false;
  let estimatedWidth = 2;
  for (let col = 0; col < columns; col += 1) {
    let maxChars = table.headers[col]?.plain.length ?? 0;
    for (const row of table.rows) {
      const len = row.cells[col]?.plain.length ?? 0;
      if (len > maxChars) maxChars = len;
    }
    estimatedWidth += Math.max(52, maxChars * 7.8 + 20);
  }
  return estimatedWidth <= availableWidth;
}

export function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

function disambiguateAnchorCandidates<T extends { readonly anchor: MailTextAnchor }>(
  candidates: ReadonlyArray<T>,
  on: Pick<MailTextComment["on"], "prefix" | "suffix">,
): T | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const wantPrefix = normalizeWhitespace(on.prefix);
  const wantSuffix = normalizeWhitespace(on.suffix);
  const matched = candidates.filter(({ anchor }) => {
    const prefix = normalizeWhitespace(anchor.prefix);
    const suffix = normalizeWhitespace(anchor.suffix);
    const prefixOk =
      wantPrefix.length === 0 || prefix.endsWith(wantPrefix) || wantPrefix.endsWith(prefix);
    const suffixOk =
      wantSuffix.length === 0 || suffix.startsWith(wantSuffix) || wantSuffix.startsWith(suffix);
    return prefixOk && suffixOk;
  });
  return matched.length === 1 ? matched[0]! : null;
}

export function resolveMobileTextComments(
  doc: MailCommentDocument,
  entries: ReadonlyArray<MailCommentEntry>,
): ResolvedMobileComments {
  const headingComments = new Map<string, MailCommentEntry[]>();
  const proseComments = new Map<string, MailCommentEntry[]>();
  const rowComments = new Map<string, MailCommentEntry[]>();
  const tableComments = new Map<string, MailCommentEntry[]>();
  const unresolved: MailCommentEntry[] = [];
  const commentBlockId = new Map<string, string>();

  const pushTo = (map: Map<string, MailCommentEntry[]>, key: string, entry: MailCommentEntry) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [entry]);
    else list.push(entry);
    commentBlockId.set(entry.comment.id, key);
  };

  const tables = doc.blocks.filter(
    (block): block is MailCommentTableBlock => block.kind === "table",
  );
  const allRows = tables.flatMap((table) => table.rows);

  for (const entry of entries) {
    const { on } = entry.comment;
    const tableQuote = parseMarkdownTableQuote(on.quote);
    if (tableQuote !== null) {
      const want = on.quote.trim();
      const wantNormalized = normalizeSpace(want);
      if (!isWholeSingleRowTable(on, tableQuote)) {
        let matches = allRows.filter((row) => row.quote.trim() === want);
        if (matches.length === 0) {
          matches = allRows.filter((row) => normalizeSpace(row.quote) === wantNormalized);
        }
        if (matches.length === 0) {
          matches = allRows.filter((row) => markdownTableQuotesMatch(row.quote, want));
        }
        const matchedRow = disambiguateAnchorCandidates(matches, on);
        if (matchedRow !== null) {
          pushTo(rowComments, matchedRow.id, entry);
          continue;
        }
      } else {
        let matches = tables.filter((table) => table.tableQuote.trim() === want);
        if (matches.length === 0) {
          matches = tables.filter((table) => normalizeSpace(table.tableQuote) === wantNormalized);
        }
        if (matches.length === 0) {
          matches = tables.filter((table) => markdownTableQuotesMatch(table.tableQuote, want));
        }
        const matchedTable = disambiguateAnchorCandidates(
          matches.map((table) => ({ table, anchor: table.tableAnchor })),
          on,
        );
        if (matchedTable !== null) {
          pushTo(tableComments, matchedTable.table.id, entry);
          continue;
        }
      }
    }

    const found = findAssistantCitationText(doc.fullPlainText, {
      text: on.quote,
      start: on.start,
      end: on.end,
      prefix: on.prefix,
      suffix: on.suffix,
    });
    if (found === null) {
      unresolved.push(entry);
      continue;
    }

    const rawStart = rawTextOffset(doc.fullPlainText, found.start);
    const rawEnd = rawTextOffset(doc.fullPlainText, found.end);
    const endProbe = Math.max(rawStart, rawEnd - 1);

    let placed = false;
    for (const block of doc.blocks) {
      if (block.kind === "heading") {
        if (endProbe >= block.plainStart && endProbe < block.plainEnd) {
          pushTo(headingComments, block.id, entry);
          placed = true;
          break;
        }
      } else if (block.kind === "prose") {
        if (endProbe >= block.plainStart && endProbe < block.plainEnd) {
          pushTo(proseComments, block.id, entry);
          placed = true;
          break;
        }
      } else if (endProbe >= block.tablePlainStart && endProbe < block.tablePlainEnd) {
        const row = block.rows.find(
          (each) => endProbe >= each.plainStart && endProbe < each.plainEnd,
        );
        if (row !== undefined) {
          pushTo(rowComments, row.id, entry);
        } else {
          pushTo(tableComments, block.id, entry);
        }
        placed = true;
        break;
      }
    }
    if (!placed) unresolved.push(entry);
  }

  return {
    headingComments,
    proseComments,
    rowComments,
    tableComments,
    unresolved,
    commentBlockId,
  };
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const result: number[] = [];
  if (needle.length === 0) return result;
  for (
    let index = haystack.indexOf(needle);
    index !== -1;
    index = haystack.indexOf(needle, index + 1)
  ) {
    result.push(index);
  }
  return result;
}

export function resolveSelectionInProseBlock(
  doc: MailCommentDocument,
  block: MailCommentProseBlock,
  selection: {
    readonly text: string;
    readonly start: number;
    readonly end: number;
  },
  rendered?: {
    readonly text: string;
    readonly blocks: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  } | null,
): ReadonlyArray<PassageMatchCandidate> {
  const trimmed = selection.text.trim();
  if (trimmed.length === 0) return [];
  const quote = normalizeWhitespace(trimmed);
  const normalizedBlock = normalizeWhitespace(block.plainText);
  const localMatches = findAllOccurrences(normalizedBlock, quote);
  if (localMatches.length === 0 || localMatches.length > 20) return [];

  const normalizedFull = normalizeWhitespace(doc.fullPlainText);
  const allMatches = findAllOccurrences(normalizedFull, quote);

  const candidates: PassageMatchCandidate[] = [];
  for (const localNormStart of localMatches) {
    const rawLocalStart = rawTextOffset(block.plainText, localNormStart);
    const rawLocalEnd = rawTextOffset(block.plainText, localNormStart + quote.length);
    const rawStart = block.plainStart + rawLocalStart;
    const rawEnd = block.plainStart + rawLocalEnd;
    const selector = createAssistantTextSelector(doc.fullPlainText, rawStart, rawEnd);
    if (selector === null) continue;
    const globalIndex = allMatches.indexOf(selector.start);
    candidates.push({
      anchor: {
        ...(block.heading ? { heading: block.heading } : {}),
        quote: selector.text,
        start: selector.start,
        end: selector.end,
        prefix: selector.prefix,
        suffix: selector.suffix,
      },
      index: globalIndex === -1 ? candidates.length : globalIndex,
      count: Math.max(allMatches.length, localMatches.length),
    });
  }

  if (candidates.length <= 1 || !rendered) return candidates;

  // Native selection offsets restart per native block; check each rendered block for an exact hit.
  const nativeHits: Array<{ readonly prefix: string; readonly suffix: string }> = [];
  const blocksToCheck =
    rendered.blocks.length > 0 ? rendered.blocks : [{ start: 0, end: rendered.text.length }];
  for (const renderedBlock of blocksToCheck) {
    const absStart = renderedBlock.start + selection.start;
    const absEnd = renderedBlock.start + selection.end;
    if (absStart < renderedBlock.start || absEnd <= absStart || absEnd > rendered.text.length) {
      continue;
    }
    if (normalizeWhitespace(rendered.text.slice(absStart, absEnd).trim()) === quote) {
      nativeHits.push({
        prefix: normalizeWhitespace(rendered.text.slice(Math.max(0, absStart - 32), absStart)),
        suffix: normalizeWhitespace(rendered.text.slice(absEnd, absEnd + 32)),
      });
    }
  }

  if (nativeHits.length === 1) {
    const hit = nativeHits[0]!;
    const narrowed = candidates.filter(({ anchor }) => {
      const prefix = normalizeWhitespace(anchor.prefix);
      const suffix = normalizeWhitespace(anchor.suffix);
      const prefixOk =
        hit.prefix.length === 0 || prefix.endsWith(hit.prefix) || hit.prefix.endsWith(prefix);
      const suffixOk =
        hit.suffix.length === 0 || suffix.startsWith(hit.suffix) || hit.suffix.startsWith(suffix);
      return prefixOk && suffixOk;
    });
    if (narrowed.length === 1) return narrowed;
  }

  return candidates;
}

function findHighlightInBlockText(
  renderedText: string,
  on: MailTextComment["on"],
): { readonly start: number; readonly end: number } | null {
  const exact = findAssistantCitationText(renderedText, {
    text: on.quote,
    start: on.start,
    end: on.end,
    prefix: on.prefix,
    suffix: on.suffix,
  });
  if (exact !== null) return exact;

  const normalized = normalizeWhitespace(renderedText);
  const quote = normalizeWhitespace(on.quote);
  if (quote.trim().length === 0) return null;
  const occurrences = findAllOccurrences(normalized, quote);
  if (occurrences.length === 0) return null;
  if (occurrences.length === 1) {
    const start = occurrences[0]!;
    return { start, end: start + quote.length };
  }

  const prefix = normalizeWhitespace(on.prefix);
  const suffix = normalizeWhitespace(on.suffix);
  const matched = occurrences.filter((start) => {
    const end = start + quote.length;
    const before = normalized.slice(0, start);
    const after = normalized.slice(end);
    const prefixOk =
      prefix.length === 0 ||
      (before.length >= prefix.length ? before.endsWith(prefix) : prefix.endsWith(before));
    const suffixOk =
      suffix.length === 0 ||
      (after.length >= suffix.length ? after.startsWith(suffix) : suffix.startsWith(after));
    return prefixOk && suffixOk;
  });
  if (matched.length !== 1) return null;
  const start = matched[0]!;
  return { start, end: start + quote.length };
}

export function highlightsForRenderedText(
  renderedText: string,
  entries: ReadonlyArray<MailCommentEntry>,
  activeCommentId: string | null,
  colors: { readonly passive: string; readonly active: string; readonly sent: string },
): ReadonlyArray<{
  readonly start: number;
  readonly end: number;
  readonly color: string;
  readonly borderRadius: number;
}> {
  if (renderedText.length === 0 || entries.length === 0) return [];
  const highlights: Array<{
    readonly start: number;
    readonly end: number;
    readonly color: string;
    readonly borderRadius: number;
  }> = [];
  for (const { comment, sent } of entries) {
    const found = findHighlightInBlockText(renderedText, comment.on);
    if (found === null) continue;
    const start = rawTextOffset(renderedText, found.start);
    const end = rawTextOffset(renderedText, found.end);
    if (end <= start) continue;
    highlights.push({
      start,
      end,
      color: activeCommentId === comment.id ? colors.active : sent ? colors.sent : colors.passive,
      borderRadius: 4,
    });
  }
  return highlights;
}

export function findMobileHeadingByHash(
  blocks: ReadonlyArray<MailCommentBlock>,
  hash: string,
): MailCommentHeadingBlock | null {
  const target = headingSlug(hash);
  if (!target) return null;
  const compactTarget = target.replace(/-+/g, "-");
  let compactMatch: MailCommentHeadingBlock | null = null;
  for (const block of blocks) {
    if (block.kind !== "heading") continue;
    if (block.slug === target) return block;
    if (compactMatch === null && block.slug.replace(/-+/g, "-") === compactTarget) {
      compactMatch = block;
    }
  }
  return compactMatch;
}
