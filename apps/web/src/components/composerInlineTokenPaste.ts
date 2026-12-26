import { ComposerContextId, EnvironmentId } from "@t3tools/contracts";
import type {
  ComposerContextClipboardFragment,
  ComposerContextRecord,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { extractPastedSignedQuotes } from "@t3tools/client-runtime/signed-message-ui";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
  decodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  threadLinkContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { restorePastedMarkdownLinks } from "@t3tools/shared/markdownClipboard";
import { signedBlock } from "@t3tools/shared/signedText";
import { randomUUID } from "~/lib/utils";
import { readThreadShell } from "~/state/entities";

const threadTitle = (ref: ScopedThreadRef) => readThreadShell(ref)?.title;

// Matches ProseMirror's default clipboard parser, which a custom handlePaste bypasses. A leading
// BOM is not content, and kept it would stop a first-line fence from opening a code block.
export function readPastedPlainText(clipboardData: Pick<DataTransfer, "getData">): string {
  return clipboardData
    .getData("text/plain")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
}

export function readPastedComposerClipboard(
  clipboardData: Pick<DataTransfer, "getData">,
  plainTextOnly = false,
  options?: {
    readonly keepRawSignedBlocks?: boolean;
    readonly allowQuotes?: boolean;
  },
) {
  const plain = readPastedPlainText(clipboardData);
  if (!plain) return { text: plain, context: null };
  const html = clipboardData.getData("text/html");
  const copied =
    decodeComposerContextFragment(clipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME)) ??
    decodeComposerContextClipboardHtml(html);
  const allowQuotes = options?.allowQuotes !== false;
  if (plainTextOnly) {
    if (options?.keepRawSignedBlocks || !allowQuotes) return { text: plain, context: null };
    const stripped = extractPastedSignedQuotes({
      text: plain,
      fragment: copied,
      plainTextOnly: true,
      makeContextId: () => toKindScopedComposerContextId("quote", randomUUID()),
    });
    return { text: stripped.text, context: null };
  }
  const signedBlockRanges = allowQuotes ? signedBlock.find(plain) : [];
  const text = restorePastedMarkdownLinks(
    plain,
    html,
    signedBlockRanges.length > 0 ? signedBlockRanges : undefined,
  );
  const signed = allowQuotes
    ? extractPastedSignedQuotes({
        text,
        fragment: copied,
        plainTextOnly: false,
        makeContextId: () => toKindScopedComposerContextId("quote", randomUUID()),
      })
    : { matched: false, text, records: [] as const };
  const copiedRecords = allowQuotes
    ? (copied?.records ?? [])
    : (copied?.records ?? []).filter((record) => record.kind !== "quote");
  const baseText = signed.matched ? signed.text : text;
  const threads = threadLinkContextReferences(baseText, copiedRecords, threadTitle);
  const quoteSourceEnv =
    signed.records[0] && "environmentId" in signed.records[0].request
      ? signed.records[0].request.environmentId
      : undefined;
  const source =
    (copiedRecords.length > 0 || (allowQuotes && copied?.quote) ? copied?.source : undefined) ??
    (threads.records[0]
      ? { environmentId: threads.records[0].environmentId }
      : signed.records.length > 0
        ? { environmentId: quoteSourceEnv ?? EnvironmentId.make("external") }
        : null);
  if (source === null) return { text: baseText, context: null };
  const pastedIds = new Set<string>(
    collectComposerContextReferences(threads.text).map((occurrence) => occurrence.contextId),
  );
  const records = new Map<string, ComposerContextRecord>();
  for (const record of [...copiedRecords, ...threads.records, ...signed.records]) {
    if (
      record.kind === "preview-annotation" &&
      !("payload" in record) &&
      pastedIds.has(record.contextId) &&
      record.screenshotContextId
    ) {
      pastedIds.add(record.screenshotContextId);
    }
    records.set(record.contextId, record);
  }
  const filteredRecords = [...records.values()].filter((record) => pastedIds.has(record.contextId));
  if (filteredRecords.length === 0) return { text: baseText, context: null };
  const context: ComposerContextClipboardFragment = {
    version: 1,
    source,
    records: filteredRecords,
  };
  return { text: baseText, context };
}

export type PastedComposerClipboard = ReturnType<typeof readPastedComposerClipboard>;

export function importPastedComposerText(
  { text: pastedText, context: fragment }: PastedComposerClipboard,
  importContextFragment?: (
    fragment: ComposerContextClipboardFragment,
  ) => ReadonlyMap<string, string>,
): string {
  const rewrittenIds =
    fragment && fragment.records.length > 0 ? importContextFragment?.(fragment) : null;
  if (!rewrittenIds || rewrittenIds.size === 0) return pastedText;
  const nextId = (contextId: string) => {
    const id = rewrittenIds.get(contextId);
    return id ? ComposerContextId.make(id) : undefined;
  };
  const text = replaceComposerContextReferences(pastedText, (occurrence) => {
    const contextId = nextId(occurrence.contextId);
    return contextId
      ? formatComposerContextReference({
          ...occurrence,
          contextId,
          kind: occurrence.kind === "element" ? "preview-annotation" : occurrence.kind,
        })
      : occurrence.source;
  });
  // A thread the import refused, on a machine this agent cannot read, stays the link it was.
  return threadLinkContextReferences(text, fragment?.records ?? [], threadTitle, (record) =>
    nextId(record.contextId),
  ).text;
}
