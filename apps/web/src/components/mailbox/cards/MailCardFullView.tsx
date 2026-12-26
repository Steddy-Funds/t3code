import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailCard, MailDetail } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ChevronLeftIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { Button } from "../../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../../ui/dialog";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../../ui/empty";
import { MailboxShell } from "../MailboxShell";
import { useMailPins } from "../MailPins";
import { MailPinStage, MailPinViewer } from "../MailPinViewer";
import { MailCardBeforeAfterView } from "./MailCardBeforeAfterView";
import { MailDocumentBody } from "../documents/MailDocuments";
import { MailTextCommentViewport } from "../MailTextComments";
import { useMailCards } from "./MailCardsContext";
import { MailCardHtmlView } from "./MailCardHtmlView";
import { MailCardPresetIcon } from "./MailCardPreview";
import { MailCardResultsSummaryBadge, MailCardResultsView } from "./MailCardResultsView";
import { mailCardGalleryPictures } from "./mailCards.logic";

export interface CardFocusTarget {
  readonly rowId?: string | undefined;
  readonly commentId?: string | undefined;
}

export function MailCardOverlay({
  message,
  cardId,
  card,
  mode,
  focus,
  onClose,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly mode: "modal" | "screen";
  readonly focus?: CardFocusTarget | undefined;
  readonly onClose: () => void;
}) {
  const pins = useMailPins();
  if (mode === "screen" && card.full.preset === "gallery") {
    const pictures = mailCardGalleryPictures(message, card.full.pictures);
    const first = pictures[0];
    if (first === undefined) return null;
    return (
      <MailPinViewer
        pins={pins}
        at={{ mailId: pins.mailRef.mailId, seq: message.seq, file: first.file.name, opening: 1 }}
        pictures={pictures}
        onClosed={onClose}
      />
    );
  }
  return mode === "screen" ? (
    <MailCardScreenDialog
      message={message}
      cardId={cardId}
      card={card}
      focus={focus}
      onClose={onClose}
    />
  ) : (
    <MailCardModalDialog
      message={message}
      cardId={cardId}
      card={card}
      focus={focus}
      onClose={onClose}
    />
  );
}

function MailCardModalDialog({
  message,
  cardId,
  card,
  focus,
  onClose,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly focus?: CardFocusTarget | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const isWide = card.full.preset === "before_after" || card.full.preset === "gallery";
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup
        showCloseButton={false}
        className={cn(
          "flex max-h-[86dvh] w-full flex-col overflow-hidden",
          isWide ? "max-w-5xl" : "max-w-3xl",
        )}
      >
        <DialogTitle className="sr-only">{card.title}</DialogTitle>
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <MailCardPresetIcon card={card} className="size-4 shrink-0 text-muted-foreground" />
          <span
            aria-hidden
            className="min-w-0 flex-1 truncate text-sm font-semibold"
            dir={textDirection(card.title)}
          >
            {card.title}
          </span>
          {card.full.preset === "results" ? (
            <MailCardResultsSummaryBadge rows={card.full.rows} />
          ) : null}
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close`} onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        <div ref={setViewport} className="min-h-0 flex-1 overflow-y-auto p-4">
          <MailCardPresetBody
            message={message}
            cardId={cardId}
            card={card}
            focus={focus}
            viewport={viewport}
            onUnhandledEscape={onClose}
          />
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function MailCardScreenDialog({
  message,
  cardId,
  card,
  focus,
  onClose,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly focus?: CardFocusTarget | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup
        variant="media"
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="fixed inset-0 h-full max-h-full w-full max-w-full"
      >
        <div className="absolute -inset-px flex min-h-0 flex-col bg-background text-foreground">
          <div
            aria-hidden
            className="h-(--media-dialog-titlebar-height) shrink-0 [-webkit-app-region:drag]"
          />
          <DialogTitle className="sr-only">{card.title}</DialogTitle>
          <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border px-4">
            <MailCardPresetIcon card={card} className="size-4 shrink-0 text-muted-foreground" />
            <span
              aria-hidden
              className="min-w-0 flex-1 truncate text-sm font-semibold"
              dir={textDirection(card.title)}
            >
              {card.title}
            </span>
            {card.full.preset === "results" ? (
              <MailCardResultsSummaryBadge rows={card.full.rows} />
            ) : null}
            <Button size="icon-xs" variant="ghost" aria-label={gt`Close`} onClick={onClose}>
              <XIcon />
            </Button>
          </div>
          <div ref={setViewport} className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
            <div className="mx-auto w-full max-w-5xl px-6 py-6">
              <MailCardPresetBody
                message={message}
                cardId={cardId}
                card={card}
                focus={focus}
                viewport={viewport}
                onUnhandledEscape={onClose}
              />
            </div>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

export function MailCardWorkspaceView({
  mail,
  message,
  cardId,
  card,
}: {
  readonly mail: MailDetail;
  readonly message: AgentMailMessage | undefined;
  readonly cardId: string;
  readonly card: MailCard | undefined;
}) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const agent = mailAgentName(mail.origin);
  const backButton = (
    <Button
      size="sm"
      variant="ghost"
      className="-ms-2 max-w-1/2 shrink"
      render={<Link to="/mailbox/$mailId" params={{ mailId: mail.id }} />}
    >
      <ChevronLeftIcon />
      <span className="truncate">{mail.title}</span>
    </Button>
  );

  if (message === undefined || card === undefined) {
    return (
      <MailboxShell header={backButton}>
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>This card isn't in this mail</T>
            </EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button
              size="sm"
              variant="outline"
              render={<Link to="/mailbox/$mailId" params={{ mailId: mail.id }} />}
            >
              <T>Back to mail</T>
            </Button>
          </EmptyContent>
        </Empty>
      </MailboxShell>
    );
  }

  const isWide = card.full.preset === "before_after" || card.full.preset === "gallery";

  return (
    <MailboxShell
      header={
        <>
          {backButton}
          <span aria-hidden className="shrink-0 text-muted-foreground">
            /
          </span>
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium"
            dir={textDirection(card.title)}
          >
            {card.title}
          </span>
          {card.full.preset === "results" ? (
            <MailCardResultsSummaryBadge rows={card.full.rows} />
          ) : null}
        </>
      }
    >
      <div ref={setViewport} className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <article
          className={cn(
            "mx-auto flex w-full flex-col px-(--workspace-gutter-start) pt-4 pb-12",
            isWide ? "max-w-5xl" : "max-w-196",
          )}
        >
          <header className="mb-5 border-b border-border pb-4">
            <h1 className="text-lg font-semibold wrap-anywhere" dir={textDirection(card.title)}>
              {card.title}
            </h1>
            <p className="mt-1 truncate text-xs text-muted-foreground">
              <T>
                Opened from <Var>{mail.title}</Var> · <Var>{agent}</Var>
              </T>
            </p>
          </header>
          <MailCardPresetBody message={message} cardId={cardId} card={card} viewport={viewport} />
        </article>
      </div>
    </MailboxShell>
  );
}

function MailCardPresetBody({
  message,
  cardId,
  card,
  focus,
  viewport,
  onUnhandledEscape,
}: {
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly focus?: CardFocusTarget | undefined;
  readonly viewport?: HTMLElement | null | undefined;
  readonly onUnhandledEscape?: (() => void) | undefined;
}) {
  const pins = useMailPins();
  const { mailRef, machine } = useMailCards();
  switch (card.full.preset) {
    case "gallery": {
      const pictures = mailCardGalleryPictures(message, card.full.pictures);
      return (
        <div className="flex min-h-96 flex-col overflow-hidden rounded-lg border border-border">
          <MailPinStage pins={pins} seq={message.seq} pictures={pictures} />
        </div>
      );
    }
    case "document":
      return (
        <MailTextCommentViewport viewport={viewport} className="min-w-0 flex-1">
          <MailDocumentBody
            {...mailRef}
            machine={machine}
            message={message}
            fileName={card.full.file}
          />
        </MailTextCommentViewport>
      );
    case "results":
      return (
        <MailCardResultsView
          seq={message.seq}
          cardId={cardId}
          card={card}
          rows={card.full.rows}
          initialRowId={focus?.rowId}
        />
      );
    case "before_after":
      return (
        <MailCardBeforeAfterView message={message} pairs={card.full.pairs} viewport={viewport} />
      );
    case "html":
      return (
        <MailCardHtmlView
          message={message}
          cardId={cardId}
          card={card}
          fileName={card.full.file}
          onUnhandledEscape={onUnhandledEscape}
        />
      );
  }
}
