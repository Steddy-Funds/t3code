import {
  highestDocumentCommentOffset,
  mailDocumentFile,
  mailDocumentsOf,
  splitLongDocument,
  VERY_LONG_DOCUMENT_CHARS,
} from "@t3tools/client-runtime/state/mailDocuments";
import {
  linkedMailFile,
  linkedMailFileHash,
  linkMailFiles,
  mailFileShows,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { mailTextSourceKey } from "@t3tools/client-runtime/state/mailTextComments";
import {
  isMarkdownDocumentName,
  MAIL_DOCUMENT_MAX_BYTES,
  mailCardOf,
  type EnvironmentId,
  type MailFileView,
  type MailId,
} from "@t3tools/contracts";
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
import type { MarkdownImageRenderer } from "../../../native/SelectableMarkdownText";
import { useAssetUrlState, useRefreshAssetUrl } from "../../../state/assets";
import { ThreadMarkdownImageView } from "../../threads/ThreadMarkdownImage";
import { useOptionalMailCards } from "../cards/MailCardsContext";
import { isMailCardHref, parseMailCardHref, stripUnknownCardLinks } from "../cards/mailCardsLogic";
import { rewriteDocumentLinkLabels } from "../mailCommentBlocks";
import { MailDownloadRow, MailInlinePicture } from "../MailPictures";
import { useMailPins } from "../MailPins";
import { MailCommentableMarkdown, useOptionalMailTextComments } from "../MailTextComments";

const MAX_CACHED_DOCUMENTS = 64;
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

export interface MailDocumentBodyProps {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly machine: string;
  readonly message: AgentMailMessage;
  readonly fileName: string;
  readonly allowPlainText?: boolean | undefined;
  readonly onOpenDocument?: ((file: string, hash?: string | null) => void) | undefined;
  readonly onOpenPicture?: ((seq: number, file: string) => void) | undefined;
  readonly onScrollToToc?: (() => void) | undefined;
}

export function MailDocumentBody(props: MailDocumentBodyProps) {
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const file = mailDocumentFile(props.message, props.fileName);
  const canRenderText =
    file === undefined ||
    (file.bytes <= MAIL_DOCUMENT_MAX_BYTES &&
      mailFileShows(file) === "download" &&
      (isMarkdownDocumentName(file.name) || props.allowPlainText === true));
  if (file !== undefined && !canRenderText) {
    return (
      <>
        {mailFileShows(file) !== "download" ? (
          <MailInlinePicture
            message={props.message}
            file={file}
            onOpenPicture={props.onOpenPicture}
          />
        ) : (
          <MailDownloadRow file={file} onPreview={setPreview} />
        )}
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
  const gt = useGT();
  const {
    environmentId,
    mailId,
    machine,
    message,
    file,
    onOpenDocument,
    onOpenPicture,
    onScrollToToc,
  } = props;
  const { open } = useMailPins();
  const openPicture = onOpenPicture ?? open;
  const cards = useOptionalMailCards();
  const textComments = useOptionalMailTextComments();
  const messages = textComments?.messages ?? [message];
  const comments = textComments?.comments ?? [];
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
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
  const [expanded, setExpanded] = useState(false);

  const hasLoaded = cacheKey !== null && loaded !== null && loaded.key === cacheKey;
  const hasFreshOverride =
    overrideUrl !== null && overrideUrl.key === cacheKey && overrideUrl.nonce === retryNonce;
  const resolvedUrl = hasFreshOverride
    ? overrideUrl.url
    : urlState._tag === "Success"
      ? urlState.url
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the opened Markdown document's bytes over HTTP on demand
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

  const failed =
    file !== undefined &&
    file.state === "here" &&
    !hasLoaded &&
    !refreshingUrl &&
    (fetchFailedKey === cacheKey || (!hasFreshOverride && urlState._tag === "Failure"));
  const isUnavailable = file === undefined || file.state !== "here" || failed;
  const sourceKey = mailTextSourceKey({ seq: message.seq, file: props.fileName });
  const reportSourceUnavailable = textComments?.reportSourceUnavailable;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies text comments when a document cannot load so strip taps fall back to editing
  useEffect(() => {
    if (!reportSourceUnavailable) return;
    reportSourceUnavailable(sourceKey, isUnavailable);
    return () => reportSourceUnavailable(sourceKey, false);
  }, [isUnavailable, reportSourceUnavailable, sourceKey]);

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
        accessibilityState={{ busy: true }}
        accessibilityLabel={gt`Loading document`}
        className="items-center justify-center py-8"
      >
        <AppActivityIndicator />
      </View>
    );
  }

  const minCommentOffset = highestDocumentCommentOffset(messages, comments, message.seq, file.name);
  const split = expanded
    ? { shown: loaded.text, truncated: false }
    : splitLongDocument(loaded.text, VERY_LONG_DOCUMENT_CHARS, minCommentOffset);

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
  const documents = mailDocumentsOf(message);
  const inDocuments = documents.some((entry) => entry.file === file.name);
  const linked = linkMailFiles(
    sanitized,
    message.files,
    inDocuments && onOpenDocument !== undefined ? file.name : undefined,
  );
  const markdown = rewriteDocumentLinkLabels(linked.text, message);

  const fileForHref = (href: string) => {
    const parsed = parseComposerContextHref(href);
    return parsed === null
      ? { parsed: null, linkedFile: undefined }
      : { parsed, linkedFile: linkedMailFile(message.files, parsed) };
  };

  const openFileLink = (href: string) => {
    const cardId = parseMailCardHref(href);
    if (cardId !== null && cards !== null && mailCardOf(message.cards, cardId) !== undefined) {
      cards.openPreview(message.seq, cardId);
      return;
    }
    if (isMailCardHref(href)) return;
    const { parsed, linkedFile } = fileForHref(href);
    if (linkedFile === undefined) {
      void tryOpenWebLink(href, "markdown-link");
      return;
    }
    const targetDocument = documents.find((entry) => entry.file === linkedFile.name);
    if (targetDocument !== undefined) {
      if (onOpenDocument !== undefined) {
        const hash = parsed ? linkedMailFileHash(linked.hashes, parsed) : null;
        onOpenDocument(targetDocument.file, hash);
      }
      return;
    }
    if (linkedFile.state !== "here") return;
    if (mailFileShows(linkedFile) !== "download") {
      openPicture(message.seq, linkedFile.name);
      return;
    }
    setPreview({
      kind: linkedFile.mimeType === "application/pdf" ? "pdf" : "document",
      name: linkedFile.name,
      mimeType: linkedFile.mimeType,
      environmentId,
      resource: {
        _tag: "mail-file",
        mailId,
        sha256: linkedFile.sha256,
        disposition: "attachment",
      },
    });
  };

  const renderImage: MarkdownImageRenderer = (image) => {
    const { linkedFile } = fileForHref(image.href);
    if (linkedFile !== undefined) {
      return mailFileShows(linkedFile) !== "download" ? (
        <MailInlinePicture message={message} file={linkedFile} onOpenPicture={openPicture} />
      ) : (
        <MailDownloadRow file={linkedFile} onPreview={setPreview} />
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
    <View>
      <MailCommentableMarkdown
        seq={message.seq}
        file={file.name}
        message={message}
        hasDocumentOpener={onOpenDocument !== undefined}
        markdown={markdown}
        onLinkPress={openFileLink}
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
          const { linkedFile } = fileForHref(href);
          if (linkedFile === undefined) return undefined;
          const targetDocument = documents.find((entry) => entry.file === linkedFile.name);
          return {
            title: targetDocument?.title ?? linkedFile.caption ?? linkedFile.name,
            actions: [
              {
                id: "open-mail-file",
                title: gt`Open`,
                disabled:
                  targetDocument !== undefined
                    ? onOpenDocument === undefined
                    : linkedFile.state !== "here",
              },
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
          if (actionId === "open-mail-file") openFileLink(href);
        }}
        onHashNotFound={onScrollToToc}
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
      className="flex-row items-center gap-2.5 rounded-xl border border-border bg-subtle/40 px-3.5 py-3"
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
      className="flex-row flex-wrap items-center justify-between gap-2.5 rounded-xl border border-danger-border bg-danger/10 px-3.5 py-2.5"
    >
      <View className="min-w-36 flex-1 flex-row items-center gap-2">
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
    <View className="mt-4 flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-subtle/40 px-3.5 py-2.5">
      <Text textRole="footnote" className="min-w-36 flex-1 text-foreground-muted">
        <T>Showing the first part of a long document.</T>
      </Text>
      <Button label={gt`Show the rest`} size="compact" tone="secondary" onPress={props.onExpand} />
    </View>
  );
}
