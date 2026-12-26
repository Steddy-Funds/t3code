import {
  adjacentMailDocuments,
  highestDocumentCommentOffset,
  type MailDocumentCommentCount,
  mailDocumentCommentCounts,
  mailDocumentFile,
  mailDocumentsOf,
  resolveActiveDocumentIndex,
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
import {
  type EnvironmentId,
  isMarkdownDocumentName,
  MAIL_DOCUMENT_MAX_BYTES,
  mailCardOf,
  type MailFileView,
  type MailId,
} from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ListIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import ChatMarkdown, { type ChatMarkdownContextReference } from "../../ChatMarkdown";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { MailCardLink } from "../cards/MailCardPreview";
import { useOptionalMailCards } from "../cards/MailCardsContext";
import { MailFileLink, MailInlinePicture } from "../MailPictures";
import { MailCommentableText, useMailTextComments } from "../MailTextComments";
import { findDocumentHeadingByHash } from "./mailDocuments.logic";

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

interface MailDocumentsProps {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly machine: string;
}

export function MailDocuments(props: MailDocumentsProps) {
  const { message } = props;
  const documents = mailDocumentsOf(message);
  const { messages, comments, selectedDocuments, documentScrollRequest, selectDocument } =
    useMailTextComments();
  const selectedFile = selectedDocuments.get(message.seq) ?? null;
  const [menuOpen, setMenuOpen] = useState(false);
  const tocRef = useRef<HTMLElement>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement>(null);
  const handledScrollNonceRef = useRef(0);
  const menuId = useId();
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the document Contents bar into view on imperative link or pager requests
  useEffect(() => {
    if (
      documentScrollRequest === null ||
      documentScrollRequest.seq !== message.seq ||
      documentScrollRequest.hash !== null ||
      documentScrollRequest.nonce === handledScrollNonceRef.current
    ) {
      return;
    }
    handledScrollNonceRef.current = documentScrollRequest.nonce;
    tocRef.current?.scrollIntoView({ block: "nearest" });
  }, [documentScrollRequest, message.seq]);

  if (documents.length === 0) return null;

  const activeIndex = resolveActiveDocumentIndex(documents, selectedFile);
  const activeDocument = documents[activeIndex];
  if (activeDocument === undefined) return null;

  const commentCounts = mailDocumentCommentCounts(messages, comments, message.seq);
  const { previous, next } = adjacentMailDocuments(documents, activeIndex);
  const gridColsClass =
    documents.length === 1 ? "grid-cols-1" : documents.length === 2 ? "grid-cols-2" : "grid-cols-3";

  const openDocument = (file: string, scrollToTop: boolean, hash?: string | null) => {
    selectDocument(
      message.seq,
      file,
      scrollToTop || hash ? { scroll: scrollToTop, hash } : undefined,
    );
    setMenuOpen(false);
  };

  return (
    <div className="@container/mail-docs mt-4" data-mail-documents="">
      <nav
        ref={tocRef}
        aria-label={gt`Contents`}
        onKeyDown={(event) => {
          if (event.key === "Escape" && menuOpen) {
            event.preventDefault();
            setMenuOpen(false);
            switcherTriggerRef.current?.focus();
          }
        }}
      >
        <div className="hidden flex-col gap-2 rounded-xl border border-border bg-card/50 p-2.5 @min-[30rem]/mail-docs:flex">
          <div className="flex items-center justify-between px-1 text-2xs font-semibold text-muted-foreground">
            <span>
              <T>Contents</T>
            </span>
          </div>
          <ol className={cn("grid gap-1.5", gridColsClass)}>
            {documents.map((document, index) => (
              <li key={document.file} className="min-w-0">
                <ContentsItem
                  index={index}
                  title={document.title}
                  active={index === activeIndex}
                  counts={commentCounts.get(document.file)}
                  onSelect={() => openDocument(document.file, false)}
                />
              </li>
            ))}
          </ol>
        </div>

        <div className="flex flex-col @min-[30rem]/mail-docs:hidden">
          {documents.length === 1 ? (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-card/50 px-3 py-2 text-xs font-medium text-foreground">
              <ListIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate" dir={textDirection(activeDocument.title)}>
                {`1. ${activeDocument.title}`}
              </span>
              <DocumentCommentBadge counts={commentCounts.get(activeDocument.file)} />
            </div>
          ) : (
            <>
              <button
                ref={switcherTriggerRef}
                type="button"
                aria-expanded={menuOpen}
                aria-controls={menuId}
                data-mail-documents-switcher=""
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border bg-card/50 px-3 py-2 text-start text-xs text-foreground outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => setMenuOpen((open) => !open)}
              >
                <span className="flex min-w-0 items-center gap-2 font-medium">
                  <ListIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="truncate" dir={textDirection(activeDocument.title)}>
                    {`${activeIndex + 1}. ${activeDocument.title}`}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
                  {`${activeIndex + 1} / ${documents.length}`}
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 transition-transform motion-reduce:transition-none",
                      menuOpen && "rotate-180",
                    )}
                  />
                </span>
              </button>
              {menuOpen ? (
                <ol
                  id={menuId}
                  data-mail-documents-switcher-list=""
                  className="mt-1.5 flex flex-col gap-0.5 rounded-lg border border-border bg-popover p-1.5"
                >
                  {documents.map((document, index) => (
                    <li key={document.file} className="min-w-0">
                      <ContentsItem
                        index={index}
                        title={document.title}
                        active={index === activeIndex}
                        counts={commentCounts.get(document.file)}
                        compact
                        onSelect={() => openDocument(document.file, false)}
                      />
                    </li>
                  ))}
                </ol>
              ) : null}
            </>
          )}
        </div>
      </nav>

      <div className="mt-4">
        <MailDocumentBody
          {...props}
          fileName={activeDocument.file}
          onOpenDocument={(file, hash) => openDocument(file, true, hash)}
        />
      </div>

      {documents.length > 1 ? (
        <div
          data-mail-documents-pager=""
          className="mt-6 flex items-center justify-between gap-3 border-t border-border pt-3"
        >
          {previous !== null ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-w-0 max-w-[48%]"
              onClick={() => openDocument(previous.document.file, true)}
            >
              <ChevronLeftIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="truncate" dir={textDirection(previous.document.title)}>
                {`${previous.index + 1}. ${previous.document.title}`}
              </span>
            </Button>
          ) : null}
          {next !== null ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ms-auto min-w-0 max-w-[48%]"
              onClick={() => openDocument(next.document.file, true)}
            >
              <span className="truncate" dir={textDirection(next.document.title)}>
                {`${next.index + 1}. ${next.document.title}`}
              </span>
              <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ContentsItem({
  index,
  title,
  active,
  counts,
  compact = false,
  onSelect,
}: {
  readonly index: number;
  readonly title: string;
  readonly active: boolean;
  readonly counts: MailDocumentCommentCount | undefined;
  readonly compact?: boolean;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-start text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        compact ? "h-7" : "h-8",
        active
          ? "border-primary/35 bg-primary/14 font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
      )}
    >
      <span
        className={cn(
          "min-w-3.5 shrink-0 text-2xs tabular-nums",
          active ? "text-primary" : "text-muted-foreground/75",
        )}
      >
        {index + 1}
      </span>
      <span className="min-w-0 flex-1 truncate" dir={textDirection(title)}>
        {title}
      </span>
      <DocumentCommentBadge counts={counts} />
    </button>
  );
}

function DocumentCommentBadge({
  counts,
}: {
  readonly counts: MailDocumentCommentCount | undefined;
}) {
  const gt = useGT();
  if (counts === undefined) return null;
  const total = counts.waiting + counts.sent;
  if (total === 0) return null;
  const label = gt`${plural({ count: total }, { one: part`${{ count: total }} comment`, other: part`${{ count: total }} comments` })}`;
  return (
    <span
      role="img"
      aria-label={label}
      data-citation-exclude="true"
      data-mail-document-comments={counts.waiting > 0 ? "waiting" : "sent"}
      className={cn(
        "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs font-semibold tabular-nums",
        counts.waiting > 0 ? "bg-primary/20 text-primary" : "bg-muted text-muted-foreground",
      )}
    >
      {total}
    </span>
  );
}

interface MailDocumentBodyProps extends MailDocumentsProps {
  readonly fileName: string;
  readonly allowPlainText?: boolean | undefined;
  readonly onOpenDocument?: (file: string, hash?: string | null) => void;
}

export function MailDocumentBody(props: MailDocumentBodyProps) {
  const file = mailDocumentFile(props.message, props.fileName);
  if (
    file !== undefined &&
    ((!props.allowPlainText && !isMarkdownDocumentName(file.name)) ||
      mailFileShows(file) !== "download" ||
      file.bytes > MAIL_DOCUMENT_MAX_BYTES)
  ) {
    return mailFileShows(file) !== "download" ? (
      <MailInlinePicture message={props.message} file={file} />
    ) : (
      <MailFileLink message={props.message} file={file} label={file.name} />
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

function MailDocumentContent({
  environmentId,
  mailId,
  message,
  file,
  machine,
  onOpenDocument,
}: MailDocumentBodyProps & { readonly file: MailFileView | undefined }) {
  const gt = useGT();
  const cardsContext = useOptionalMailCards();
  const { messages, comments, documentScrollRequest } = useMailTextComments();
  const contentRef = useRef<HTMLDivElement>(null);
  const handledHashNonceRef = useRef(0);
  const resource =
    file !== undefined && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const cacheKey =
    file !== undefined && file.state === "here"
      ? `${environmentId}:${mailId}:${file.sha256}`
      : null;
  const urlState = useAssetUrlState(environmentId, resource);
  const refreshUrl = useAssetUrlRefresh(environmentId, resource);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the target heading into view once the opened document finishes loading
  useEffect(() => {
    if (
      !hasLoaded ||
      file === undefined ||
      documentScrollRequest === null ||
      documentScrollRequest.seq !== message.seq ||
      documentScrollRequest.file !== file.name ||
      documentScrollRequest.hash === null ||
      documentScrollRequest.nonce === handledHashNonceRef.current
    ) {
      return;
    }
    const container = contentRef.current;
    if (!container) return;
    handledHashNonceRef.current = documentScrollRequest.nonce;
    const heading = findDocumentHeadingByHash(container, documentScrollRequest.hash);
    if (heading !== null) {
      heading.scrollIntoView({ block: "start" });
    } else {
      container.closest("[data-mail-documents]")?.querySelector("nav")?.scrollIntoView({
        block: "nearest",
      });
    }
  }, [documentScrollRequest, file, hasLoaded, message.seq]);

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
      <div
        role="status"
        data-mail-document-state="arriving"
        className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/30 px-3.5 py-3 text-xs text-muted-foreground"
      >
        <T>This document is still arriving.</T>
      </div>
    );
  }

  if (file.state === "left_with_sender") {
    return (
      <div
        role="status"
        data-mail-document-state="left_with_sender"
        className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/30 px-3.5 py-3 text-xs text-muted-foreground"
      >
        <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{gt`Still on ${{ machine }}: no room here`}</span>
      </div>
    );
  }

  const failed =
    !hasLoaded &&
    !refreshingUrl &&
    (fetchFailedKey === cacheKey || (!hasFreshOverride && urlState._tag === "Failure"));
  if (failed) {
    return (
      <DocumentErrorCard
        action={
          <Button type="button" size="xs" variant="outline" onClick={retry}>
            <T>Try again</T>
          </Button>
        }
      >
        <T>This document couldn't be loaded.</T>
      </DocumentErrorCard>
    );
  }

  if (!hasLoaded || loaded === null) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={gt`Loading document`}
        data-mail-document-state="loading"
        className="flex flex-col gap-2.5 py-1"
      >
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-2/3" />
      </div>
    );
  }

  const minCommentOffset = highestDocumentCommentOffset(messages, comments, message.seq, file.name);
  const split = expanded
    ? { shown: loaded.text, truncated: false }
    : splitLongDocument(loaded.text, VERY_LONG_DOCUMENT_CHARS, minCommentOffset);
  const inDocuments = mailDocumentsOf(message).some((entry) => entry.file === file.name);
  const linked = linkMailFiles(
    split.shown,
    message.files,
    inDocuments && onOpenDocument !== undefined ? file.name : undefined,
  );

  const showCard = ({ id, children }: { readonly id: string; readonly children: ReactNode }) => {
    if (cardsContext === null) return null;
    const card = mailCardOf(message.cards, id);
    if (card === undefined) return null;
    return (
      <MailCardLink message={message} cardId={id} card={card}>
        {children}
      </MailCardLink>
    );
  };

  return (
    <div ref={contentRef} data-mail-document-state="ready">
      <MailCommentableText seq={message.seq} file={file.name}>
        <ChatMarkdown
          text={linked.text}
          cwd={undefined}
          environmentId={environmentId}
          renderContextReference={mailFileRenderer(message, onOpenDocument, linked.hashes)}
          renderCardLink={showCard}
        />
      </MailCommentableText>
      {split.truncated ? (
        <div
          data-mail-document-truncated=""
          className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3.5 py-2 text-xs text-muted-foreground"
        >
          <span>
            <T>Showing the first part of a long document.</T>
          </span>
          <Button type="button" size="xs" variant="outline" onClick={() => setExpanded(true)}>
            <T>Show the rest</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function mailFileRenderer(
  message: AgentMailMessage,
  onOpenDocument?: (file: string, hash?: string | null) => void,
  hashes?: ReadonlyArray<string>,
) {
  return ({ kind, contextId, label, leading }: ChatMarkdownContextReference) => {
    const referenced = linkedMailFile(message.files, { kind, contextId });
    if (referenced === undefined) return label;
    const targetDocument = mailDocumentsOf(message).find((entry) => entry.file === referenced.name);
    if (targetDocument !== undefined) {
      const title = label === targetDocument.file ? targetDocument.title : label;
      if (!onOpenDocument) return title;
      const hash = linkedMailFileHash(hashes, { kind, contextId });
      return (
        <button
          type="button"
          className="cursor-pointer font-medium text-primary underline-offset-3 hover:underline"
          onClick={() => onOpenDocument(targetDocument.file, hash)}
        >
          {title}
        </button>
      );
    }
    return leading === undefined && mailFileShows(referenced) !== "download" ? (
      <MailInlinePicture message={message} file={referenced} />
    ) : (
      <MailFileLink message={message} file={referenced} label={label} />
    );
  };
}

function DocumentErrorCard({
  action,
  children,
}: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div
      role="alert"
      data-mail-document-state="failed"
      className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-foreground"
    >
      <span className="flex min-w-0 items-center gap-2">
        <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-destructive" />
        <span className="min-w-0">{children}</span>
      </span>
      {action ? <span className="shrink-0">{action}</span> : null}
    </div>
  );
}
