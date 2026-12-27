import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  type MailCard,
  type MailFileView,
  type MailId,
  type MailPreview,
} from "@t3tools/contracts";
import { clampHtmlRenderHeight, HTML_RENDER_COLUMN_WIDTH } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import {
  AppWindowIcon,
  CircleAlertIcon,
  Columns2Icon,
  FileCheck2Icon,
  FileTextIcon,
  ImageIcon,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useRef, useState } from "react";

import { useAssetUrlState, useShownImageAssetUrlState } from "~/assets/assetUrls";
import { useBoxWidth } from "~/hooks/useBoxWidth";
import { useHtmlRenderStill } from "~/hooks/useHtmlRenderStill";
import { usePageAddress } from "~/hooks/usePageAddress";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import ChatMarkdown from "../../ChatMarkdown";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../../ui/preview-card";
import { Skeleton } from "../../ui/skeleton";
import { useMailCards } from "./MailCardsContext";
import { mailCardPreviewBullets } from "./mailCards.logic";

const DRAWING_PREVIEW_MIN_HEIGHT = 80;
const DRAWING_PREVIEW_MAX_HEIGHT = 240;
const DRAWING_PREVIEW_DEFAULT_HEIGHT = 150;

export function MailCardPresetIcon({
  card,
  className = "size-3 shrink-0",
}: {
  readonly card: Pick<MailCard, "preview" | "full">;
  readonly className?: string;
}) {
  if (card.full.preset === "gallery" || card.preview.show === "pictures") {
    return <ImageIcon aria-hidden className={className} />;
  }
  if (card.full.preset === "results") {
    return <FileCheck2Icon aria-hidden className={className} />;
  }
  if (card.full.preset === "before_after") {
    return <Columns2Icon aria-hidden className={className} />;
  }
  if (card.full.preset === "html") {
    return <AppWindowIcon aria-hidden className={className} />;
  }
  return <FileTextIcon aria-hidden className={className} />;
}

export function MailCardTrigger({
  message,
  cardId,
  card,
  align = "start",
  side = "bottom",
  className,
  openClassName,
  children,
  ...buttonProps
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly align?: "start" | "center" | "end";
  readonly side?: "top" | "bottom";
  readonly openClassName?: string | undefined;
  readonly children: ReactNode;
} & Omit<
  ComponentProps<"button">,
  "type" | "ref" | "onClick" | "onPointerDown" | "onFocus" | "onBlur" | "children"
>) {
  const { openCard, isCardOpen } = useMailCards();
  const [open, setOpen] = useState(false);
  const touchTapRef = useRef(false);
  const linkRef = useRef<HTMLButtonElement>(null);
  const ignoresFocusRef = useRef(false);

  const openFull = () => {
    setOpen(false);
    ignoresFocusRef.current = true;
    linkRef.current?.focus({ preventScroll: true });
    openCard(message.seq, cardId);
  };

  return (
    <PreviewCard open={open} onOpenChange={setOpen}>
      <PreviewCardTrigger
        delay={200}
        closeDelay={140}
        onFocus={(event) => {
          if (ignoresFocusRef.current) event.preventBaseUIHandler();
        }}
        onBlur={() => {
          if (!isCardOpen) ignoresFocusRef.current = false;
        }}
        render={
          <button
            type="button"
            {...buttonProps}
            ref={linkRef}
            onPointerDown={(event) => {
              if (event.pointerType === "touch") touchTapRef.current = true;
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (touchTapRef.current) {
                touchTapRef.current = false;
                if (!open) {
                  setOpen(true);
                  return;
                }
              }
              openFull();
            }}
            className={cn(className, open && openClassName)}
          >
            {children}
          </button>
        }
      />
      <PreviewCardPopup
        align={align}
        side={side}
        sideOffset={8}
        className="w-110 max-w-[calc(100vw-2rem)]"
      >
        <MailCardPreviewSurface
          message={message}
          cardId={cardId}
          card={card}
          onOpenFull={openFull}
        />
      </PreviewCardPopup>
    </PreviewCard>
  );
}

export function MailCardLink({
  message,
  cardId,
  card,
  children,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly children: ReactNode;
}) {
  return (
    <MailCardTrigger
      message={message}
      cardId={cardId}
      card={card}
      data-mail-card-link={cardId}
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm border-b border-dashed border-primary/65 px-0.5 align-baseline font-medium text-foreground transition-colors outline-none hover:border-primary hover:bg-primary/14 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      openClassName="border-primary bg-primary/14"
    >
      <MailCardPresetIcon card={card} className="size-3 shrink-0 text-muted-foreground" />
      <span>{children}</span>
    </MailCardTrigger>
  );
}

function MailCardPreviewSurface({
  message,
  cardId,
  card,
  onOpenFull,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly onOpenFull: () => void;
}) {
  const { mail, mailRef } = useMailCards();
  const { preview } = card;
  return (
    <div
      data-mail-card-preview={cardId}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a, button")) return;
        onOpenFull();
      }}
      className="flex cursor-pointer flex-col gap-2 p-3"
    >
      {preview.show === "bullets" ? (
        <BulletsPreview
          environmentId={mailRef.environmentId}
          title={card.title}
          bullets={mailCardPreviewBullets(mail, message, cardId, preview)}
          note={preview.note}
          badge={preview.badge}
          badgeClassName={bulletsBadgeClass(card.full)}
        />
      ) : preview.show === "pictures" ? (
        <PicturesPreview
          environmentId={mailRef.environmentId}
          mailId={mailRef.mailId}
          message={message}
          pictures={preview.pictures}
          note={preview.note}
          badge={preview.badge}
        />
      ) : (
        <DrawingPreview
          environmentId={mailRef.environmentId}
          mailId={mailRef.mailId}
          title={card.title}
          file={message.files.find(({ name }) => name === preview.html)}
          note={preview.note}
          badge={preview.badge}
        />
      )}
    </div>
  );
}

function keyedStrings(values: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const count = (seen.get(value) ?? 0) + 1;
    seen.set(value, count);
    return { key: count === 1 ? value : `${value}#${count}`, value };
  });
}

function bulletsBadgeClass(full: MailCard["full"]): string {
  if (full.preset !== "results") return "text-muted-foreground";
  if (full.rows.some(({ state }) => state === "failed")) return "text-destructive";
  if (full.rows.some(({ state }) => state === "warning")) return "text-warning-foreground";
  if (full.rows.length > 0 && full.rows.every(({ state }) => state === "passed")) {
    return "text-success-foreground";
  }
  return "text-muted-foreground";
}

function BulletsPreview({
  environmentId,
  title,
  bullets,
  note,
  badge,
  badgeClassName,
}: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly bullets: ReadonlyArray<string>;
  readonly note?: string | undefined;
  readonly badge?: string | undefined;
  readonly badgeClassName: string;
}) {
  return (
    <>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-semibold text-foreground" dir={textDirection(title)}>
          {title}
        </span>
        {badge !== undefined ? (
          <span className={cn("shrink-0 font-medium", badgeClassName)}>{badge}</span>
        ) : null}
      </div>
      <ul className="flex list-disc flex-col gap-1 ps-4 text-xs leading-relaxed text-foreground/80">
        {keyedStrings(bullets).map(({ key, value: text }) => (
          <li key={key}>
            <ChatMarkdown
              text={text}
              cwd={undefined}
              environmentId={environmentId}
              inline
              className="text-xs leading-relaxed"
            />
          </li>
        ))}
      </ul>
      {note !== undefined ? (
        <p className="truncate text-2xs text-muted-foreground" dir={textDirection(note)}>
          {note}
        </p>
      ) : null}
    </>
  );
}

function PicturesPreview({
  environmentId,
  mailId,
  message,
  pictures,
  note,
  badge,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly pictures: Extract<MailPreview, { readonly show: "pictures" }>["pictures"];
  readonly note?: string | undefined;
  readonly badge?: string | undefined;
}) {
  const columns =
    pictures.length === 1 ? "grid-cols-1" : pictures.length === 2 ? "grid-cols-2" : "grid-cols-3";
  return (
    <>
      <div className={cn("grid gap-2", columns)}>
        {keyedStrings(pictures).map(({ key, value: name }) => (
          <PreviewThumb
            key={key}
            environmentId={environmentId}
            mailId={mailId}
            file={message.files.find((each) => each.name === name)}
          />
        ))}
      </div>
      {note !== undefined || badge !== undefined ? (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate" dir={note ? textDirection(note) : undefined}>
            {note ?? ""}
          </span>
          {badge !== undefined ? <span className="shrink-0 font-medium">{badge}</span> : null}
        </div>
      ) : null}
    </>
  );
}

function PreviewThumb({
  environmentId,
  mailId,
  file,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly file: MailFileView | undefined;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const resource =
    file !== undefined && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const asset = useShownImageAssetUrlState(
    environmentId,
    resource,
    useAssetUrlState(environmentId, resource),
  );
  const url = asset._tag === "Success" ? asset.url : null;
  const broken = asset._tag === "Failure" || (url !== null && failedUrl === url);

  return (
    <div className="relative aspect-16/10 overflow-hidden rounded-md border border-border bg-muted/40">
      {file === undefined || file.state !== "here" || broken ? (
        <span className="flex size-full items-center justify-center text-muted-foreground">
          <CircleAlertIcon aria-hidden className="size-3.5" />
        </span>
      ) : url === null ? (
        <Skeleton className="absolute inset-0" />
      ) : (
        <img
          src={url}
          alt={file.caption ?? file.name}
          decoding="async"
          className="size-full object-cover object-top"
          onError={() => setFailedUrl(url)}
        />
      )}
    </div>
  );
}

function DrawingPreview({
  environmentId,
  mailId,
  title,
  file,
  note,
  badge,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly title: string;
  readonly file: MailFileView | undefined;
  readonly note?: string | undefined;
  readonly badge?: string | undefined;
}) {
  const gt = useGT();
  return (
    <>
      {file === undefined || file.state !== "here" ? (
        <div className="flex h-28 items-center justify-center rounded-md border border-border bg-muted/30 text-xs text-muted-foreground">
          {gt`Preview unavailable`}
        </div>
      ) : (
        <DrawingPreviewFrame
          environmentId={environmentId}
          mailId={mailId}
          title={title}
          file={file}
        />
      )}
      {note !== undefined || badge !== undefined ? (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate" dir={note ? textDirection(note) : undefined}>
            {note ?? ""}
          </span>
          {badge !== undefined ? <span className="shrink-0 font-medium">{badge}</span> : null}
        </div>
      ) : null}
    </>
  );
}

function DrawingPreviewFrame({
  environmentId,
  mailId,
  title,
  file,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly title: string;
  readonly file: MailFileView;
}) {
  const gt = useGT();
  const resource = { _tag: "mail-file", mailId, sha256: file.sha256 } as const;
  const { src, failed, renewSrc } = usePageAddress(environmentId, resource);
  const { width, boxRef } = useBoxWidth(HTML_RENDER_COLUMN_WIDTH);
  const still = useHtmlRenderStill(JSON.stringify(resource), src, width, renewSrc);
  const drawnHeight = clampHtmlRenderHeight(
    still?.height ?? file.page?.height ?? DRAWING_PREVIEW_DEFAULT_HEIGHT,
  );
  const height = Math.min(
    DRAWING_PREVIEW_MAX_HEIGHT,
    Math.max(DRAWING_PREVIEW_MIN_HEIGHT, drawnHeight),
  );

  if (failed) {
    return (
      <div className="flex h-28 items-center justify-center rounded-md border border-border bg-muted/30 text-xs text-muted-foreground">
        {gt`Preview unavailable`}
      </div>
    );
  }
  const pageTitle = file.page?.title ?? title;
  return (
    <div
      ref={boxRef}
      inert
      className="overflow-hidden rounded-md border border-border bg-background"
      style={{ height }}
    >
      {still === null ? (
        <div className="flex size-full items-center justify-center gap-2 bg-muted/30 px-4 text-xs text-muted-foreground">
          <AppWindowIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate" dir={textDirection(pageTitle)}>
            {pageTitle}
          </span>
        </div>
      ) : (
        <iframe
          src={still.src}
          title={pageTitle}
          sandbox=""
          tabIndex={-1}
          className="block w-full border-0"
          style={{ height: still.height, colorScheme: still.appearance }}
        />
      )}
    </div>
  );
}
