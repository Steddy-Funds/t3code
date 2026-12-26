import {
  linkedMailFile,
  linkedMailFileHash,
  linkMailFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  isMarkdownDocumentName,
  MAIL_DOCUMENT_MAX_BYTES,
  mailCardOf,
  type MailFileView,
  type MailId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { T, useGT } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { FilePreviewModal, type FilePreviewSource } from "../../../components/ui/FilePreviewModal";
import { tryOpenWebLink } from "../../../lib/openExternalUrl";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
} from "../../../native/SelectableMarkdownText";
import { useAssetUrlState, useRefreshAssetUrl } from "../../../state/assets";
import { useMarkdownPreviewStyles } from "../../files/FileMarkdownPreview";
import { ThreadMarkdownImageView } from "../../threads/ThreadMarkdownImage";
import { useOptionalMailCards } from "../cards/MailCardsContext";
import { isMailCardHref, parseMailCardHref, stripUnknownCardLinks } from "../cards/mailCardsLogic";
import { MailDownloadRow, MailInlinePicture } from "../MailPictures";
import { useMailPins } from "../MailPins";

const VERY_LONG_DOCUMENT_CHARS = 80_000;
const LONG_DOCUMENT_LOOKAHEAD_CHARS = 16_000;
const MAX_CACHED_DOCUMENTS = 64;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const documentTextCache = new Map<string, string>();

function cacheDocumentText(key: string, text: string) {
  if (documentTextCache.has(key)) documentTextCache.delete(key);
  documentTextCache.set(key, text);
  if (documentTextCache.size > MAX_CACHED_DOCUMENTS) {
    const oldest = documentTextCache.keys().next().value;
    if (oldest !== undefined) documentTextCache.delete(oldest);
  }
}

export function clearMailDocumentTextCache() {
  documentTextCache.clear();
}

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

function splitLongDocument(
  markdown: string,
  maxChars = VERY_LONG_DOCUMENT_CHARS,
): { readonly shown: string; readonly truncated: boolean } {
  if (markdown.length <= maxChars) return { shown: markdown, truncated: false };
  let openFence: { readonly marker: "`" | "~"; readonly length: number } | null = null;
  let offset = 0;
  let bestBeforeTarget = -1;
  let firstAfterTarget = -1;
  const minUsefulSplit = Math.floor(maxChars * 0.5);
  const maxLookahead = maxChars + LONG_DOCUMENT_LOOKAHEAD_CHARS;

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
        if (offset <= maxChars) {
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
    const nextNewline = markdown.indexOf("\n", maxChars);
    cut =
      nextNewline !== -1 && nextNewline <= maxLookahead
        ? nextNewline
        : safeSliceEnd(markdown, maxChars);
  }
  if (cut >= markdown.length || markdown.slice(cut).trim() === "") {
    return { shown: markdown, truncated: false };
  }
  return { shown: markdown.slice(0, cut).trimEnd(), truncated: true };
}

export interface MailDocumentBodyProps {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly machine: string;
  readonly message: AgentMailMessage;
  readonly fileName: string;
  readonly allowPlainText?: boolean | undefined;
  readonly onOpenDocument?: ((file: string, hash?: string | null) => void) | undefined;
  readonly onScrollToToc?: (() => void) | undefined;
  readonly onOpenPicture?: ((seq: number, file: string) => void) | undefined;
}

export function MailDocumentBody(props: MailDocumentBodyProps) {
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const file = props.message.files.find(({ name }) => name === props.fileName);

  if (
    file !== undefined &&
    ((!props.allowPlainText && !isMarkdownDocumentName(file.name)) ||
      mailFileShows(file) !== "download" ||
      file.bytes > MAIL_DOCUMENT_MAX_BYTES)
  ) {
    return mailFileShows(file) !== "download" ? (
      <MailInlinePicture message={props.message} file={file} onOpen={props.onOpenPicture} />
    ) : (
      <>
        <MailDownloadRow file={file} onPreview={setPreview} />
        <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
      </>
    );
  }

  return (
    <MailDocumentContent
      key={`${props.message.id}:${props.fileName}:${file?.sha256 ?? ""}`}
      {...props}
      file={file}
    />
  );
}

function MailDocumentContent(
  props: MailDocumentBodyProps & { readonly file: MailFileView | undefined },
) {
  const { environmentId, mailId, machine, message, file, onOpenDocument, onOpenPicture } = props;
  const gt = useGT();
  const { open } = useMailPins();
  const cards = useOptionalMailCards();
  const styles = useMarkdownPreviewStyles();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const [expanded, setExpanded] = useState(false);

  const resource =
    file !== undefined && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const cacheKey =
    file !== undefined && file.state === "here"
      ? `${environmentId}:${mailId}:${file.sha256}`
      : null;
  const urlState = useAssetUrlState(environmentId, resource);
  const refreshUrl = useRefreshAssetUrl(environmentId, resource);

  const initialText = cacheKey === null ? undefined : documentTextCache.get(cacheKey);
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly text: string } | null>(
    cacheKey !== null && initialText !== undefined ? { key: cacheKey, text: initialText } : null,
  );
  const [fetchFailedKey, setFetchFailedKey] = useState<string | null>(null);
  const [refreshingUrl, setRefreshingUrl] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [overrideUrl, setOverrideUrl] = useState<{
    readonly key: string;
    readonly nonce: number;
    readonly url: string;
  } | null>(null);

  const hasLoaded = cacheKey !== null && loaded !== null && loaded.key === cacheKey;
  const hasFreshOverride =
    overrideUrl !== null && overrideUrl.key === cacheKey && overrideUrl.nonce === retryNonce;
  const resolvedUrl = hasFreshOverride
    ? overrideUrl.url
    : urlState._tag === "Success"
      ? urlState.url
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the opened document's bytes over HTTP on demand
  useEffect(() => {
    if (cacheKey === null || resolvedUrl === null || hasLoaded || refreshingUrl) return;
    const controller = new AbortController();
    void fetch(resolvedUrl, { signal: controller.signal })
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error("http"))))
      .then((text) => {
        if (controller.signal.aborted) return;
        cacheDocumentText(cacheKey, text);
        setFetchFailedKey(null);
        setLoaded({ key: cacheKey, text });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setFetchFailedKey(cacheKey);
      });
    return () => controller.abort();
  }, [cacheKey, hasLoaded, refreshingUrl, resolvedUrl]);

  const retry = () => {
    if (cacheKey === null) return;
    documentTextCache.delete(cacheKey);
    setFetchFailedKey(null);
    setLoaded(null);
    setRefreshingUrl(true);
    const nextNonce = retryNonce + 1;
    setRetryNonce(nextNonce);
    void refreshUrl().then(
      (freshUrl) => {
        setRefreshingUrl(false);
        if (freshUrl !== null) {
          setOverrideUrl({ key: cacheKey, nonce: nextNonce, url: freshUrl });
        } else {
          setFetchFailedKey(cacheKey);
        }
      },
      () => {
        setRefreshingUrl(false);
        setFetchFailedKey(cacheKey);
      },
    );
  };

  if (file === undefined || file.state === "failed") {
    return (
      <DocumentErrorCard>
        <T>This document didn't arrive.</T>
      </DocumentErrorCard>
    );
  }

  if (file.state === "arriving") {
    return (
      <DocumentStatusCard>
        <T>This document is still arriving.</T>
      </DocumentStatusCard>
    );
  }

  if (file.state === "left_with_sender") {
    return (
      <DocumentStatusCard icon="exclamationmark.circle">
        {gt`Still on ${{ machine }}: no room here`}
      </DocumentStatusCard>
    );
  }

  const failed =
    !hasLoaded &&
    !refreshingUrl &&
    (fetchFailedKey === cacheKey || (!hasFreshOverride && urlState._tag === "Failure"));
  if (failed) {
    return (
      <DocumentErrorCard
        action={<Button label={gt`Try again`} size="compact" tone="secondary" onPress={retry} />}
      >
        <T>This document couldn't be loaded.</T>
      </DocumentErrorCard>
    );
  }

  if (!hasLoaded || loaded === null) {
    return (
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={gt`Loading document`}
        className="items-center justify-center py-8"
      >
        <AppActivityIndicator />
      </View>
    );
  }

  const split = expanded
    ? { shown: loaded.text, truncated: false }
    : splitLongDocument(loaded.text);

  if (!isMarkdownDocumentName(file.name)) {
    return (
      <View className="gap-3">
        <Text
          selectable
          textRole="footnote"
          className="text-foreground"
          style={{ writingDirection: markdownProseDirection(split.shown) }}
        >
          {split.shown}
        </Text>
        {split.truncated ? <TruncatedDocumentBar onExpand={() => setExpanded(true)} /> : null}
      </View>
    );
  }

  const sanitized = stripUnknownCardLinks(split.shown, cards === null ? undefined : message.cards);
  const inDocuments = (message.documents ?? []).some((entry) => entry.file === file.name);
  const linked = linkMailFiles(
    sanitized,
    message.files,
    inDocuments && onOpenDocument !== undefined ? file.name : undefined,
  );
  const openPicture = onOpenPicture ?? open;

  const fileForHref = (href: string) => {
    const parsed = parseComposerContextHref(href);
    return parsed === null
      ? { file: undefined, hash: null }
      : {
          file: linkedMailFile(message.files, parsed),
          hash: linkedMailFileHash(linked.hashes, parsed),
        };
  };

  const handleLinkPress = (href: string) => {
    const cardId = parseMailCardHref(href);
    if (cardId !== null && cards !== null && mailCardOf(message.cards, cardId) !== undefined) {
      cards.openPreview(message.seq, cardId);
      return;
    }
    if (isMailCardHref(href)) return;
    const { file: referenced, hash } = fileForHref(href);
    if (referenced === undefined) {
      void tryOpenWebLink(href, "markdown-link");
      return;
    }
    if (
      onOpenDocument !== undefined &&
      (message.documents ?? []).some((entry) => entry.file === referenced.name)
    ) {
      onOpenDocument(referenced.name, hash);
      return;
    }
    if (referenced.state !== "here") return;
    if (mailFileShows(referenced) !== "download") {
      openPicture(message.seq, referenced.name);
      return;
    }
    setPreview({
      kind: referenced.mimeType === "application/pdf" ? "pdf" : "document",
      name: referenced.name,
      mimeType: referenced.mimeType,
      environmentId,
      resource: {
        _tag: "mail-file",
        mailId,
        sha256: referenced.sha256,
        disposition: "attachment",
      },
    });
  };

  const renderImage: MarkdownImageRenderer = (image) => {
    const { file: referenced } = fileForHref(image.href);
    if (referenced !== undefined) {
      return mailFileShows(referenced) !== "download" ? (
        <MailInlinePicture message={message} file={referenced} onOpen={openPicture} />
      ) : (
        <MailDownloadRow file={referenced} onPreview={setPreview} />
      );
    }
    return (
      <ThreadMarkdownImageView
        uri={image.href}
        sourceKey={image.href}
        unavailable={false}
        alt={image.alt}
        onPressPreview={setPreview}
      />
    );
  };

  return (
    <View className="gap-3">
      <SelectableMarkdownText
        markdown={linked.text}
        textStyle={styles.nativeTextStyle}
        writingDirection={markdownProseDirection(linked.text)}
        onLinkPress={handleLinkPress}
        renderImage={renderImage}
        fileContextMenu={(href) => {
          const cardId = parseMailCardHref(href);
          if (cardId !== null && cards !== null) {
            const card = mailCardOf(message.cards, cardId);
            if (card !== undefined) {
              return {
                title: card.title,
                actions: [
                  { id: "open-mail-card-preview", title: gt`Preview` },
                  { id: "open-mail-card-full", title: gt`Open` },
                ],
              };
            }
          }
          const { file: referenced } = fileForHref(href);
          if (referenced === undefined) return undefined;
          return {
            title: referenced.caption ?? referenced.name,
            actions: [
              { id: "open-mail-file", title: gt`Open`, disabled: referenced.state !== "here" },
            ],
          };
        }}
        onFileContextMenuAction={(href, actionId) => {
          const cardId = parseMailCardHref(href);
          if (
            cardId !== null &&
            cards !== null &&
            mailCardOf(message.cards, cardId) !== undefined
          ) {
            if (actionId === "open-mail-card-preview") cards.openPreview(message.seq, cardId);
            else if (actionId === "open-mail-card-full") cards.openFull(message.seq, cardId);
            return;
          }
          if (actionId === "open-mail-file") handleLinkPress(href);
        }}
      />
      {split.truncated ? <TruncatedDocumentBar onExpand={() => setExpanded(true)} /> : null}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}

function DocumentStatusCard(props: {
  readonly icon?: "exclamationmark.circle";
  readonly children: ReactNode;
}) {
  return (
    <View
      accessibilityLiveRegion="polite"
      className="flex-row items-center gap-2.5 rounded-xl border border-border bg-subtle px-3.5 py-3"
    >
      {props.icon ? (
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name={props.icon} size={15} tintColorClassName="accent-icon-muted" />
        </View>
      ) : null}
      <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
        {props.children}
      </Text>
    </View>
  );
}

function DocumentErrorCard(props: { readonly action?: ReactNode; readonly children: ReactNode }) {
  return (
    <View
      accessibilityRole="alert"
      className="flex-row flex-wrap items-center justify-between gap-3 rounded-xl border border-danger-border bg-danger px-3.5 py-3"
    >
      <View className="min-w-0 flex-1 flex-row items-center gap-2">
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView
            name="exclamationmark.circle"
            size={16}
            tintColorClassName="accent-danger-foreground"
          />
        </View>
        <Text textRole="footnote" className="min-w-0 flex-1 text-foreground">
          {props.children}
        </Text>
      </View>
      {props.action ?? null}
    </View>
  );
}

function TruncatedDocumentBar(props: { readonly onExpand: () => void }) {
  const gt = useGT();
  return (
    <View className="flex-row flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-subtle px-3.5 py-2.5">
      <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
        <T>Showing the first part of a long document.</T>
      </Text>
      <Button label={gt`Show the rest`} size="compact" tone="secondary" onPress={props.onExpand} />
    </View>
  );
}
