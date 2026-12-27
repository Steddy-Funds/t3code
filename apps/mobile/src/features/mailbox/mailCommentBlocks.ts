import { headingSlug, mailDocumentsOf } from "@t3tools/client-runtime/state/mailDocuments";
import { linkedMailFile, mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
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

export interface ParseMailCommentOptions {
  /** Links whose labels web draws as `<button>` and omits from plain text and row quotes. */
  readonly omitLinkLabel?: ((href: string) => boolean) | undefined;
  /**
   * Text that web serializes for a Markdown image (`![alt](href)`).
   * Returns `""` for uncaptioned mail pictures, `file.caption` when captioned, or `undefined` to keep alt text.
   */
  readonly imageQuoteText?: ((href: string) => string | undefined) | undefined;
  /** Fallback label for an image with empty alt text (e.g. `file.caption ?? file.name`). */
  readonly imageDisplayText?: ((href: string) => string | undefined) | undefined;
}

export interface MailCommentInlineLink {
  readonly label: string;
  readonly href: string;
}

export type MailCommentInlineRun =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly bold?: boolean;
      readonly italic?: boolean;
      readonly strike?: boolean;
      readonly code?: boolean;
    }
  | {
      readonly kind: "link";
      readonly href: string;
      readonly runs: ReadonlyArray<MailCommentInlineRun>;
    };

export interface MailCommentProseSegment {
  readonly text: string;
  readonly omitted: boolean;
}

export interface MailCommentHeadingBlock {
  readonly kind: "heading";
  readonly id: string;
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly displayText: string;
  readonly markdown: string;
  readonly hasRichContent: boolean;
  readonly hasImage: boolean;
  readonly links: ReadonlyArray<MailCommentInlineLink>;
  readonly runs: ReadonlyArray<MailCommentInlineRun>;
  readonly slug: string;
  readonly heading: string;
  readonly plainStart: number;
  readonly plainEnd: number;
  readonly anchor: MailTextAnchor;
}

export interface MailCommentTableCell {
  readonly key: string;
  readonly plain: string;
  readonly displayPlain: string;
  readonly markdown: string;
  readonly sourceMarkdown: string;
  readonly hasRichContent: boolean;
  readonly hasImage: boolean;
  readonly links: ReadonlyArray<MailCommentInlineLink>;
  readonly runs: ReadonlyArray<MailCommentInlineRun>;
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
  readonly displayPlainText: string;
  readonly segments: ReadonlyArray<MailCommentProseSegment>;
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

/** Matches the `mail-file` links that web draws as `<button>` rather than `<a>` or text. */
export function isWebButtonMailFileHref(
  message: AgentMailMessage,
  href: string,
  hasDocumentOpener = true,
): boolean {
  const parsed = parseComposerContextHref(href);
  if (parsed === null) return false;
  const file = linkedMailFile(message.files, parsed);
  if (file === undefined) return false;
  if (mailDocumentsOf(message).some((entry) => entry.file === file.name)) {
    return hasDocumentOpener;
  }
  return mailFileShows(file) !== "download";
}

/** Text that web serializes for a Markdown image (`![alt](href)`), or `undefined` to keep alt text. */
export function mailImageQuoteText(
  message: AgentMailMessage,
  href: string,
  hasDocumentOpener = true,
): string | undefined {
  const parsed = parseComposerContextHref(href);
  if (parsed === null) return undefined;
  const file = linkedMailFile(message.files, parsed);
  if (file === undefined) return undefined;
  if (mailDocumentsOf(message).some((entry) => entry.file === file.name)) {
    return hasDocumentOpener ? "" : undefined;
  }
  if (mailFileShows(file) !== "download") {
    return file.caption?.trim() ?? "";
  }
  return undefined;
}

/** Human-readable fallback label for a mail-file image whose alt text is empty. */
export function mailImageDisplayText(message: AgentMailMessage, href: string): string | undefined {
  const parsed = parseComposerContextHref(href);
  if (parsed === null) return undefined;
  const file = linkedMailFile(message.files, parsed);
  if (file === undefined) return undefined;
  return file.caption?.trim() || file.name;
}

function collectDefinitionUrls(node: MarkdownNode, out: Map<string, string>): void {
  if (node.type === "definition") {
    const key = node.identifier.toUpperCase();
    if (!out.has(key)) out.set(key, node.url);
    return;
  }
  if ("children" in node) {
    for (const child of node.children) collectDefinitionUrls(child as MarkdownNode, out);
  }
}

function isOmittedLinkNode(
  node: MarkdownNode,
  omitLinkLabel: ((href: string) => boolean) | undefined,
  definitionUrls: ReadonlyMap<string, string>,
): boolean {
  if (omitLinkLabel === undefined) return false;
  if (node.type === "link") return omitLinkLabel(node.url);
  if (node.type === "linkReference") {
    const url = definitionUrls.get(node.identifier.toUpperCase());
    return url !== undefined && omitLinkLabel(url);
  }
  return false;
}

function hasLinkOrImage(node: MarkdownNode): boolean {
  if (
    node.type === "link" ||
    node.type === "linkReference" ||
    node.type === "image" ||
    node.type === "imageReference"
  ) {
    return true;
  }
  if ("children" in node) {
    return node.children.some((child) => hasLinkOrImage(child as MarkdownNode));
  }
  return false;
}

function hasImageNode(node: MarkdownNode): boolean {
  if (node.type === "image" || node.type === "imageReference") return true;
  if ("children" in node) {
    return node.children.some((child) => hasImageNode(child as MarkdownNode));
  }
  return false;
}

function escapeLeadingBlockSyntax(slice: string): string {
  return slice.replace(/^(\d{1,9})([.)])(?=\s|$)/, "$1\\$2").replace(/^([-+*>#])(?=\s|$)/, "\\$1");
}

function innerSourceSlice(
  children: ReadonlyArray<MarkdownNode>,
  source: string,
  definitions: ReadonlyArray<string>,
): string {
  const start = children[0]?.position?.start.offset;
  const end = children.at(-1)?.position?.end.offset;
  if (start === undefined || end === undefined || end <= start) return "";
  const slice = escapeLeadingBlockSyntax(source.slice(start, end).trim());
  return slice.length > 0 ? withReferenceDefinitions(slice, definitions) : "";
}

function stripBlankEdgeLines(raw: string): string {
  return raw.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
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

function serializeCellPhrasing(
  nodes: ReadonlyArray<PhrasingContent>,
  omitLinkLabel: ((href: string) => boolean) | undefined,
  imageQuoteText: ((href: string) => string | undefined) | undefined,
  definitionUrls: ReadonlyMap<string, string>,
): string {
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
        out += `**${serializeCellPhrasing(node.children, omitLinkLabel, imageQuoteText, definitionUrls)}**`;
        break;
      case "emphasis":
        out += `*${serializeCellPhrasing(node.children, omitLinkLabel, imageQuoteText, definitionUrls)}*`;
        break;
      case "delete":
        out += `~~${serializeCellPhrasing(node.children, omitLinkLabel, imageQuoteText, definitionUrls)}~~`;
        break;
      case "link": {
        if (isOmittedLinkNode(node, omitLinkLabel, definitionUrls)) break;
        const label = serializeCellPhrasing(
          node.children,
          omitLinkLabel,
          imageQuoteText,
          definitionUrls,
        );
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
        if (isOmittedLinkNode(node, omitLinkLabel, definitionUrls)) break;
        out += serializeCellPhrasing(node.children, omitLinkLabel, imageQuoteText, definitionUrls);
        break;
      case "break":
        out += " ";
        break;
      case "image":
      case "imageReference": {
        const url =
          node.type === "image" ? node.url : definitionUrls.get(node.identifier.toUpperCase());
        const override =
          url !== undefined
            ? imageQuoteText !== undefined
              ? imageQuoteText(url)
              : omitLinkLabel?.(url)
                ? ""
                : undefined
            : undefined;
        out += (override ?? node.alt ?? "").replaceAll("|", "\\|");
        break;
      }
      default:
        break;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function inlinePlainText(
  node: MarkdownNode,
  omitLinkLabel?: (href: string) => boolean,
  imageQuoteText?: (href: string) => string | undefined,
  definitionUrls?: ReadonlyMap<string, string>,
): string {
  if (node.type === "definition" || node.type === "html") {
    return "";
  }
  if (node.type === "image" || node.type === "imageReference") {
    if (!definitionUrls || !imageQuoteText) return "";
    const url =
      node.type === "image" ? node.url : definitionUrls.get(node.identifier.toUpperCase());
    return url !== undefined ? (imageQuoteText(url) ?? "") : "";
  }
  if (definitionUrls && isOmittedLinkNode(node, omitLinkLabel, definitionUrls)) {
    return "";
  }
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if ("children" in node) {
    return node.children
      .map((child) =>
        inlinePlainText(child as MarkdownNode, omitLinkLabel, imageQuoteText, definitionUrls),
      )
      .join("");
  }
  return "";
}

function inlineDisplayText(
  node: MarkdownNode,
  imageDisplayText?: (href: string) => string | undefined,
  definitionUrls?: ReadonlyMap<string, string>,
): string {
  if (node.type === "definition" || node.type === "html") return "";
  if (node.type === "image" || node.type === "imageReference") {
    const alt = (node.alt ?? "").trim();
    if (alt.length > 0) return alt;
    const url =
      node.type === "image" ? node.url : definitionUrls?.get(node.identifier.toUpperCase());
    return (url !== undefined ? imageDisplayText?.(url) : undefined) ?? "";
  }
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if ("children" in node) {
    return node.children
      .map((child) => inlineDisplayText(child as MarkdownNode, imageDisplayText, definitionUrls))
      .join("");
  }
  return "";
}

function collectInlineLinks(
  node: MarkdownNode,
  out: MailCommentInlineLink[],
  seenHrefs: Set<string>,
  definitionUrls: ReadonlyMap<string, string>,
  imageDisplayText: ((href: string) => string | undefined) | undefined,
): void {
  if (node.type === "link" || node.type === "linkReference") {
    const href =
      node.type === "link" ? node.url : definitionUrls.get(node.identifier.toUpperCase());
    if (href && !seenHrefs.has(href)) {
      seenHrefs.add(href);
      const label =
        normalizeSpace(inlineDisplayText(node, imageDisplayText, definitionUrls)) || href;
      out.push({ label, href });
    }
    return;
  }
  if (node.type === "image" || node.type === "imageReference") {
    const href =
      node.type === "image" ? node.url : definitionUrls.get(node.identifier.toUpperCase());
    if (href && parseComposerContextHref(href) !== null && !seenHrefs.has(href)) {
      seenHrefs.add(href);
      const label = normalizeSpace(node.alt ?? "") || imageDisplayText?.(href) || href;
      out.push({ label, href });
    }
    return;
  }
  if ("children" in node) {
    for (const child of node.children) {
      collectInlineLinks(child as MarkdownNode, out, seenHrefs, definitionUrls, imageDisplayText);
    }
  }
}

function extractInlineLinks(
  node: MarkdownNode,
  definitionUrls: ReadonlyMap<string, string>,
  imageDisplayText: ((href: string) => string | undefined) | undefined,
): ReadonlyArray<MailCommentInlineLink> {
  const out: MailCommentInlineLink[] = [];
  collectInlineLinks(node, out, new Set(), definitionUrls, imageDisplayText);
  return out;
}

function pushSegment(out: MailCommentProseSegment[], text: string, omitted: boolean): void {
  if (text.length === 0) return;
  const previous = out.at(-1);
  if (previous !== undefined && previous.omitted === omitted) {
    out[out.length - 1] = { text: previous.text + text, omitted };
  } else {
    out.push({ text, omitted });
  }
}

function collectInlineSegments(
  node: MarkdownNode,
  out: MailCommentProseSegment[],
  omitLinkLabel: ((href: string) => boolean) | undefined,
  imageQuoteText: ((href: string) => string | undefined) | undefined,
  definitionUrls: ReadonlyMap<string, string>,
): void {
  if (node.type === "definition" || node.type === "html") {
    return;
  }
  if (node.type === "image" || node.type === "imageReference") {
    if (imageQuoteText) {
      const url =
        node.type === "image" ? node.url : definitionUrls.get(node.identifier.toUpperCase());
      const caption = url !== undefined ? imageQuoteText(url) : undefined;
      if (caption) pushSegment(out, caption, false);
    }
    return;
  }
  if (isOmittedLinkNode(node, omitLinkLabel, definitionUrls)) {
    pushSegment(out, inlinePlainText(node), true);
    return;
  }
  if (node.type === "break") {
    pushSegment(out, "\n", false);
    return;
  }
  if ("value" in node) {
    pushSegment(out, node.value, false);
    return;
  }
  if ("children" in node) {
    for (const child of node.children) {
      collectInlineSegments(
        child as MarkdownNode,
        out,
        omitLinkLabel,
        imageQuoteText,
        definitionUrls,
      );
    }
  }
}

/** Collects plain-text chunks with omitted button-link spans mirroring web's `readAssistantText`. */
function collectBlockPlainChunkSegments(
  node: MarkdownNode,
  out: Array<Array<MailCommentProseSegment>>,
  omitLinkLabel: ((href: string) => boolean) | undefined,
  imageQuoteText: ((href: string) => string | undefined) | undefined,
  definitionUrls: ReadonlyMap<string, string>,
): void {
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
      collectBlockPlainChunkSegments(
        parser.parse(body),
        out,
        omitLinkLabel,
        imageQuoteText,
        definitionUrls,
      );
      return;
    }
    if (node.value.length > 0) out.push([{ text: node.value, omitted: false }]);
    return;
  }
  if (node.type === "heading" || node.type === "paragraph" || node.type === "tableCell") {
    const segments: MailCommentProseSegment[] = [];
    collectInlineSegments(node, segments, omitLinkLabel, imageQuoteText, definitionUrls);
    if (segments.length > 0) out.push(segments);
    return;
  }
  if ("children" in node) {
    for (const child of node.children) {
      collectBlockPlainChunkSegments(
        child as MarkdownNode,
        out,
        omitLinkLabel,
        imageQuoteText,
        definitionUrls,
      );
    }
  }
}

interface InlineRunMarks {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
}

function collectInlineRuns(
  children: ReadonlyArray<MarkdownNode>,
  definitionUrls: ReadonlyMap<string, string>,
  marks: InlineRunMarks = {},
): Array<MailCommentInlineRun> {
  const out: Array<MailCommentInlineRun> = [];
  for (const node of children) {
    switch (node.type) {
      case "text":
        if (node.value.length > 0) out.push({ kind: "text", text: node.value, ...marks });
        break;
      case "break":
        out.push({ kind: "text", text: "\n", ...marks });
        break;
      case "inlineCode":
        if (node.value.length > 0) {
          out.push({ kind: "text", text: node.value, ...marks, code: true });
        }
        break;
      case "strong":
        out.push(
          ...collectInlineRuns(node.children as ReadonlyArray<MarkdownNode>, definitionUrls, {
            ...marks,
            bold: true,
          }),
        );
        break;
      case "emphasis":
        out.push(
          ...collectInlineRuns(node.children as ReadonlyArray<MarkdownNode>, definitionUrls, {
            ...marks,
            italic: true,
          }),
        );
        break;
      case "delete":
        out.push(
          ...collectInlineRuns(node.children as ReadonlyArray<MarkdownNode>, definitionUrls, {
            ...marks,
            strike: true,
          }),
        );
        break;
      case "link":
      case "linkReference": {
        const href =
          node.type === "link" ? node.url : definitionUrls.get(node.identifier.toUpperCase());
        const runs = collectInlineRuns(
          node.children as ReadonlyArray<MarkdownNode>,
          definitionUrls,
          marks,
        );
        if (href !== undefined && runs.length > 0) out.push({ kind: "link", href, runs });
        else out.push(...runs);
        break;
      }
      default:
        if ("children" in node) {
          out.push(
            ...collectInlineRuns(
              node.children as ReadonlyArray<MarkdownNode>,
              definitionUrls,
              marks,
            ),
          );
        }
        break;
    }
  }
  return out;
}

interface PendingHeading {
  readonly kind: "heading";
  readonly id: string;
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly displayText: string;
  readonly markdown: string;
  readonly hasRichContent: boolean;
  readonly hasImage: boolean;
  readonly links: ReadonlyArray<MailCommentInlineLink>;
  readonly runs: ReadonlyArray<MailCommentInlineRun>;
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
  readonly segments: ReadonlyArray<MailCommentProseSegment>;
  readonly plainStart: number;
  readonly plainEnd: number;
}

type PendingBlock = PendingHeading | PendingTable | PendingProse;

function makeTableCell(
  key: string,
  cell: TableCell | undefined,
  source: string,
  definitions: ReadonlyArray<string>,
  omitLinkLabel: ((href: string) => boolean) | undefined,
  imageQuoteText: ((href: string) => string | undefined) | undefined,
  imageDisplayText: ((href: string) => string | undefined) | undefined,
  definitionUrls: ReadonlyMap<string, string>,
): MailCommentTableCell {
  if (cell === undefined) {
    return {
      key,
      plain: "",
      displayPlain: "",
      markdown: "",
      sourceMarkdown: "",
      hasRichContent: false,
      hasImage: false,
      links: [],
      runs: [],
    };
  }
  const rich = hasLinkOrImage(cell);
  const image = hasImageNode(cell);
  return {
    key,
    plain: normalizeSpace(inlinePlainText(cell, omitLinkLabel, imageQuoteText, definitionUrls)),
    displayPlain: normalizeSpace(inlineDisplayText(cell, imageDisplayText, definitionUrls)),
    markdown: serializeCellPhrasing(cell.children, omitLinkLabel, imageQuoteText, definitionUrls),
    sourceMarkdown: rich ? innerSourceSlice(cell.children, source, definitions) : "",
    hasRichContent: rich,
    hasImage: image,
    links: rich ? extractInlineLinks(cell, definitionUrls, imageDisplayText) : [],
    runs:
      rich && !image
        ? collectInlineRuns(cell.children as ReadonlyArray<MarkdownNode>, definitionUrls)
        : [],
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
  const fallbackStart = Math.max(0, Math.min(plainStart, fullPlainText.length));
  return {
    ...(heading ? { heading } : {}),
    quote: quoteOverride ?? selector?.text ?? "",
    start: selector?.start ?? fallbackStart,
    end: selector?.end ?? fallbackStart,
    prefix: selector?.prefix ?? fullPlainText.slice(Math.max(0, fallbackStart - 32), fallbackStart),
    suffix: selector?.suffix ?? fullPlainText.slice(fallbackStart, fallbackStart + 32),
  };
}

export function parseMailCommentDocument(
  markdown: string,
  options?: ParseMailCommentOptions,
): MailCommentDocument {
  const omitLinkLabel = options?.omitLinkLabel;
  const imageQuoteText = options?.imageQuoteText;
  const imageDisplayText = options?.imageDisplayText;
  const clean = markdownWithHtml(markdown);
  const [, source] = splitLeadingBom(clean);
  const definitions = markdownReferenceDefinitions(clean);
  const root: Root = parser.parse(clean);
  const definitionUrls = new Map<string, string>();
  collectDefinitionUrls(root, definitionUrls);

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
      srcStart !== undefined && srcEnd !== undefined
        ? stripBlankEdgeLines(source.slice(srcStart, srcEnd))
        : "";
    const chunkSegments: Array<Array<MailCommentProseSegment>> = [];
    for (const node of proseNodes) {
      collectBlockPlainChunkSegments(
        node,
        chunkSegments,
        omitLinkLabel,
        imageQuoteText,
        definitionUrls,
      );
    }
    const mergedSegments: MailCommentProseSegment[] = [];
    let plainStart = plainLength;
    let plainEnd = plainLength;
    let hasPlainYet = false;
    for (const [index, segs] of chunkSegments.entries()) {
      const chunkPlain = segs
        .filter((seg) => !seg.omitted)
        .map((seg) => seg.text)
        .join("");
      const chunkHasPlain = chunkPlain.length > 0;
      if (index > 0) {
        pushSegment(mergedSegments, "\n", !hasPlainYet || !chunkHasPlain);
      }
      for (const seg of segs) pushSegment(mergedSegments, seg.text, seg.omitted);
      if (chunkHasPlain) {
        const span = appendChunk(chunkPlain);
        if (!hasPlainYet) {
          plainStart = span.start;
          hasPlainYet = true;
        }
        plainEnd = span.end;
      }
    }
    if (rawSlice.trim().length > 0) {
      pending.push({
        kind: "prose",
        id: `prose-${blockIndex++}`,
        heading: proseHeading,
        markdown: withReferenceDefinitions(rawSlice, definitions),
        segments: mergedSegments,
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
      makeTableCell(
        `${tableId}-h-${col}`,
        headerAst.children[col],
        source,
        definitions,
        omitLinkLabel,
        imageQuoteText,
        imageDisplayText,
        definitionUrls,
      ),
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
        makeTableCell(
          `${tableId}-r-${rowIndex}-c-${col}`,
          rowAst.children[col],
          source,
          definitions,
          omitLinkLabel,
          imageQuoteText,
          imageDisplayText,
          definitionUrls,
        ),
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
      const text = normalizeSpace(
        inlinePlainText(child, omitLinkLabel, imageQuoteText, definitionUrls),
      );
      const displayText = normalizeSpace(
        inlineDisplayText(child, imageDisplayText, definitionUrls),
      );
      const rich = hasLinkOrImage(child);
      const image = hasImageNode(child);
      if (text.length > 0 || rich) {
        const span = text.length > 0 ? appendChunk(text) : { start: plainLength, end: plainLength };
        if (text.length > 0) currentHeading = text;
        pending.push({
          kind: "heading",
          id: `heading-${blockIndex++}`,
          depth: child.depth,
          text,
          displayText,
          markdown: rich ? innerSourceSlice(child.children, source, definitions) : "",
          hasRichContent: rich,
          hasImage: image,
          links: rich ? extractInlineLinks(child, definitionUrls, imageDisplayText) : [],
          runs:
            rich && !image
              ? collectInlineRuns(child.children as ReadonlyArray<MarkdownNode>, definitionUrls)
              : [],
          slug: headingSlug(text || displayText),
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
      case "heading": {
        const fallbackLabel = block.text || block.displayText || block.markdown;
        return {
          ...block,
          heading: fallbackLabel,
          anchor: makeAnchor(
            fullPlainText,
            block.plainStart,
            block.plainEnd,
            fallbackLabel || undefined,
            block.text || fallbackLabel,
          ),
        };
      }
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
          displayPlainText: block.segments.map((seg) => seg.text).join(""),
        };
    }
  });

  return { blocks, fullPlainText };
}

/**
 * Narrow 2-3 column tables stay a table when every column comfortably fits single-line
 * in the available container width; wider tables or tables with images stack into row cards.
 */
export function tableFitsAsGrid(table: MailCommentTableBlock, availableWidth: number): boolean {
  const columns = table.headers.length;
  if (columns === 0 || columns > 3 || availableWidth <= 0) return false;
  if (
    table.headers.some((cell) => cell.hasImage) ||
    table.rows.some((row) => row.cells.some((cell) => cell.hasImage))
  ) {
    return false;
  }
  let estimatedWidth = 2;
  for (let col = 0; col < columns; col += 1) {
    const header = table.headers[col];
    let maxChars = Math.max(header?.plain.length ?? 0, header?.displayPlain.length ?? 0);
    for (const row of table.rows) {
      const cell = row.cells[col];
      const len = Math.max(cell?.plain.length ?? 0, cell?.displayPlain.length ?? 0);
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
  const emptyHeadings = doc.blocks.filter(
    (block): block is MailCommentHeadingBlock =>
      block.kind === "heading" && block.plainEnd === block.plainStart,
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

    const matchEmptyHeading = (requireZeroLength: boolean): MailCommentHeadingBlock | null => {
      if (emptyHeadings.length === 0) return null;
      if (requireZeroLength && on.start !== on.end) return null;
      const wantQuote = normalizeSpace(on.quote);
      const wantHeading = normalizeSpace(on.heading ?? "");
      const emptyHeadingMatches = emptyHeadings.filter((block) => {
        const candidates = [block.anchor.quote, block.displayText, block.markdown]
          .map(normalizeSpace)
          .filter((value) => value.length > 0);
        if (requireZeroLength && wantHeading.length > 0 && !candidates.includes(wantHeading)) {
          return false;
        }
        return (
          (wantQuote.length > 0 && candidates.includes(wantQuote)) ||
          (wantHeading.length > 0 && candidates.includes(wantHeading))
        );
      });
      return disambiguateAnchorCandidates(emptyHeadingMatches, on);
    };

    const matchedEmptyHeading = matchEmptyHeading(true);
    if (matchedEmptyHeading !== null) {
      pushTo(headingComments, matchedEmptyHeading.id, entry);
      continue;
    }

    const found = findAssistantCitationText(doc.fullPlainText, {
      text: on.quote,
      start: on.start,
      end: on.end,
      prefix: on.prefix,
      suffix: on.suffix,
    });
    if (found === null) {
      const fallbackHeading = matchEmptyHeading(false);
      if (fallbackHeading !== null) {
        pushTo(headingComments, fallbackHeading.id, entry);
      } else {
        unresolved.push(entry);
      }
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

function mapDisplayOffsetToPlain(
  segments: ReadonlyArray<MailCommentProseSegment>,
  displayOffset: number,
): number {
  let displayCursor = 0;
  let plainCursor = 0;
  for (const segment of segments) {
    const length = segment.text.length;
    if (displayOffset <= displayCursor + length) {
      return segment.omitted
        ? plainCursor
        : plainCursor + Math.max(0, displayOffset - displayCursor);
    }
    displayCursor += length;
    if (!segment.omitted) plainCursor += length;
  }
  return plainCursor;
}

function mapPlainRangeToDisplay(
  segments: ReadonlyArray<MailCommentProseSegment>,
  plainStart: number,
  plainEnd: number,
): { readonly start: number; readonly end: number } {
  let displayCursor = 0;
  let plainCursor = 0;
  let dispStart = -1;
  let dispEnd = -1;
  for (const segment of segments) {
    const length = segment.text.length;
    if (!segment.omitted) {
      if (dispStart === -1 && plainStart < plainCursor + length) {
        dispStart = displayCursor + Math.max(0, plainStart - plainCursor);
      }
      if (plainEnd <= plainCursor + length) {
        dispEnd = displayCursor + Math.max(0, plainEnd - plainCursor);
        break;
      }
      plainCursor += length;
    }
    displayCursor += length;
  }
  return {
    start: dispStart === -1 ? displayCursor : dispStart,
    end: dispEnd === -1 ? displayCursor : dispEnd,
  };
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
  const hasOmitted = block.segments.some((segment) => segment.omitted);
  const searchSource = hasOmitted ? block.displayPlainText : block.plainText;
  let searchInDisplay = hasOmitted;
  let localMatches = findAllOccurrences(normalizeWhitespace(searchSource), quote);
  if (localMatches.length === 0 && hasOmitted) {
    searchInDisplay = false;
    localMatches = findAllOccurrences(normalizeWhitespace(block.plainText), quote);
  }
  if (localMatches.length === 0 || localMatches.length > 20) return [];

  const normalizedFull = normalizeWhitespace(doc.fullPlainText);
  const candidates: Array<{
    readonly candidate: PassageMatchCandidate;
    readonly displayPrefix: string;
    readonly displaySuffix: string;
  }> = [];
  const seenSpans = new Set<string>();

  for (const localNormStart of localMatches) {
    let rawLocalPlainStart: number;
    let rawLocalPlainEnd: number;
    let displayPrefix = "";
    let displaySuffix = "";

    if (searchInDisplay) {
      const rawDispStart = rawTextOffset(block.displayPlainText, localNormStart);
      const rawDispEnd = rawTextOffset(block.displayPlainText, localNormStart + quote.length);
      displayPrefix = normalizeWhitespace(
        block.displayPlainText.slice(Math.max(0, rawDispStart - 32), rawDispStart),
      );
      displaySuffix = normalizeWhitespace(
        block.displayPlainText.slice(rawDispEnd, rawDispEnd + 32),
      );
      rawLocalPlainStart = mapDisplayOffsetToPlain(block.segments, rawDispStart);
      rawLocalPlainEnd = mapDisplayOffsetToPlain(block.segments, rawDispEnd);
      while (
        rawLocalPlainStart < rawLocalPlainEnd &&
        /\s/.test(block.plainText[rawLocalPlainStart] ?? "")
      ) {
        rawLocalPlainStart += 1;
      }
      while (
        rawLocalPlainEnd > rawLocalPlainStart &&
        /\s/.test(block.plainText[rawLocalPlainEnd - 1] ?? "")
      ) {
        rawLocalPlainEnd -= 1;
      }
      if (rawLocalPlainEnd <= rawLocalPlainStart) continue;
    } else {
      rawLocalPlainStart = rawTextOffset(block.plainText, localNormStart);
      rawLocalPlainEnd = rawTextOffset(block.plainText, localNormStart + quote.length);
    }

    const rawStart = block.plainStart + rawLocalPlainStart;
    const rawEnd = block.plainStart + rawLocalPlainEnd;
    const spanKey = `${rawStart}:${rawEnd}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);

    const selector = createAssistantTextSelector(doc.fullPlainText, rawStart, rawEnd);
    if (selector === null) continue;
    const plainQuote = normalizeWhitespace(selector.text);
    const allMatches = findAllOccurrences(normalizedFull, plainQuote);
    const globalIndex = allMatches.indexOf(selector.start);
    candidates.push({
      candidate: {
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
      },
      displayPrefix: searchInDisplay ? displayPrefix : normalizeWhitespace(selector.prefix),
      displaySuffix: searchInDisplay ? displaySuffix : normalizeWhitespace(selector.suffix),
    });
  }

  if (candidates.length <= 1 || !rendered) {
    return candidates.map(({ candidate }) => candidate);
  }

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
    const narrowed = candidates.filter(({ displayPrefix, displaySuffix }) => {
      const prefixOk =
        hit.prefix.length === 0 ||
        displayPrefix.endsWith(hit.prefix) ||
        hit.prefix.endsWith(displayPrefix);
      const suffixOk =
        hit.suffix.length === 0 ||
        displaySuffix.startsWith(hit.suffix) ||
        hit.suffix.startsWith(displaySuffix);
      return prefixOk && suffixOk;
    });
    if (narrowed.length === 1) return [narrowed[0]!.candidate];
  }

  return candidates.map(({ candidate }) => candidate);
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
  block?: MailCommentProseBlock,
): ReadonlyArray<{
  readonly start: number;
  readonly end: number;
  readonly color: string;
  readonly borderRadius: number;
}> {
  if (renderedText.length === 0 || entries.length === 0) return [];
  const hasOmitted = block?.segments.some((segment) => segment.omitted) ?? false;
  const highlights: Array<{
    readonly start: number;
    readonly end: number;
    readonly color: string;
    readonly borderRadius: number;
  }> = [];
  for (const { comment, sent } of entries) {
    let found = findHighlightInBlockText(renderedText, comment.on);
    if (found === null && hasOmitted && block !== undefined) {
      const inPlain = findHighlightInBlockText(block.plainText, comment.on);
      if (inPlain !== null) {
        const rawPlainStart = rawTextOffset(block.plainText, inPlain.start);
        const rawPlainEnd = rawTextOffset(block.plainText, inPlain.end);
        const disp = mapPlainRangeToDisplay(block.segments, rawPlainStart, rawPlainEnd);
        const displayQuote = block.displayPlainText.slice(disp.start, disp.end);
        if (displayQuote.trim().length > 0) {
          found = findHighlightInBlockText(renderedText, {
            ...comment.on,
            quote: displayQuote,
            start: disp.start,
            end: disp.end,
            prefix: block.displayPlainText.slice(Math.max(0, disp.start - 32), disp.start),
            suffix: block.displayPlainText.slice(disp.end, disp.end + 32),
          });
        }
      }
    }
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
