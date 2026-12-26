import {
  isWholeSingleRowTable,
  type MailTextAnchor,
  type MailTextComment,
  type MailTextTarget,
  markdownTableQuotesMatch,
  parseMailTextSourceKey,
  parseMarkdownTableQuote,
} from "@t3tools/client-runtime/state/mailTextComments";
import { serializeRenderedMarkdownBlock } from "@t3tools/shared/markdownClipboard";

import {
  captureAssistantMessageSelector,
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "~/lib/assistantTextSelection";

import { tableDataRows } from "../chat/MessageSwipeReply";

export interface ResolvedMailTextComment {
  readonly kind: "range" | "row" | "table";
  readonly range: Range;
  readonly anchorBlock: HTMLElement;
  readonly row: HTMLElement | null;
}

const HEADING_SKIPPED_SELECTOR =
  '[data-citation-exclude="true"], [data-swipe-reply-ignore], [aria-hidden="true"], .select-none, .sr-only, button, script, style, svg';

const normalizeSpace = (text: string) => text.replace(/\s+/g, " ").trim();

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
      if (matches.length === 0) {
        matches = allRows.filter((row) =>
          markdownTableQuotesMatch(serializeRenderedMarkdownBlock(row), want),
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
      if (matches.length === 0) {
        matches = tables.filter((table) =>
          markdownTableQuotesMatch(serializeRenderedMarkdownBlock(table), want),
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
