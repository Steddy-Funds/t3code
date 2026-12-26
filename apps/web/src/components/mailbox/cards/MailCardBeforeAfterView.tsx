import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  MAIL_REPLY_MAX_COMMENTS,
  type MailFileView,
  type MailFull,
  type MailId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon } from "lucide-react";
import { type Ref, type RefObject, useImperativeHandle, useRef, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import type { ZoomableImageHandle } from "../../chat/ZoomableImage";
import { Button } from "../../ui/button";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useMailPins } from "../MailPins";
import { type MailViewerPinCard, ViewerPicture } from "../MailPinViewer";
import { MailTextCommentViewport } from "../MailTextComments";
import { type MailCardOverlayActions, useMailCards } from "./MailCardsContext";
import { MailDocumentBody } from "../documents/MailDocuments";
import { mailCardBeforeAfterKind } from "./mailCards.logic";

type Pair = Extract<MailFull, { readonly preset: "before_after" }>["pairs"][number];

export function MailCardBeforeAfterView({
  message,
  pairs,
  initialPairIndex,
  viewport,
  actionsRef,
}: {
  readonly message: AgentMailMessage;
  readonly pairs: ReadonlyArray<Pair>;
  readonly initialPairIndex?: number | undefined;
  readonly viewport?: HTMLElement | null | undefined;
  readonly actionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
}) {
  const gt = useGT();
  const [index, setIndex] = useState(initialPairIndex ?? 0);
  const pairActionsRef = useRef<MailCardOverlayActions | null>(null);
  useImperativeHandle(actionsRef, () => ({
    flush: () => pairActionsRef.current?.flush(),
    dismissActive: () => pairActionsRef.current?.dismissActive?.() ?? false,
  }));
  const clamped = Math.min(index, Math.max(0, pairs.length - 1));
  const pair = pairs[clamped];
  if (pair === undefined) return null;
  const kind = mailCardBeforeAfterKind(message, pair);
  const goToPair = (next: number) => {
    pairActionsRef.current?.flush();
    setIndex(next);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {pairs.length > 1 || pair.title !== undefined ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {pair.title !== undefined ? (
            <h3 className="min-w-0 truncate text-sm font-medium" dir={textDirection(pair.title)}>
              {pair.title}
            </h3>
          ) : (
            <span />
          )}
          {pairs.length > 1 ? (
            <div className="flex items-center gap-1.5">
              <Button
                size="icon-xs"
                variant="outline"
                aria-label={gt`Previous pair`}
                onClick={() => goToPair((clamped - 1 + pairs.length) % pairs.length)}
              >
                <ChevronLeftIcon />
              </Button>
              <span className="px-1 text-xs text-muted-foreground tabular-nums">
                {clamped + 1} / {pairs.length}
              </span>
              <Button
                size="icon-xs"
                variant="outline"
                aria-label={gt`Next pair`}
                onClick={() => goToPair((clamped + 1) % pairs.length)}
              >
                <ChevronRightIcon />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {kind === "pictures" ? (
        <PicturePair
          key={`${clamped}:${pair.before}:${pair.after}`}
          message={message}
          pair={pair}
          actionsRef={pairActionsRef}
        />
      ) : kind === "text" ? (
        <TextPair
          key={`${clamped}:${pair.before}:${pair.after}`}
          message={message}
          pair={pair}
          viewport={viewport}
        />
      ) : (
        <FallbackPair message={message} pair={pair} />
      )}
    </div>
  );
}

type SidePinCard = MailViewerPinCard & { readonly side: "before" | "after" };

function PicturePair({
  message,
  pair,
  actionsRef,
}: {
  readonly message: AgentMailMessage;
  readonly pair: Pair;
  readonly actionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
}) {
  const gt = useGT();
  const pins = useMailPins();
  const [card, setCard] = useState<SidePinCard | null>(null);
  const beforeRef = useRef<ZoomableImageHandle>(null);
  const afterRef = useRef<ZoomableImageHandle>(null);
  const beforeFile = message.files.find(({ name }) => name === pair.before);
  const afterFile = message.files.find(({ name }) => name === pair.after);

  const leaveCard = () => {
    if (card === null) return;
    const { id, file, x, y, text, openedWith } = card;
    if (text.trim() !== openedWith.trim()) pins.save({ id, seq: message.seq, file, x, y, text });
    setCard(null);
  };
  useImperativeHandle(actionsRef, () => ({
    flush: leaveCard,
    dismissActive: () => {
      if (card === null) return false;
      setCard(null);
      return true;
    },
  }));
  if (beforeFile === undefined || afterFile === undefined) return null;

  const startPin = (
    side: "before" | "after",
    file: string,
    point: { readonly x: number; readonly y: number },
  ) => {
    if (pins.comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`,
          description: gt`Send these first, then go on.`,
        }),
      );
      return;
    }
    setCard({ id: randomUUID(), side, file, ...point, text: "", openedWith: "" });
  };
  const sides = [
    { side: "before" as const, label: gt`Before`, file: beforeFile, ref: beforeRef },
    { side: "after" as const, label: gt`After`, file: afterFile, ref: afterRef },
  ] as const;

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {sides.map(({ side, label, file, ref }) => (
        <div
          key={side}
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-black p-3 text-white"
        >
          <span className="text-xs font-medium text-white/75">{label}</span>
          <PicturePairSlot
            imageRef={ref}
            pins={pins}
            seq={message.seq}
            file={file}
            title={file.caption?.trim() || `${label} · ${file.name}`}
            card={card?.side === side ? card : null}
            onCard={(next) => setCard(next === null ? null : { ...next, side })}
            onLeaveCard={leaveCard}
            onPin={(point) => startPin(side, file.name, point)}
          />
        </div>
      ))}
    </div>
  );
}

function PicturePairSlot({
  imageRef,
  pins,
  seq,
  file,
  title,
  card,
  onCard,
  onLeaveCard,
  onPin,
}: {
  readonly imageRef: Ref<ZoomableImageHandle>;
  readonly pins: ReturnType<typeof useMailPins>;
  readonly seq: number;
  readonly file: MailFileView;
  readonly title: string;
  readonly card: MailViewerPinCard | null;
  readonly onCard: (card: MailViewerPinCard | null) => void;
  readonly onLeaveCard: () => void;
  readonly onPin: (point: { readonly x: number; readonly y: number }) => void;
}) {
  const [slotWidth, setSlotWidth] = useState<number>();
  const measureSlot = (box: HTMLDivElement) => {
    setSlotWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setSlotWidth(Math.round(entry.contentRect.width));
    });
  };
  return (
    <div
      ref={measureSlot}
      className="flex min-h-48 w-full min-w-0 items-center justify-center overflow-hidden"
    >
      <ViewerPicture
        ref={imageRef}
        pins={pins}
        seq={seq}
        file={file}
        side="only"
        title={title}
        widthShare={1}
        maxWidth={slotWidth !== undefined && slotWidth > 0 ? Math.max(1, slotWidth - 2) : undefined}
        card={card}
        onCard={onCard}
        onLeaveCard={onLeaveCard}
        onPin={onPin}
      />
    </div>
  );
}

function TextPair({
  message,
  pair,
  viewport,
}: {
  readonly message: AgentMailMessage;
  readonly pair: Pair;
  readonly viewport?: HTMLElement | null | undefined;
}) {
  const { mailRef, machine } = useMailCards();
  return (
    <MailTextCommentViewport viewport={viewport} className="min-w-0 flex-1">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <section className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card/50">
          <header className="border-b border-border px-3.5 py-2 text-xs font-medium text-muted-foreground">
            <T>Before</T>
          </header>
          <div className="min-w-0 p-3.5">
            <MailDocumentBody
              {...mailRef}
              machine={machine}
              message={message}
              fileName={pair.before}
              allowPlainText
            />
          </div>
        </section>
        <section className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card/50">
          <header className="border-b border-border px-3.5 py-2 text-xs font-medium text-muted-foreground">
            <T>After</T>
          </header>
          <div className="min-w-0 p-3.5">
            <MailDocumentBody
              {...mailRef}
              machine={machine}
              message={message}
              fileName={pair.after}
              allowPlainText
            />
          </div>
        </section>
      </div>
    </MailTextCommentViewport>
  );
}

function FallbackPair({
  message,
  pair,
}: {
  readonly message: AgentMailMessage;
  readonly pair: Pair;
}) {
  const { mailRef } = useMailCards();
  const beforeFile = message.files.find(({ name }) => name === pair.before);
  const afterFile = message.files.find(({ name }) => name === pair.after);
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <FallbackSide label={<T>Before</T>} file={beforeFile} mailRef={mailRef} />
      <FallbackSide label={<T>After</T>} file={afterFile} mailRef={mailRef} />
    </div>
  );
}

function FallbackSide({
  label,
  file,
  mailRef: { environmentId, mailId },
}: {
  readonly label: React.ReactNode;
  readonly file: MailFileView | undefined;
  readonly mailRef: { readonly environmentId: EnvironmentId; readonly mailId: MailId };
}) {
  const gt = useGT();
  const url = useAssetUrlState(
    environmentId,
    file?.state === "here"
      ? { _tag: "mail-file", mailId, sha256: file.sha256, disposition: "attachment" }
      : null,
  );
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5 text-sm">
      <div className="min-w-0">
        <div className="text-2xs text-muted-foreground">{label}</div>
        <div className={cn("truncate font-medium")}>{file?.name ?? gt`Missing file`}</div>
      </div>
      {file !== undefined && url._tag === "Success" ? (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Download ${{ name: file.name }}`}
          render={<a href={url.url} download={file.name} />}
        >
          <DownloadIcon />
        </Button>
      ) : null}
    </div>
  );
}
