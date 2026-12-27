import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailCard,
  type MailFileView,
  type MailId,
} from "@t3tools/contracts";
import {
  clampHtmlRenderHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  type HtmlRenderCommentPart,
} from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react";
import { CircleAlertIcon, MessageCircleIcon, Trash2Icon } from "lucide-react";
import { type RefObject, useImperativeHandle, useState } from "react";

import { DiffCommentAnnotation } from "~/components/diffs/DiffCommentAnnotation";
import { useBoxWidth } from "~/hooks/useBoxWidth";
import { useFramedPage } from "~/hooks/useFramedPage";
import { useHtmlRenderStill } from "~/hooks/useHtmlRenderStill";
import { usePageAddress } from "~/hooks/usePageAddress";
import { cn, randomUUID } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../../files/BrowserDocumentFrame";
import { FramedPage } from "../../files/FramedPage";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { type MailCardOverlayActions, useMailCards } from "./MailCardsContext";
import { type HtmlComment, mailHtmlCommentsOn } from "./mailCards.logic";

const DEFAULT_HTML_CARD_HEIGHT = 420;
const revealComment = (editor: HTMLDivElement | null) =>
  editor?.scrollIntoView({ block: "nearest" });

export function MailCardHtmlView({
  message,
  cardId,
  card,
  fileName,
  onUnhandledEscape,
  actionsRef,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly fileName: string;
  readonly onUnhandledEscape?: (() => void) | undefined;
  readonly actionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
}) {
  const gt = useGT();
  const { mailRef, machine, messages, comments, canComment, saveHtmlComment, removeComments } =
    useMailCards();
  const file = message.files.find(({ name }) => name === fileName);
  const [draft, setDraft] = useState<{
    readonly id: string;
    readonly part?: string | undefined;
    readonly quote?: string | undefined;
    readonly text: string;
    readonly openedWith: string;
  } | null>(null);

  const htmlComments = mailHtmlCommentsOn(messages, comments, { seq: message.seq, card: cardId });

  const flushDraft = () => {
    if (draft === null) return;
    const trimmed = draft.text.trim();
    if (trimmed !== "" && trimmed !== draft.openedWith.trim()) {
      saveHtmlComment({
        id: draft.id,
        seq: message.seq,
        card: cardId,
        part: draft.part,
        quote: draft.quote,
        text: trimmed,
      });
    }
    setDraft(null);
  };

  useImperativeHandle(actionsRef, () => ({
    flush: flushDraft,
    dismissActive: () => {
      if (draft === null) return false;
      setDraft(null);
      return true;
    },
  }));

  const startComment = (part?: string, quote?: string) => {
    if (draft !== null) return false;
    if (comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`,
          description: gt`Send these first, then go on.`,
        }),
      );
      return false;
    }
    setDraft({ id: randomUUID(), part, quote, text: "", openedWith: "" });
    return true;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {file === undefined ? (
        <p role="alert" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
          <T>This page couldn't be loaded.</T>
        </p>
      ) : file.state !== "here" ? (
        <p role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
          {file.state === "arriving"
            ? gt`This page is still on its way.`
            : file.state === "failed"
              ? gt`This page didn't arrive.`
              : gt`Still on ${{ machine }}: no room here.`}
        </p>
      ) : (
        <HtmlCardFrame
          key={`${canComment ? "comment" : "read"} ${file.sha256}`}
          environmentId={mailRef.environmentId}
          mailId={mailRef.mailId}
          title={file.page?.title ?? card.title}
          file={file}
          onCommentPart={canComment ? ({ part, quote }) => startComment(part, quote) : undefined}
          onUnhandledEscape={onUnhandledEscape}
        />
      )}

      {htmlComments.sent.length > 0 || htmlComments.waiting.length > 0 ? (
        <div className="flex flex-col gap-2">
          {htmlComments.sent.map((comment) => (
            <HtmlCommentItem key={comment.id} comment={comment} sent />
          ))}
          {htmlComments.waiting.map((comment) =>
            draft?.id === comment.id ? (
              <div
                key={comment.id}
                className="overflow-hidden rounded-lg border border-border bg-card"
              >
                <QuotedPartContext part={draft.part} quote={draft.quote} />
                <DiffCommentAnnotation
                  kind="draft"
                  rangeLabel={draft.part ?? card.title}
                  text={draft.text}
                  onTextChange={(text) =>
                    setDraft({ ...draft, text: text.slice(0, MAIL_COMMENT_MAX_CHARS) })
                  }
                  placeholder={gt`Comment on this view…`}
                  submitLabel={gt`Save comment`}
                  shortcutHint=""
                  onCancel={() => setDraft(null)}
                  onComment={(text) => {
                    saveHtmlComment({
                      id: comment.id,
                      seq: message.seq,
                      card: cardId,
                      part: draft.part,
                      quote: draft.quote,
                      text,
                    });
                    setDraft(null);
                  }}
                />
              </div>
            ) : (
              <HtmlCommentItem
                key={comment.id}
                comment={comment}
                sent={false}
                onEdit={
                  canComment
                    ? () => {
                        flushDraft();
                        setDraft({
                          id: comment.id,
                          part: comment.on.part,
                          quote: comment.on.quote,
                          text: comment.text,
                          openedWith: comment.text,
                        });
                      }
                    : undefined
                }
                onRemove={canComment ? () => removeComments([comment.id]) : undefined}
              />
            ),
          )}
        </div>
      ) : null}

      {canComment && draft !== null && !htmlComments.waiting.some(({ id }) => id === draft.id) ? (
        <div
          ref={revealComment}
          className="overflow-hidden rounded-lg border border-border bg-card"
        >
          <QuotedPartContext part={draft.part} quote={draft.quote} />
          <DiffCommentAnnotation
            kind="draft"
            rangeLabel={draft.part ?? card.title}
            text={draft.text}
            onTextChange={(text) =>
              setDraft({ ...draft, text: text.slice(0, MAIL_COMMENT_MAX_CHARS) })
            }
            placeholder={
              draft.part !== undefined ? gt`Comment on this part…` : gt`Comment on this view…`
            }
            submitLabel={gt`Save comment`}
            shortcutHint=""
            onCancel={() => setDraft(null)}
            onComment={(text) => {
              saveHtmlComment({
                id: draft.id,
                seq: message.seq,
                card: cardId,
                part: draft.part,
                quote: draft.quote,
                text,
              });
              setDraft(null);
            }}
          />
        </div>
      ) : canComment && draft === null ? (
        <div>
          <Button size="xs" variant="outline" onClick={() => startComment()}>
            <MessageCircleIcon />
            <T>Comment on this view</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function htmlCardSrc(url: string, forwardEscape: boolean): string {
  if (!forwardEscape || /^(?:data|blob):/i.test(url)) return url;
  const parsed = new URL(url, window.location.href);
  parsed.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return parsed.href;
}

function HtmlCardFrame({
  environmentId,
  mailId,
  title,
  file,
  onCommentPart,
  onUnhandledEscape,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly title: string;
  readonly file: MailFileView;
  readonly onCommentPart: ((context: HtmlRenderCommentPart) => boolean) | undefined;
  readonly onUnhandledEscape?: (() => void) | undefined;
}) {
  const resource = { _tag: "mail-file", mailId, sha256: file.sha256 } as const;
  const { src, failed, renewSrc, prepare, renew } = usePageAddress(environmentId, resource);
  const page = useFramedPage();
  const { width, boxRef } = useBoxWidth(HTML_RENDER_COLUMN_WIDTH);
  const still = useHtmlRenderStill(JSON.stringify(resource), src, width, renewSrc);
  const [contentHeight, setContentHeight] = useState<number>();
  const height = clampHtmlRenderHeight(
    (page.keepsHeight ? contentHeight : undefined) ??
      still?.height ??
      file.page?.height ??
      DEFAULT_HTML_CARD_HEIGHT,
  );

  if (src === null) {
    return failed ? (
      <p role="alert" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
        <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
        <T>This page couldn't be loaded.</T>
        <Button size="xs" variant="outline" onClick={() => void renew()}>
          <T>Try again</T>
        </Button>
      </p>
    ) : (
      <Skeleton className="h-64 w-full" />
    );
  }
  return (
    <div
      ref={boxRef}
      className="overflow-hidden rounded-lg border border-border bg-background"
      style={{ height }}
    >
      <FramedPage page={page} title={title} still={still} className="size-full" prepare={prepare}>
        <HtmlRenderDocument
          frameRef={page.frameRef}
          src={htmlCardSrc(src, onUnhandledEscape !== undefined)}
          title={title}
          className="block size-full"
          onContentHeight={setContentHeight}
          onCommentPart={onCommentPart}
          {...(onUnhandledEscape === undefined ? {} : { onUnhandledEscape })}
        />
      </FramedPage>
    </div>
  );
}

function QuotedPartContext({
  part,
  quote,
}: {
  readonly part?: string | undefined;
  readonly quote?: string | undefined;
}) {
  if (part === undefined && quote === undefined) return null;
  return (
    <div className="border-b border-border bg-muted/30 px-3 py-2 text-2xs text-muted-foreground">
      {part !== undefined ? (
        <div className="font-medium wrap-anywhere text-foreground/80" dir={textDirection(part)}>
          {part}
        </div>
      ) : null}
      {quote !== undefined ? (
        <blockquote
          className="mt-1 line-clamp-3 border-s-2 border-border ps-2 wrap-anywhere italic"
          dir={textDirection(quote)}
        >
          {quote}
        </blockquote>
      ) : null}
    </div>
  );
}

function HtmlCommentItem({
  comment,
  sent,
  onEdit,
  onRemove,
}: {
  readonly comment: HtmlComment;
  readonly sent: boolean;
  readonly onEdit?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs leading-relaxed",
        sent
          ? "border-border bg-muted/40 text-muted-foreground"
          : "border-primary/35 bg-primary/[0.08] text-foreground",
      )}
    >
      <MessageCircleIcon
        aria-hidden
        className={cn("mt-0.5 size-3.5 shrink-0", sent ? "text-muted-foreground" : "text-primary")}
      />
      <div className="min-w-0 flex-1">
        {comment.on.part !== undefined ? (
          <div className="mb-0.5 text-2xs font-medium wrap-anywhere text-muted-foreground">
            {comment.on.part}
          </div>
        ) : null}
        {comment.on.quote !== undefined ? (
          <blockquote
            className="mb-1 line-clamp-2 border-s-2 border-border ps-2 text-2xs text-muted-foreground italic"
            dir={textDirection(comment.on.quote)}
          >
            {comment.on.quote}
          </blockquote>
        ) : null}
        {onEdit !== undefined ? (
          <button
            type="button"
            onClick={onEdit}
            className="w-full cursor-pointer rounded-sm text-start whitespace-pre-wrap wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            dir={textDirection(comment.text)}
          >
            {comment.text}
          </button>
        ) : (
          <p className="whitespace-pre-wrap wrap-anywhere" dir={textDirection(comment.text)}>
            {comment.text}
          </p>
        )}
      </div>
      {onRemove !== undefined ? (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Delete comment`}
          onClick={onRemove}
        >
          <Trash2Icon className="size-3" />
        </Button>
      ) : null}
    </div>
  );
}
