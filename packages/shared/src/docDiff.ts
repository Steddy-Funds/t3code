/**
 * Pure Markdown document diff engine shared across web, desktop, and mobile clients.
 * Parses versioned ```doc fences, aligns Markdown blocks, escalates word → sentence → rewrite
 * diffs by churn, pins factual tokens inside rewrites, folds unchanged sections, and holds back
 * matching prefixes during streaming.
 */

export type DocDiffMode = "changes" | "redline" | "clean";

export type DocBaseRef =
  | { readonly kind: "none" }
  | { readonly kind: "thread"; readonly ref: string }
  | { readonly kind: "file"; readonly path: string };

export interface DocFenceMeta {
  readonly title: string | null;
  readonly version: string | null;
  readonly base: DocBaseRef;
}

export interface DocTokenMarks {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly code: boolean;
  readonly strike: boolean;
  readonly href: string | null;
}

export interface DocToken {
  readonly text: string;
  readonly lead: string;
  readonly marks: DocTokenMarks;
  readonly markKey: string;
}

export interface DocInlineCell {
  readonly inline: ReadonlyArray<DocToken>;
}

export type DocBlock =
  | {
      readonly type: "heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly inline: ReadonlyArray<DocToken>;
      readonly src: string;
      readonly key: string;
    }
  | {
      readonly type: "para";
      readonly inline: ReadonlyArray<DocToken>;
      readonly src: string;
      readonly key: string;
    }
  | {
      readonly type: "quote";
      readonly inline: ReadonlyArray<DocToken>;
      readonly src: string;
      readonly key: string;
    }
  | {
      readonly type: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: ReadonlyArray<DocInlineCell>;
      readonly src: string;
      readonly key: string;
    }
  | {
      readonly type: "table";
      readonly header: ReadonlyArray<DocInlineCell>;
      readonly rows: ReadonlyArray<ReadonlyArray<DocInlineCell>>;
      readonly src: string;
      readonly key: string;
    }
  | {
      readonly type: "code";
      readonly language: string | null;
      readonly code: string;
      readonly src: string;
      readonly key: string;
    };

export type DocDiffFormatKind =
  | "bold-added"
  | "bold-removed"
  | "italic-added"
  | "italic-removed"
  | "code-added"
  | "code-removed"
  | "link-added"
  | "link-removed"
  | "strike-added"
  | "strike-removed"
  | "formatting";

export type DocDiffInlineLabelKind = "was" | "added" | "removed" | DocDiffFormatKind;

export type DocDiffUnit =
  | {
      readonly id: number;
      readonly scope: "inline";
      readonly kind: DocDiffInlineLabelKind;
      readonly oldTokens: ReadonlyArray<DocToken>;
      readonly oldText: string;
      readonly newText: string;
    }
  | {
      readonly id: number;
      readonly scope: "block";
      readonly kind: "added" | "removed" | "rewrite";
      readonly oldText: string;
      readonly newText: string;
    };

export interface DocInlineChangeRun {
  readonly kind: "ins" | "fmt";
  readonly tokens: ReadonlyArray<DocToken>;
  readonly lead: string;
}

export type DocInlineSegment =
  | {
      readonly kind: "eq";
      readonly tokens: ReadonlyArray<DocToken>;
      readonly skipLead: boolean;
    }
  | {
      readonly kind: "unit";
      readonly unitId: number;
      readonly lead: string;
      readonly delLead: string;
      readonly deleted: ReadonlyArray<DocToken>;
      readonly runs: ReadonlyArray<DocInlineChangeRun>;
    };

export interface DocFactToken {
  readonly token: DocToken;
  readonly isFact: boolean;
}

export type DocDiffListItem =
  | {
      readonly kind: "eq";
      readonly tokens: ReadonlyArray<DocToken>;
    }
  | {
      readonly kind: "mod";
      readonly segments: ReadonlyArray<DocInlineSegment>;
    }
  | {
      readonly kind: "ins";
      readonly unitId: number;
      readonly tokens: ReadonlyArray<DocToken>;
    }
  | {
      readonly kind: "del";
      readonly unitId: number;
      readonly stubKey: string;
      readonly tokens: ReadonlyArray<DocToken>;
      readonly text: string;
    };

export interface DocDiffTableCell {
  readonly changed: boolean;
  readonly segments: ReadonlyArray<DocInlineSegment> | null;
  readonly tokens: ReadonlyArray<DocToken>;
  readonly inserted: boolean;
  readonly deleted?: boolean | undefined;
  readonly unitId?: number | undefined;
}

export type DocDiffTableRow =
  | {
      readonly kind: "row";
      readonly cells: ReadonlyArray<DocDiffTableCell>;
      readonly inserted?: boolean | undefined;
      readonly unitId?: number | undefined;
    }
  | {
      readonly kind: "del";
      readonly unitId: number;
      readonly stubKey: string;
      readonly text: string;
      readonly cells: ReadonlyArray<ReadonlyArray<DocToken>>;
    };

export type DocDiffRenderItem =
  | { readonly kind: "eq"; readonly block: DocBlock }
  | { readonly kind: "ins"; readonly unitId: number; readonly block: DocBlock }
  | {
      readonly kind: "del";
      readonly unitId: number;
      readonly stubKey: string;
      readonly block: DocBlock;
      readonly text: string;
    }
  | {
      readonly kind: "mod-heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly segments: ReadonlyArray<DocInlineSegment>;
    }
  | {
      readonly kind: "mod-para";
      readonly segments: ReadonlyArray<DocInlineSegment>;
    }
  | {
      readonly kind: "mod-quote";
      readonly segments: ReadonlyArray<DocInlineSegment>;
    }
  | {
      readonly kind: "rewrite";
      readonly unitId: number;
      readonly stubKey: string;
      readonly oldText: string;
      readonly oldFactTokens: ReadonlyArray<DocFactToken>;
      readonly newFactTokens: ReadonlyArray<DocFactToken>;
    }
  | {
      readonly kind: "mod-list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: ReadonlyArray<DocDiffListItem>;
    }
  | {
      readonly kind: "mod-table";
      readonly header: ReadonlyArray<DocDiffTableCell>;
      readonly rows: ReadonlyArray<DocDiffTableRow>;
    }
  | {
      readonly kind: "pending-blocks";
      readonly blocks: ReadonlyArray<DocBlock>;
      readonly showCaret: boolean;
    }
  | {
      readonly kind: "pending-caret";
    };

export interface DocDiffSection {
  readonly key: string;
  readonly heading: Extract<DocBlock, { readonly type: "heading" }> | null;
  readonly foldable: boolean;
  readonly items: ReadonlyArray<DocDiffRenderItem>;
}

export interface DocDiffView {
  readonly sections: ReadonlyArray<DocDiffSection>;
  readonly units: ReadonlyArray<DocDiffUnit>;
  readonly hasDiff: boolean;
  readonly streaming: boolean;
  readonly awaitingBefore: boolean;
}

export interface ExtractedDocFence {
  readonly fenceIndex: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly language: string;
  readonly rawMeta: string;
  readonly meta: DocFenceMeta;
  readonly rawCode: string;
  readonly inlineBefore: string | null;
  readonly after: string;
  readonly closed: boolean;
}

export interface ThreadDocFenceEntry {
  readonly docKey: string;
  readonly messageId: string;
  readonly fenceIndex: number;
  readonly title: string | null;
  readonly version: string | null;
  readonly body: string;
}

export interface ResolvedThreadDocBase {
  readonly before: string;
  readonly baseVersion: string | null;
  readonly sourceMessageId: string;
  readonly sourceDocKey: string;
  readonly implicit: boolean;
}

const DOC_FENCE_LANGUAGES = new Set(["doc", "docdiff"]);

export const DOC_FENCE_HINT_REGEX = /^ {0,3}(?:`{3,}|~{3,})[ \t]*doc(?:diff)?(?:\s|$)/im;

export function isDocFenceLanguage(language: string | undefined): boolean {
  return language !== undefined && DOC_FENCE_LANGUAGES.has(language.toLowerCase());
}

export function isWorkspaceRelativeDocPath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("~") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return false;
  }
  const segments = trimmed.split(/[/\\]+/);
  return !segments.some((segment) => segment === "..");
}

const ATTR_PAIR_REGEX = /([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
const BARE_FILENAME_REGEX = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/;

function parseBaseValue(raw: string): DocBaseRef {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "none" };
  if (/^file:/i.test(trimmed)) {
    const path = trimmed.slice(5).trim();
    if (!isWorkspaceRelativeDocPath(path)) return { kind: "none" };
    return { kind: "file", path };
  }
  return { kind: "thread", ref: trimmed };
}

export function parseDocFenceMeta(meta: string | undefined): DocFenceMeta {
  if (!meta || !meta.trim()) {
    return { title: null, version: null, base: { kind: "none" } };
  }
  let title: string | null = null;
  let version: string | null = null;
  let base: DocBaseRef = { kind: "none" };
  const consumedRanges: Array<readonly [number, number]> = [];

  for (const match of meta.matchAll(ATTR_PAIR_REGEX)) {
    const start = match.index ?? 0;
    consumedRanges.push([start, start + match[0].length]);
    const key = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!value) continue;
    if (key === "title" || key === "file" || key === "filename") {
      title = value;
    } else if (key === "version" || key === "v") {
      version = value;
    } else if (key === "base" || key === "from" || key === "prev") {
      base = parseBaseValue(value);
    }
  }

  if (title === null) {
    let remainder = "";
    let cursor = 0;
    for (const [start, end] of consumedRanges) {
      remainder += meta.slice(cursor, start) + " ";
      cursor = end;
    }
    remainder += meta.slice(cursor);
    const bare = remainder
      .trim()
      .split(/\s+/)
      .find((token) => BARE_FILENAME_REGEX.test(token));
    if (bare) title = bare;
  }

  return { title, version, base };
}

const INLINE_BEFORE_OPEN = /^<<<before[ \t]*\r?\n/;
const INLINE_BEFORE_CLOSE = /(?:^|\r?\n)>>>[ \t]*(?:\r?\n|$)/;

export interface DocFenceBodySplit {
  readonly inlineBefore: string | null;
  readonly after: string;
  readonly beforeComplete: boolean;
}

export function splitDocFenceBody(code: string): DocFenceBodySplit {
  const normalized = code.replace(/\r\n/g, "\n");
  const openMatch = INLINE_BEFORE_OPEN.exec(normalized);
  if (!openMatch) {
    return {
      inlineBefore: null,
      after: normalized.replace(/\n$/, ""),
      beforeComplete: true,
    };
  }
  const rest = normalized.slice(openMatch[0].length);
  const closeMatch = INLINE_BEFORE_CLOSE.exec(rest);
  if (!closeMatch || closeMatch.index === undefined) {
    return {
      inlineBefore: rest,
      after: "",
      beforeComplete: false,
    };
  }
  const before = rest.slice(0, closeMatch.index).replace(/\n$/, "");
  const after = rest
    .slice(closeMatch.index + closeMatch[0].length)
    .replace(/^\n+/, "")
    .replace(/\n$/, "");
  return {
    inlineBefore: before,
    after,
    beforeComplete: true,
  };
}

const FENCE_OPEN_LINE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;

export function extractDocFencesFromText(text: string): ReadonlyArray<ExtractedDocFence> {
  if (!text) return [];
  const fences: ExtractedDocFence[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let fenceStartOffset = 0;
  let currentLang = "";
  let currentMeta = "";
  let bodyLines: string[] = [];
  let docFenceIndex = 0;

  let cursor = 0;
  while (cursor <= text.length) {
    const nl = text.indexOf("\n", cursor);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(cursor, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineStart = cursor;
    cursor = nl === -1 ? text.length + 1 : nl + 1;

    if (fenceChar === null) {
      const match = FENCE_OPEN_LINE.exec(line);
      if (!match) continue;
      const marker = match[1] ?? "";
      const info = (match[2] ?? "").trim();
      if (marker[0] === "`" && info.includes("`")) continue;
      const spaceIdx = info.search(/\s/);
      const lang = (spaceIdx >= 0 ? info.slice(0, spaceIdx) : info).toLowerCase();
      const meta = spaceIdx >= 0 ? info.slice(spaceIdx + 1).trim() : "";
      fenceChar = marker[0] ?? "`";
      fenceLen = marker.length;
      fenceStartOffset = lineStart;
      currentLang = lang;
      currentMeta = meta;
      bodyLines = [];
      continue;
    }

    const closePattern = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
    if (closePattern.test(line)) {
      if (isDocFenceLanguage(currentLang)) {
        const rawCode = bodyLines.join("\n");
        const split = splitDocFenceBody(rawCode);
        fences.push({
          fenceIndex: docFenceIndex++,
          startOffset: fenceStartOffset,
          endOffset: lineEnd,
          language: currentLang,
          rawMeta: currentMeta,
          meta: parseDocFenceMeta(currentMeta),
          rawCode,
          inlineBefore: split.beforeComplete ? split.inlineBefore : null,
          after: split.after,
          closed: true,
        });
      }
      fenceChar = null;
      fenceLen = 0;
      currentLang = "";
      currentMeta = "";
      bodyLines = [];
      continue;
    }

    bodyLines.push(line);
  }

  if (fenceChar !== null && isDocFenceLanguage(currentLang)) {
    const rawCode = bodyLines.join("\n");
    const split = splitDocFenceBody(rawCode);
    fences.push({
      fenceIndex: docFenceIndex++,
      startOffset: fenceStartOffset,
      endOffset: text.length,
      language: currentLang,
      rawMeta: currentMeta,
      meta: parseDocFenceMeta(currentMeta),
      rawCode,
      inlineBefore: split.beforeComplete ? split.inlineBefore : null,
      after: split.after,
      closed: false,
    });
  }

  return fences;
}

export function stripDocFencesToCleanMarkdown(markdown: string): string {
  if (!markdown || !DOC_FENCE_HINT_REGEX.test(markdown)) return markdown;
  const fences = extractDocFencesFromText(markdown);
  if (fences.length === 0) return markdown;
  let out = "";
  let cursor = 0;
  for (const fence of fences) {
    out += markdown.slice(cursor, fence.startOffset);
    const split = splitDocFenceBody(fence.rawCode);
    out += split.beforeComplete ? split.after : fence.rawCode;
    cursor = fence.endOffset;
  }
  out += markdown.slice(cursor);
  return out;
}

export function docEntryKey(messageId: string, fenceIndex: number): string {
  return `${messageId}:doc:${fenceIndex}`;
}

export function extractThreadDocFences(
  messages: ReadonlyArray<{ readonly id: string; readonly text: string }>,
): ReadonlyArray<ThreadDocFenceEntry> {
  const entries: ThreadDocFenceEntry[] = [];
  for (const message of messages) {
    if (!DOC_FENCE_HINT_REGEX.test(message.text)) continue;
    const fences = extractDocFencesFromText(message.text);
    for (const fence of fences) {
      if (!fence.closed || !fence.after.trim()) continue;
      entries.push({
        docKey: docEntryKey(message.id, fence.fenceIndex),
        messageId: message.id,
        fenceIndex: fence.fenceIndex,
        title: fence.meta.title,
        version: fence.meta.version,
        body: fence.after,
      });
    }
  }
  return entries;
}

export function resolveThreadDocBase(input: {
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
  readonly currentMessageId: string | null;
  readonly currentFenceIndex: number;
  readonly meta: DocFenceMeta;
  readonly currentBody: string;
}): ResolvedThreadDocBase | null {
  const { entries, currentMessageId, currentFenceIndex, meta, currentBody } = input;
  if (entries.length === 0 || currentMessageId === null) return null;

  const prior: ThreadDocFenceEntry[] = [];
  for (const entry of entries) {
    if (entry.messageId === currentMessageId && entry.fenceIndex >= currentFenceIndex) {
      break;
    }
    prior.push(entry);
  }
  if (prior.length === 0) return null;

  const titleLower = meta.title?.toLowerCase() ?? null;

  if (meta.base.kind === "thread") {
    const refLower = meta.base.ref.toLowerCase();
    // 1. Exact version match with matching title (newest first)
    if (titleLower !== null) {
      for (let i = prior.length - 1; i >= 0; i--) {
        const candidate = prior[i]!;
        if (
          candidate.title?.toLowerCase() === titleLower &&
          candidate.version?.toLowerCase() === refLower
        ) {
          return {
            before: candidate.body,
            baseVersion: candidate.version ?? meta.base.ref,
            sourceMessageId: candidate.messageId,
            sourceDocKey: candidate.docKey,
            implicit: false,
          };
        }
      }
    }
    // 2. Exact version match across any doc in the thread (newest first)
    for (let i = prior.length - 1; i >= 0; i--) {
      const candidate = prior[i]!;
      if (candidate.version?.toLowerCase() === refLower) {
        return {
          before: candidate.body,
          baseVersion: candidate.version ?? meta.base.ref,
          sourceMessageId: candidate.messageId,
          sourceDocKey: candidate.docKey,
          implicit: false,
        };
      }
    }
    // 3. Title match (newest first)
    for (let i = prior.length - 1; i >= 0; i--) {
      const candidate = prior[i]!;
      if (candidate.title?.toLowerCase() === refLower) {
        return {
          before: candidate.body,
          baseVersion: candidate.version ?? candidate.title,
          sourceMessageId: candidate.messageId,
          sourceDocKey: candidate.docKey,
          implicit: false,
        };
      }
    }
    return null;
  }

  // Implicit same-title match when base is omitted and an earlier doc shares the title.
  if (meta.base.kind === "none" && titleLower !== null) {
    for (let i = prior.length - 1; i >= 0; i--) {
      const candidate = prior[i]!;
      if (candidate.title?.toLowerCase() === titleLower && candidate.body !== currentBody) {
        return {
          before: candidate.body,
          baseVersion: candidate.version,
          sourceMessageId: candidate.messageId,
          sourceDocKey: candidate.docKey,
          implicit: true,
        };
      }
    }
  }

  return null;
}

const SAFE_LINK_PROTOCOL = /^(?:https?:|mailto:|#|\/)/i;

export function isSafeDocLinkHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  return SAFE_LINK_PROTOCOL.test(trimmed);
}

interface RawInlineSegment {
  readonly text: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly code: boolean;
  readonly strike: boolean;
  readonly href: string | null;
}

function parseInlineSegments(input: string): ReadonlyArray<RawInlineSegment> {
  const segments: RawInlineSegment[] = [];
  let bold = false;
  let italic = false;
  let strike = false;
  let buf = "";
  let i = 0;

  const flush = () => {
    if (!buf) return;
    segments.push({ text: buf, bold, italic, code: false, strike, href: null });
    buf = "";
  };

  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!~|]/.test(input[i + 1]!)) {
      buf += input[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      if (close > i) {
        flush();
        segments.push({
          text: input.slice(i + 1, close),
          bold,
          italic,
          code: true,
          strike,
          href: null,
        });
        i = close + 1;
        continue;
      }
    }
    if (input.startsWith("**", i) || input.startsWith("__", i)) {
      const marker = input.slice(i, i + 2);
      if (bold || input.indexOf(marker, i + 2) !== -1) {
        flush();
        bold = !bold;
        i += 2;
        continue;
      }
    }
    if (input.startsWith("~~", i)) {
      if (strike || input.indexOf("~~", i + 2) !== -1) {
        flush();
        strike = !strike;
        i += 2;
        continue;
      }
    }
    if (
      ch === "*" &&
      (italic || (/\S/.test(input[i + 1] ?? "") && input.indexOf("*", i + 1) !== -1))
    ) {
      flush();
      italic = !italic;
      i += 1;
      continue;
    }
    if (ch === "[") {
      const match = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(input.slice(i));
      if (match) {
        const label = match[1] ?? "";
        const href = match[2] ?? "";
        flush();
        const safeHref = isSafeDocLinkHref(href) ? href : null;
        for (const inner of parseInlineSegments(label)) {
          segments.push({
            text: inner.text,
            bold: inner.bold || bold,
            italic: inner.italic || italic,
            code: inner.code,
            strike: inner.strike || strike,
            href: inner.href ?? safeHref,
          });
        }
        i += match[0].length;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }

  flush();
  return segments;
}

const TOKEN_REGEX = /\s+|[\p{L}\p{N}$]+(?:[-–'’:.,/@][\p{L}\p{N}]+)*|[^\s]/gu;

export function tokenizeInline(input: string): ReadonlyArray<DocToken> {
  const tokens: DocToken[] = [];
  let lead = "";

  for (const seg of parseInlineSegments(input)) {
    const marks: DocTokenMarks = {
      bold: seg.bold,
      italic: seg.italic,
      code: seg.code,
      strike: seg.strike,
      href: seg.href,
    };
    const markKey =
      (marks.bold ? "b" : "") +
      (marks.italic ? "i" : "") +
      (marks.code ? "c" : "") +
      (marks.strike ? "s" : "") +
      (marks.href ? `a:${marks.href}` : "");

    const parts = seg.text.match(TOKEN_REGEX) ?? [];
    for (const part of parts) {
      if (/^\s+$/.test(part)) {
        lead += part;
        continue;
      }
      tokens.push({
        text: part,
        lead: lead ? " " : "",
        marks,
        markKey,
      });
      lead = "";
    }
  }

  return tokens;
}

export function tokensToText(tokens: ReadonlyArray<DocToken>): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    out += (i > 0 ? token.lead : "") + token.text;
  }
  return out;
}

function tokensKey(tokens: ReadonlyArray<DocToken>): string {
  return tokens.map((token) => token.text).join(" ");
}

const HEADING_LINE = /^(#{1,6})\s+(.*)$/;
const BULLET_LINE = /^\s*[-*+]\s+(.*)$/;
const ORDERED_LINE = /^\s*(\d+)[.)]\s+(.*)$/;
const TABLE_LINE = /^\s*\|/;
const TABLE_SEP_CELL = /^:?-{2,}:?$/;
const QUOTE_LINE = /^\s*>\s?(.*)$/;
const INNER_FENCE_LINE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;

function makeBlockKey(type: DocBlock["type"], src: string): string {
  if (type === "code") return `code:${src}`;
  return `${type}:${src.replace(/\s+/g, " ").trim()}`;
}

export function parseDocBlocks(markdown: string): ReadonlyArray<DocBlock> {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: DocBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceMatch = INNER_FENCE_LINE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```";
      const fenceChar = marker[0] ?? "`";
      const fenceLen = marker.length;
      const lang = (fenceMatch[2] ?? "").trim().split(/\s+/)[0] || null;
      const srcLines = [line];
      const codeLines: string[] = [];
      i += 1;
      const closer = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      while (i < lines.length) {
        const cur = lines[i]!;
        srcLines.push(cur);
        i += 1;
        if (closer.test(cur)) break;
        codeLines.push(cur);
      }
      const src = srcLines.join("\n");
      blocks.push({
        type: "code",
        language: lang,
        code: codeLines.join("\n"),
        src,
        key: makeBlockKey("code", src),
      });
      continue;
    }

    const headMatch = HEADING_LINE.exec(line);
    if (headMatch) {
      const rawLevel = headMatch[1]!.length;
      const level = (rawLevel < 1 ? 1 : rawLevel > 6 ? 6 : rawLevel) as 1 | 2 | 3 | 4 | 5 | 6;
      const content = (headMatch[2] ?? "").replace(/\s+#+\s*$/, "");
      blocks.push({
        type: "heading",
        level,
        inline: tokenizeInline(content),
        src: line,
        key: makeBlockKey("heading", line),
      });
      i += 1;
      continue;
    }

    if (BULLET_LINE.test(line)) {
      const items: DocInlineCell[] = [];
      const srcLines: string[] = [];
      while (i < lines.length) {
        const m = BULLET_LINE.exec(lines[i]!);
        if (!m) break;
        srcLines.push(lines[i]!);
        items.push({ inline: tokenizeInline(m[1] ?? "") });
        i += 1;
      }
      const src = srcLines.join("\n");
      blocks.push({
        type: "list",
        ordered: false,
        start: 1,
        items,
        src,
        key: makeBlockKey("list", src),
      });
      continue;
    }

    const orderedFirst = ORDERED_LINE.exec(line);
    if (orderedFirst) {
      const start = Number.parseInt(orderedFirst[1] ?? "1", 10) || 1;
      const items: DocInlineCell[] = [];
      const srcLines: string[] = [];
      while (i < lines.length) {
        const m = ORDERED_LINE.exec(lines[i]!);
        if (!m) break;
        srcLines.push(lines[i]!);
        items.push({ inline: tokenizeInline(m[2] ?? "") });
        i += 1;
      }
      const src = srcLines.join("\n");
      blocks.push({
        type: "list",
        ordered: true,
        start,
        items,
        src,
        key: makeBlockKey("list", src),
      });
      continue;
    }

    if (TABLE_LINE.test(line)) {
      const parsedRows: Array<ReadonlyArray<DocInlineCell>> = [];
      const srcLines: string[] = [];
      while (i < lines.length && TABLE_LINE.test(lines[i]!)) {
        const cur = lines[i]!;
        srcLines.push(cur);
        const cells = cur
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((cell) => cell.trim());
        if (!cells.every((cell) => TABLE_SEP_CELL.test(cell))) {
          parsedRows.push(cells.map((cell) => ({ inline: tokenizeInline(cell) })));
        }
        i += 1;
      }
      const src = srcLines.join("\n");
      blocks.push({
        type: "table",
        header: parsedRows[0] ?? [],
        rows: parsedRows.slice(1),
        src,
        key: makeBlockKey("table", src),
      });
      continue;
    }

    if (QUOTE_LINE.test(line)) {
      const quoteParts: string[] = [];
      const srcLines: string[] = [];
      while (i < lines.length) {
        const m = QUOTE_LINE.exec(lines[i]!);
        if (!m) break;
        srcLines.push(lines[i]!);
        if (m[1]?.trim()) quoteParts.push(m[1].trim());
        i += 1;
      }
      const src = srcLines.join("\n");
      blocks.push({
        type: "quote",
        inline: tokenizeInline(quoteParts.join(" ")),
        src,
        key: makeBlockKey("quote", src),
      });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !HEADING_LINE.test(lines[i]!) &&
      !BULLET_LINE.test(lines[i]!) &&
      !ORDERED_LINE.test(lines[i]!) &&
      !TABLE_LINE.test(lines[i]!) &&
      !QUOTE_LINE.test(lines[i]!) &&
      !INNER_FENCE_LINE.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!.trim());
      i += 1;
    }
    const src = paraLines.join("\n");
    blocks.push({
      type: "para",
      inline: tokenizeInline(paraLines.join(" ")),
      src,
      key: makeBlockKey("para", src),
    });
  }

  return blocks;
}

export function blockPlainText(block: DocBlock): string {
  switch (block.type) {
    case "heading":
    case "para":
    case "quote":
      return tokensToText(block.inline);
    case "list":
      return block.items.map((item) => tokensToText(item.inline)).join(" · ");
    case "table":
      return block.rows
        .map((row) => row.map((cell) => tokensToText(cell.inline)).join(", "))
        .join(" · ");
    case "code":
      return block.code;
  }
}

type LcsOp<T> =
  | { readonly op: "eq"; readonly a: T; readonly b: T }
  | { readonly op: "del"; readonly a: T }
  | { readonly op: "ins"; readonly b: T };

// Guard quadratic DP memory/CPU and similarity pairing on very large sequences.
const MAX_LCS_CELLS = 400_000;
const MAX_SIMILARITY_PAIRS = 20_000;

function lcsOps<T>(
  a: ReadonlyArray<T>,
  b: ReadonlyArray<T>,
  eq: (x: T, y: T) => boolean,
): LcsOp<T>[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && eq(a[prefix]!, b[prefix]!)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    eq(a[a.length - 1 - suffix]!, b[b.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }

  const out: LcsOp<T>[] = [];
  for (let i = 0; i < prefix; i++) {
    out.push({ op: "eq", a: a[i]!, b: b[i]! });
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const n = midA.length;
  const m = midB.length;

  if (n > 0 || m > 0) {
    if (n * m > MAX_LCS_CELLS) {
      for (const item of midA) out.push({ op: "del", a: item });
      for (const item of midB) out.push({ op: "ins", b: item });
    } else {
      const dp: Int32Array[] = [];
      for (let i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));

      for (let i = n - 1; i >= 0; i--) {
        const row = dp[i]!;
        const nextRow = dp[i + 1]!;
        for (let j = m - 1; j >= 0; j--) {
          row[j] = eq(midA[i]!, midB[j]!)
            ? nextRow[j + 1]! + 1
            : Math.max(nextRow[j]!, row[j + 1]!);
        }
      }

      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (eq(midA[i]!, midB[j]!)) {
          out.push({ op: "eq", a: midA[i]!, b: midB[j]! });
          i += 1;
          j += 1;
        } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
          out.push({ op: "del", a: midA[i]! });
          i += 1;
        } else {
          out.push({ op: "ins", b: midB[j]! });
          j += 1;
        }
      }
      while (i < n) out.push({ op: "del", a: midA[i++]! });
      while (j < m) out.push({ op: "ins", b: midB[j++]! });
    }
  }

  for (let s = suffix - 1; s >= 0; s--) {
    out.push({ op: "eq", a: a[a.length - 1 - s]!, b: b[b.length - 1 - s]! });
  }
  return out;
}

type AlignedOp<T> =
  | { readonly op: "eq"; readonly a: T; readonly b: T }
  | { readonly op: "mod"; readonly a: T; readonly b: T }
  | { readonly op: "del"; readonly a: T }
  | { readonly op: "ins"; readonly b: T };

function alignItems<T>(
  a: ReadonlyArray<T>,
  b: ReadonlyArray<T>,
  keyOf: (item: T) => string,
  similarity: (x: T, y: T) => number,
  threshold: number,
  canPairLone?: (x: T, y: T) => boolean,
): AlignedOp<T>[] {
  const out: AlignedOp<T>[] = [];
  let dels: T[] = [];
  let ins: T[] = [];

  const flush = () => {
    if (canPairLone && dels.length === 1 && ins.length === 1 && canPairLone(dels[0]!, ins[0]!)) {
      out.push({ op: "mod", a: dels[0]!, b: ins[0]! });
      dels = [];
      ins = [];
      return;
    }
    if (dels.length * ins.length > MAX_SIMILARITY_PAIRS) {
      for (const item of dels) out.push({ op: "del", a: item });
      for (const item of ins) out.push({ op: "ins", b: item });
      dels = [];
      ins = [];
      return;
    }
    let cursor = 0;
    let pendingIns: T[] = [];
    for (const nextB of ins) {
      let bestIndex = -1;
      let bestScore = threshold;
      for (let j = cursor; j < dels.length; j++) {
        const score = similarity(dels[j]!, nextB);
        if (score >= bestScore) {
          bestScore = score;
          bestIndex = j;
        }
      }
      if (bestIndex >= 0) {
        while (cursor < bestIndex) out.push({ op: "del", a: dels[cursor++]! });
        for (const p of pendingIns) out.push({ op: "ins", b: p });
        pendingIns = [];
        out.push({ op: "mod", a: dels[bestIndex]!, b: nextB });
        cursor = bestIndex + 1;
      } else {
        pendingIns.push(nextB);
      }
    }
    while (cursor < dels.length) out.push({ op: "del", a: dels[cursor++]! });
    for (const p of pendingIns) out.push({ op: "ins", b: p });
    dels = [];
    ins = [];
  };

  for (const op of lcsOps(a, b, (x, y) => keyOf(x) === keyOf(y))) {
    if (op.op === "eq") {
      flush();
      out.push(op);
    } else if (op.op === "del") {
      dels.push(op.a);
    } else {
      ins.push(op.b);
    }
  }
  flush();
  return out;
}

const WORD_CHAR_REGEX = /[\p{L}\p{N}]/u;
const BLOCK_WORD_REGEX = /[\p{L}\p{N}][\p{L}\p{N}'’:.-]*/gu;

function wordSet(tokens: ReadonlyArray<DocToken>): Set<string> {
  const set = new Set<string>();
  for (const token of tokens) {
    if (WORD_CHAR_REGEX.test(token.text)) set.add(token.text.toLowerCase());
  }
  return set;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let shared = 0;
  for (const word of a) {
    if (b.has(word)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
}

function blockSimilarity(a: DocBlock, b: DocBlock): number {
  if (a.type !== b.type || a.type === "code") return 0;
  const wordsOf = (block: DocBlock) =>
    new Set(blockPlainText(block).toLowerCase().match(BLOCK_WORD_REGEX) ?? []);
  return jaccard(wordsOf(a), wordsOf(b));
}

function splitSentences(tokens: ReadonlyArray<DocToken>): ReadonlyArray<ReadonlyArray<DocToken>> {
  const out: DocToken[][] = [];
  let current: DocToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    current.push(token);
    const next = tokens[i + 1];
    if (/^[.!?]$/.test(token.text) && next && next.lead && /^[A-Z0-9"“([]/.test(next.text)) {
      out.push(current);
      current = [];
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

type WordOp =
  | { readonly op: "eq"; readonly a: DocToken; readonly b: DocToken }
  | { readonly op: "fmt"; readonly a: DocToken; readonly b: DocToken }
  | { readonly op: "del"; readonly a: DocToken }
  | { readonly op: "ins"; readonly b: DocToken };

function wordDiff(
  a: ReadonlyArray<DocToken>,
  b: ReadonlyArray<DocToken>,
): { readonly ops: WordOp[]; readonly changed: number; readonly total: number } {
  const ops: WordOp[] = lcsOps(a, b, (x, y) => x.text === y.text).map((op) =>
    op.op === "eq" && op.a.markKey !== op.b.markKey ? { op: "fmt", a: op.a, b: op.b } : op,
  );
  let changed = 0;
  for (const op of ops) {
    if (op.op === "del" || op.op === "ins") changed += 1;
  }
  // A short word stranded between two edits joins them so prose doesn't splinter into confetti.
  for (let i = 1; i < ops.length - 1; i++) {
    const op = ops[i]!;
    if (
      op.op === "eq" &&
      ops[i - 1]!.op !== "eq" &&
      ops[i + 1]!.op !== "eq" &&
      (op.a.text.length <= 3 || !WORD_CHAR_REGEX.test(op.a.text))
    ) {
      ops.splice(i, 1, { op: "del", a: op.a }, { op: "ins", b: op.b });
      i += 1;
    }
  }
  return { ops, changed, total: a.length + b.length };
}

type SentenceDiff =
  | {
      readonly op: "word";
      readonly a: ReadonlyArray<DocToken>;
      readonly b: ReadonlyArray<DocToken>;
      readonly word: { readonly ops: WordOp[]; readonly changed: number; readonly total: number };
    }
  | {
      readonly op: "rep";
      readonly merged?: boolean;
      readonly a: ReadonlyArray<DocToken>;
      readonly b: ReadonlyArray<DocToken>;
    }
  | { readonly op: "del"; readonly a: ReadonlyArray<DocToken> }
  | { readonly op: "ins"; readonly b: ReadonlyArray<DocToken> };

interface InlineDiffResult {
  readonly sentences: ReadonlyArray<SentenceDiff>;
  readonly churn: number;
}

function diffInline(
  aTokens: ReadonlyArray<DocToken>,
  bTokens: ReadonlyArray<DocToken>,
): InlineDiffResult {
  const aligned = alignItems(
    splitSentences(aTokens),
    splitSentences(bTokens),
    tokensKey,
    (x, y) => jaccard(wordSet(x), wordSet(y)),
    0.2,
  );
  let changed = 0;
  let total = 0;
  const sentences: SentenceDiff[] = [];

  for (const op of aligned) {
    if (op.op === "eq" || op.op === "mod") {
      const word = wordDiff(op.a, op.b);
      changed += word.changed;
      total += word.total;
      if (word.total > 0 && word.changed / word.total > 0.5) {
        sentences.push({ op: "rep", a: op.a, b: op.b });
      } else {
        sentences.push({ op: "word", a: op.a, b: op.b, word });
      }
    } else if (op.op === "del") {
      changed += op.a.length;
      total += op.a.length;
      sentences.push({ op: "del", a: op.a });
    } else {
      changed += op.b.length;
      total += op.b.length;
      sentences.push({ op: "ins", b: op.b });
    }
  }

  const merged: SentenceDiff[] = [];
  for (const sentence of sentences) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      (sentence.op === "del" || sentence.op === "ins") &&
      (prev.op === "del" || prev.op === "ins" || (prev.op === "rep" && prev.merged))
    ) {
      const prevA = prev.op === "ins" ? [] : prev.a;
      const prevB = prev.op === "del" ? [] : prev.b;
      const nextA = sentence.op === "del" ? sentence.a : [];
      const nextB = sentence.op === "ins" ? sentence.b : [];
      merged[merged.length - 1] = {
        op: "rep",
        merged: true,
        a: [...prevA, ...nextA],
        b: [...prevB, ...nextB],
      };
    } else {
      merged.push(sentence);
    }
  }

  return { sentences: merged, churn: total > 0 ? changed / total : 0 };
}

function inlineDiffHasChanges(diff: InlineDiffResult): boolean {
  return diff.sentences.some(
    (sentence) => sentence.op !== "word" || sentence.word.ops.some((op) => op.op !== "eq"),
  );
}

const FACT_TOKEN_REGEX =
  /\d|^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day$|^(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)$|^(AM|PM)$/;

function computeFactTokens(
  tokens: ReadonlyArray<DocToken>,
  otherTexts: ReadonlySet<string>,
): ReadonlyArray<DocFactToken> {
  return tokens.map((token) => ({
    token,
    isFact: FACT_TOKEN_REGEX.test(token.text) && !otherTexts.has(token.text),
  }));
}

function detectFormatKind(a: DocToken, b: DocToken): DocDiffFormatKind {
  if (a.marks.bold !== b.marks.bold) return b.marks.bold ? "bold-added" : "bold-removed";
  if (a.marks.italic !== b.marks.italic) return b.marks.italic ? "italic-added" : "italic-removed";
  if (a.marks.code !== b.marks.code) return b.marks.code ? "code-added" : "code-removed";
  if (Boolean(a.marks.href) !== Boolean(b.marks.href)) {
    return b.marks.href ? "link-added" : "link-removed";
  }
  if (a.marks.strike !== b.marks.strike) return b.marks.strike ? "strike-added" : "strike-removed";
  return "formatting";
}

interface BuildContext {
  readonly units: DocDiffUnit[];
}

function pushUnit(
  ctx: BuildContext,
  unit:
    | Omit<Extract<DocDiffUnit, { scope: "inline" }>, "id">
    | Omit<Extract<DocDiffUnit, { scope: "block" }>, "id">,
): number {
  const id = ctx.units.length;
  ctx.units.push({ ...unit, id } as DocDiffUnit);
  return id;
}

function buildInlineUnit(
  seg: ReadonlyArray<WordOp>,
  ctx: BuildContext,
  skipLead: boolean,
): DocInlineSegment {
  const deleted: DocToken[] = [];
  const oldTokens: DocToken[] = [];
  const newOps: Array<Extract<WordOp, { op: "ins" | "fmt" }>> = [];
  const fmtOps: Array<Extract<WordOp, { op: "fmt" }>> = [];

  for (const op of seg) {
    if (op.op === "del") {
      deleted.push(op.a);
      oldTokens.push(op.a);
    } else if (op.op === "fmt") {
      oldTokens.push(op.a);
      newOps.push(op);
      fmtOps.push(op);
    } else if (op.op === "ins") {
      newOps.push(op);
    }
  }

  const lead = skipLead ? "" : (newOps[0]?.b.lead ?? "");
  const delLead = !skipLead && deleted.length > 0 && seg[0]?.op === "del" ? seg[0].a.lead : "";
  let kind: DocDiffInlineLabelKind = "was";
  if (deleted.length === 0 && !newOps.some((op) => op.op === "ins") && fmtOps[0]) {
    kind = detectFormatKind(fmtOps[0].a, fmtOps[0].b);
  } else if (newOps.length === 0) {
    kind = "removed";
  } else if (deleted.length === 0 && fmtOps.length === 0) {
    kind = "added";
  }

  const unitId = pushUnit(ctx, {
    scope: "inline",
    kind,
    oldTokens: kind === "added" ? [] : oldTokens,
    oldText: kind === "added" ? "" : tokensToText(oldTokens),
    newText: tokensToText(newOps.map((op) => op.b)),
  });

  const runs: DocInlineChangeRun[] = [];
  let k = 0;
  while (k < newOps.length) {
    const runKind = newOps[k]!.op;
    const runTokens: DocToken[] = [];
    while (k < newOps.length && newOps[k]!.op === runKind) {
      runTokens.push(newOps[k]!.b);
      k += 1;
    }
    runs.push({
      kind: runKind,
      tokens: runTokens,
      lead: runs.length > 0 ? (runTokens[0]?.lead ?? "") : "",
    });
  }

  return { kind: "unit", unitId, lead, delLead, deleted, runs };
}

function buildWordSegments(
  ops: ReadonlyArray<WordOp>,
  ctx: BuildContext,
  skipFirstLead: boolean,
): DocInlineSegment[] {
  const segments: DocInlineSegment[] = [];
  let i = 0;
  let isFirst = true;
  while (i < ops.length) {
    let j = i;
    if (ops[i]!.op === "eq") {
      while (j < ops.length && ops[j]!.op === "eq") j += 1;
      const eqTokens: DocToken[] = [];
      for (let k = i; k < j; k++) {
        const op = ops[k]!;
        if (op.op === "eq") eqTokens.push(op.b);
      }
      segments.push({ kind: "eq", tokens: eqTokens, skipLead: isFirst && skipFirstLead });
    } else {
      while (j < ops.length && ops[j]!.op !== "eq") j += 1;
      segments.push(buildInlineUnit(ops.slice(i, j), ctx, isFirst && skipFirstLead));
    }
    isFirst = false;
    i = j;
  }
  return segments;
}

function buildSentenceSegments(diff: InlineDiffResult, ctx: BuildContext): DocInlineSegment[] {
  const segments: DocInlineSegment[] = [];
  diff.sentences.forEach((sentence, index) => {
    const isFirst = index === 0;
    if (sentence.op === "word") {
      segments.push(...buildWordSegments(sentence.word.ops, ctx, isFirst));
      return;
    }
    const seg: WordOp[] = [];
    if (sentence.op === "del" || sentence.op === "rep") {
      for (const a of sentence.a) seg.push({ op: "del", a });
    }
    if (sentence.op === "ins" || sentence.op === "rep") {
      for (const b of sentence.b) seg.push({ op: "ins", b });
    }
    if (seg.length > 0) {
      segments.push(buildInlineUnit(seg, ctx, isFirst));
    }
  });
  return segments;
}

function buildListModItem(
  a: Extract<DocBlock, { type: "list" }>,
  b: Extract<DocBlock, { type: "list" }>,
  ctx: BuildContext,
): DocDiffRenderItem {
  const aligned = alignItems(
    a.items,
    b.items,
    (item) => tokensKey(item.inline),
    (x, y) => jaccard(wordSet(x.inline), wordSet(y.inline)),
    0.4,
  );
  const items: DocDiffListItem[] = aligned.map((op) => {
    if (op.op === "eq" || op.op === "mod") {
      const diff = diffInline(op.a.inline, op.b.inline);
      if (inlineDiffHasChanges(diff)) {
        return { kind: "mod", segments: buildSentenceSegments(diff, ctx) };
      }
      return { kind: "eq", tokens: op.b.inline };
    }
    if (op.op === "ins") {
      const text = tokensToText(op.b.inline);
      const unitId = pushUnit(ctx, { scope: "block", kind: "added", oldText: "", newText: text });
      return { kind: "ins", unitId, tokens: op.b.inline };
    }
    const text = tokensToText(op.a.inline);
    const unitId = pushUnit(ctx, { scope: "block", kind: "removed", oldText: text, newText: "" });
    return {
      kind: "del",
      unitId,
      stubKey: `li:${tokensKey(op.a.inline)}`,
      tokens: op.a.inline,
      text,
    };
  });
  return { kind: "mod-list", ordered: b.ordered, start: b.start, items };
}

function buildTableModItem(
  a: Extract<DocBlock, { type: "table" }>,
  b: Extract<DocBlock, { type: "table" }>,
  ctx: BuildContext,
): DocDiffRenderItem {
  const diffCell = (ca: DocInlineCell | undefined, cb: DocInlineCell): DocDiffTableCell => {
    if (!ca) {
      return { changed: true, segments: null, tokens: cb.inline, inserted: true };
    }
    const diff = diffInline(ca.inline, cb.inline);
    if (inlineDiffHasChanges(diff)) {
      return {
        changed: true,
        segments: buildSentenceSegments(diff, ctx),
        tokens: cb.inline,
        inserted: false,
      };
    }
    return { changed: false, segments: null, tokens: cb.inline, inserted: false };
  };

  const header: DocDiffTableCell[] = b.header.map((cell, i) => {
    const aCell = a.header[i];
    if (!aCell) {
      const text = tokensToText(cell.inline);
      const unitId = pushUnit(ctx, { scope: "block", kind: "added", oldText: "", newText: text });
      return { changed: true, segments: null, tokens: cell.inline, inserted: true, unitId };
    }
    return diffCell(aCell, cell);
  });

  const droppedColCount = Math.max(0, a.header.length - b.header.length);
  const droppedColUnitIds: number[] = [];
  for (let c = b.header.length; c < a.header.length; c++) {
    const headText = tokensToText(a.header[c]?.inline ?? []);
    const unitId = pushUnit(ctx, {
      scope: "block",
      kind: "removed",
      oldText: headText,
      newText: "",
    });
    droppedColUnitIds.push(unitId);
    header.push({
      changed: true,
      segments: null,
      tokens: a.header[c]?.inline ?? [],
      inserted: false,
      deleted: true,
      unitId,
    });
  }

  const rowAligned = alignItems(
    a.rows,
    b.rows,
    (row) => row.map((cell) => tokensKey(cell.inline)).join("|"),
    (x, y) => (tokensKey(x[0]?.inline ?? []) === tokensKey(y[0]?.inline ?? []) ? 1 : 0),
    0.5,
  );

  const rows: DocDiffTableRow[] = rowAligned.map((op) => {
    if (op.op === "del") {
      const text = op.a.map((cell) => tokensToText(cell.inline)).join(" · ");
      const unitId = pushUnit(ctx, { scope: "block", kind: "removed", oldText: text, newText: "" });
      return {
        kind: "del",
        unitId,
        stubKey: `tr:${op.a.map((cell) => tokensKey(cell.inline)).join("|")}`,
        text,
        cells: op.a.map((cell) => cell.inline),
      };
    }
    if (op.op === "ins") {
      const text = op.b.map((cell) => tokensToText(cell.inline)).join(" · ");
      const unitId = pushUnit(ctx, { scope: "block", kind: "added", oldText: "", newText: text });
      const cells = op.b.map((cell) => diffCell(undefined, cell));
      for (let d = 0; d < droppedColCount; d++) {
        cells.push({
          changed: false,
          segments: null,
          tokens: [],
          inserted: false,
          deleted: true,
        });
      }
      return { kind: "row", inserted: true, unitId, cells };
    }
    const cells = op.b.map((cell, i) => diffCell(op.a[i], cell));
    for (let d = 0; d < droppedColCount; d++) {
      const colIdx = b.header.length + d;
      cells.push({
        changed: true,
        segments: null,
        tokens: op.a[colIdx]?.inline ?? [],
        inserted: false,
        deleted: true,
        unitId: droppedColUnitIds[d],
      });
    }
    return { kind: "row", cells };
  });

  return { kind: "mod-table", header, rows };
}

function buildRenderItem(op: AlignedOp<DocBlock>, ctx: BuildContext): DocDiffRenderItem {
  if (op.op === "eq") {
    return { kind: "eq", block: op.b };
  }
  if (op.op === "ins") {
    const text = blockPlainText(op.b);
    const unitId = pushUnit(ctx, { scope: "block", kind: "added", oldText: "", newText: text });
    return { kind: "ins", unitId, block: op.b };
  }
  if (op.op === "del") {
    const text = blockPlainText(op.a);
    const unitId = pushUnit(ctx, { scope: "block", kind: "removed", oldText: text, newText: "" });
    return { kind: "del", unitId, stubKey: `b:${op.a.key}`, block: op.a, text };
  }

  const { a, b } = op;
  if (b.type === "para" && a.type === "para") {
    const diff = diffInline(a.inline, b.inline);
    if (diff.churn > 0.55 && a.inline.length >= 8) {
      const oldText = tokensToText(a.inline);
      const newText = tokensToText(b.inline);
      const unitId = pushUnit(ctx, { scope: "block", kind: "rewrite", oldText, newText });
      const oldSet = new Set(a.inline.map((token) => token.text));
      const newSet = new Set(b.inline.map((token) => token.text));
      return {
        kind: "rewrite",
        unitId,
        stubKey: `rw:${a.key}`,
        oldText,
        oldFactTokens: computeFactTokens(a.inline, newSet),
        newFactTokens: computeFactTokens(b.inline, oldSet),
      };
    }
    return { kind: "mod-para", segments: buildSentenceSegments(diff, ctx) };
  }
  if (b.type === "heading" && a.type === "heading") {
    const diff = diffInline(a.inline, b.inline);
    return { kind: "mod-heading", level: b.level, segments: buildSentenceSegments(diff, ctx) };
  }
  if (b.type === "quote" && a.type === "quote") {
    const diff = diffInline(a.inline, b.inline);
    return { kind: "mod-quote", segments: buildSentenceSegments(diff, ctx) };
  }
  if (b.type === "list" && a.type === "list") {
    return buildListModItem(a, b, ctx);
  }
  if (b.type === "table" && a.type === "table") {
    return buildTableModItem(a, b, ctx);
  }
  // Fallback for mismatched or code blocks: treat as replacement rewrite.
  const oldText = blockPlainText(a);
  const newText = blockPlainText(b);
  const unitId = pushUnit(ctx, { scope: "block", kind: "rewrite", oldText, newText });
  return {
    kind: "ins",
    unitId,
    block: b,
  };
}

interface RawSection {
  readonly start: number;
  end: number;
  readonly heading: Extract<DocBlock, { readonly type: "heading" }> | null;
  clean: boolean;
}

function groupSections(aligned: ReadonlyArray<AlignedOp<DocBlock>>): ReadonlyArray<RawSection> {
  const sections: RawSection[] = [];
  let current: RawSection | null = null;
  aligned.forEach((op, index) => {
    const block = op.op === "del" ? op.a : op.b;
    if (block.type === "heading" || !current) {
      current = {
        start: index,
        end: index,
        heading: block.type === "heading" ? block : null,
        clean: true,
      };
      sections.push(current);
    }
    current.end = index;
    if (op.op !== "eq") current.clean = false;
  });
  return sections;
}

export function computeDocDiffView(input: {
  readonly before: string | null;
  readonly after: string;
  readonly mode: DocDiffMode;
  readonly streaming: boolean;
  readonly beforeComplete?: boolean;
}): DocDiffView {
  const { before, after, mode, streaming, beforeComplete = true } = input;
  const hasDiff = before !== null && beforeComplete;

  if (streaming && !beforeComplete) {
    return {
      sections: [
        {
          key: "pending",
          heading: null,
          foldable: false,
          items: [{ kind: "pending-caret" }],
        },
      ],
      units: [],
      hasDiff: false,
      streaming: true,
      awaitingBefore: true,
    };
  }

  // Always compute units when before exists so the header count stays accurate even in Clean view.
  if (!hasDiff || mode === "clean") {
    // If a finished fence had an unterminated <<<before (no >>>), show its text instead of blank.
    const plainSource = !beforeComplete && !streaming && !after && before ? before : after;
    const blocks = parseDocBlocks(plainSource);
    const items: DocDiffRenderItem[] =
      blocks.length > 0
        ? [{ kind: "pending-blocks", blocks, showCaret: streaming }]
        : streaming
          ? [{ kind: "pending-caret" }]
          : [];
    const units =
      hasDiff && mode === "clean"
        ? computeDocDiffView({ before, after, mode: "changes", streaming, beforeComplete }).units
        : [];
    return {
      sections: [{ key: "clean", heading: null, foldable: false, items }],
      units,
      hasDiff,
      streaming,
      awaitingBefore: false,
    };
  }

  const oldBlocks = parseDocBlocks(before);
  let settledText = after;
  let partialText = "";
  if (streaming) {
    const splitAt = after.lastIndexOf("\n\n");
    settledText = splitAt >= 0 ? after.slice(0, splitAt) : "";
    partialText = splitAt >= 0 ? after.slice(splitAt + 2) : after;
  }

  const settledBlocks = parseDocBlocks(settledText);
  let aligned = alignItems(
    oldBlocks,
    settledBlocks,
    (block) => block.key,
    blockSimilarity,
    0.3,
    streaming ? undefined : (a, b) => a.type === b.type && a.type !== "code",
  );

  // While streaming, drop every deletion after the last eq/mod anchor so unstreamed tail blocks
  // never flash as removed even when an unmatched insertion sits at the end.
  if (streaming) {
    let lastAnchor = -1;
    for (let idx = aligned.length - 1; idx >= 0; idx--) {
      const kind = aligned[idx]!.op;
      if (kind === "eq" || kind === "mod") {
        lastAnchor = idx;
        break;
      }
    }
    aligned = aligned.filter((op, idx) => idx <= lastAnchor || op.op !== "del");
  }

  const partialTrimmed = partialText.trim();
  const pendingMatchesOriginal =
    !streaming ||
    !partialTrimmed ||
    oldBlocks.some((block) => block.src.startsWith(partialTrimmed));
  const lastSectionClosed = pendingMatchesOriginal || /^#/.test(partialTrimmed);

  const ctx: BuildContext = { units: [] };
  const rawSections = groupSections(aligned);
  const seenSectionKeys = new Map<string, number>();
  const sections: DocDiffSection[] = rawSections.map((section, index) => {
    const isLast = index === rawSections.length - 1;
    const foldable = Boolean(section.heading && section.clean && (!isLast || lastSectionClosed));
    const items: DocDiffRenderItem[] = [];
    for (let k = section.start; k <= section.end; k++) {
      items.push(buildRenderItem(aligned[k]!, ctx));
    }
    const baseKey = section.heading ? `f:${section.heading.key}` : `s:${index}`;
    const count = (seenSectionKeys.get(baseKey) ?? 0) + 1;
    seenSectionKeys.set(baseKey, count);
    return {
      key: count === 1 ? baseKey : `${baseKey}#${count}`,
      heading: section.heading,
      foldable,
      items,
    };
  });

  if (streaming) {
    const pendingBlocks = pendingMatchesOriginal ? [] : parseDocBlocks(partialText);
    sections.push({
      key: "stream-tail",
      heading: null,
      foldable: false,
      items:
        pendingBlocks.length > 0
          ? [{ kind: "pending-blocks", blocks: pendingBlocks, showCaret: true }]
          : [{ kind: "pending-caret" }],
    });
  }

  return {
    sections,
    units: ctx.units,
    hasDiff: true,
    streaming,
    awaitingBefore: false,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderTokensToHtml(tokens: ReadonlyArray<DocToken>): string {
  let html = "";
  let i = 0;
  while (i < tokens.length) {
    const startIndex = i;
    const markKey = tokens[i]!.markKey;
    const marks = tokens[i]!.marks;
    const lead = startIndex === 0 ? "" : tokens[i]!.lead;
    let text = "";
    while (i < tokens.length && tokens[i]!.markKey === markKey) {
      text += (i === startIndex ? "" : tokens[i]!.lead) + tokens[i]!.text;
      i += 1;
    }
    let chunk = escapeHtml(text);
    if (marks.code) chunk = `<code>${chunk}</code>`;
    if (marks.strike) chunk = `<s>${chunk}</s>`;
    if (marks.italic) chunk = `<em>${chunk}</em>`;
    if (marks.bold) chunk = `<strong>${chunk}</strong>`;
    if (marks.href) chunk = `<a href="${escapeHtml(marks.href)}">${chunk}</a>`;
    html += escapeHtml(lead) + chunk;
  }
  return html;
}

export function keyedDocItems<T>(
  items: ReadonlyArray<T>,
  fingerprint: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = fingerprint(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, item };
  });
}

export function docRenderItemFingerprint(item: DocDiffRenderItem): string {
  switch (item.kind) {
    case "eq":
      return `eq:${item.block.key}`;
    case "ins":
      return `ins:${item.unitId}:${item.block.key}`;
    case "del":
      return `del:${item.unitId}:${item.stubKey}`;
    case "mod-heading":
      return `mh:${item.level}:${item.segments.map((s) => (s.kind === "unit" ? s.unitId : tokensToText(s.tokens))).join("|")}`;
    case "mod-para":
      return `mp:${item.segments.map((s) => (s.kind === "unit" ? s.unitId : tokensToText(s.tokens))).join("|")}`;
    case "mod-quote":
      return `mq:${item.segments.map((s) => (s.kind === "unit" ? s.unitId : tokensToText(s.tokens))).join("|")}`;
    case "rewrite":
      return `rw:${item.unitId}:${item.stubKey}`;
    case "mod-list":
      return `ml:${item.ordered ? "o" : "u"}:${item.start}:${item.items.length}`;
    case "mod-table":
      return `mt:${item.header.map((c) => tokensToText(c.tokens)).join("|")}:${item.rows.length}`;
    case "pending-blocks":
      return `pb:${item.blocks.map((b) => b.key).join("|")}`;
    case "pending-caret":
      return "pc";
  }
}

export function renderDocCleanHtml(markdown: string): string {
  return parseDocBlocks(markdown)
    .map((block) => {
      switch (block.type) {
        case "heading":
          return `<h${block.level}>${renderTokensToHtml(block.inline)}</h${block.level}>`;
        case "para":
          return `<p>${renderTokensToHtml(block.inline)}</p>`;
        case "quote":
          return `<blockquote><p>${renderTokensToHtml(block.inline)}</p></blockquote>`;
        case "list": {
          const tag = block.ordered ? "ol" : "ul";
          const startAttr = block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
          const items = block.items
            .map((item) => `<li>${renderTokensToHtml(item.inline)}</li>`)
            .join("");
          return `<${tag}${startAttr}>${items}</${tag}>`;
        }
        case "table": {
          const head = block.header.map((c) => `<th>${renderTokensToHtml(c.inline)}</th>`).join("");
          const body = block.rows
            .map(
              (row) =>
                `<tr>${row.map((c) => `<td>${renderTokensToHtml(c.inline)}</td>`).join("")}</tr>`,
            )
            .join("");
          return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
        }
        case "code":
          return `<pre><code>${escapeHtml(block.code)}</code></pre>`;
      }
    })
    .join("\n");
}
