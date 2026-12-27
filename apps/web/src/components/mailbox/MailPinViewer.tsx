import {
  type MailPicture,
  mailPicturesOf,
  mailPictureTitle,
  type MailPin,
  mailPinsOn,
} from "@t3tools/client-runtime/mail-pins";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailFileView,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, Trash2, XIcon } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { useAssetUrlState, useShownImageAssetUrlState } from "~/assets/assetUrls";
import { DiffCommentAnnotation } from "~/components/diffs/DiffCommentAnnotation";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { PinCardBeside, PinMarker } from "../chat/imageComments/ImagePinLayer";
import { ZoomableImage, type ZoomableImageHandle } from "../chat/ZoomableImage";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { MailPins, OpenedMailPicture } from "./MailPins";

const DESKTOP_SHARE = 0.7;

type Side = "only" | "desktop" | "mobile";

interface ShownPicture {
  readonly file: MailFileView;
  readonly side: Side;
}

export interface MailViewerPinCard {
  readonly id: string;
  readonly file: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly openedWith: string;
}

type PinCard = MailViewerPinCard;

interface Stop {
  readonly picture: MailPicture;
  readonly position: number;
  readonly shown: ReadonlyArray<ShownPicture>;
}

const stopsOf = (pictures: ReadonlyArray<MailPicture>, sideBySide: boolean): ReadonlyArray<Stop> =>
  pictures.flatMap((picture, index): ReadonlyArray<Stop> => {
    const position = index + 1;
    const { file, mobile } = picture;
    if (mobile === undefined) return [{ picture, position, shown: [{ file, side: "only" }] }];
    const desktop = { file, side: "desktop" } as const;
    const phone = { file: mobile, side: "mobile" } as const;
    return sideBySide
      ? [{ picture, position, shown: [desktop, phone] }]
      : [
          { picture, position, shown: [desktop] },
          { picture, position, shown: [phone] },
        ];
  });

export function MailPinViewer({
  pins,
  at,
  pictures: explicitPictures,
  onClosed,
}: {
  readonly pins: MailPins;
  readonly at: OpenedMailPicture;
  readonly pictures?: ReadonlyArray<MailPicture> | undefined;
  readonly onClosed: () => void;
}) {
  const gt = useGT();
  const { seq } = at;
  const [open, setOpen] = useState(true);
  const [layout, setLayout] = useState<"single" | "side-by-side">("side-by-side");
  const [current, setCurrent] = useState(at.file);
  const [card, setCard] = useState<PinCard | null>(() => {
    const { sent, waiting } = mailPinsOn(pins.messages, pins.comments, at);
    const isAsked = ({ id }: MailPin) => id === at.pinId;
    const pin = [...waiting, ...sent].find(isAsked);
    return pin === undefined ? null : { ...pin, file: at.file, openedWith: pin.text };
  });
  const stageRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<ZoomableImageHandle>(null);
  const secondRef = useRef<ZoomableImageHandle>(null);
  const roomForTwo = useMediaQuery("md");
  const pictures = explicitPictures ?? mailPicturesOf(pins.messages, seq);
  const stops = stopsOf(pictures, roomForTwo && layout === "side-by-side");
  const index = Math.max(
    0,
    stops.findIndex(({ shown }) => shown.some(({ file }) => file.name === current)),
  );
  const stop = stops[index];

  const leaveCard = () => {
    if (card === null) return;
    const { id, file, x, y, text, openedWith } = card;
    if (text.trim() !== openedWith.trim()) pins.save({ id, seq, file, x, y, text });
    setCard(null);
  };
  const changeCard = (next: PinCard | null) => {
    if (next !== null) return setCard(next);
    flushSync(() => setCard(null));
    stageRef.current?.focus({ preventScroll: true });
  };
  const close = () => {
    leaveCard();
    setOpen(false);
  };
  const move = (by: -1 | 1) => {
    const next = stops[(index + by + stops.length) % stops.length]?.shown[0];
    if (next === undefined || stops.length < 2) return;
    leaveCard();
    setCurrent(next.file.name);
  };
  const choose = (next: typeof layout) => {
    leaveCard();
    setLayout(next);
  };
  const startPin = (file: string, point: { readonly x: number; readonly y: number }) => {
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
    setCard({ id: randomUUID(), file, ...point, text: "", openedWith: "" });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLVideoElement) return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const panned = firstRef.current?.pan(event.key) || secondRef.current?.pan(event.key);
    if (!panned) {
      if (event.key === "ArrowLeft") move(-1);
      else if (event.key === "ArrowRight") move(1);
      else return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  if (stop === undefined) return null;
  const title = mailPictureTitle(stop.picture);
  const { caption, group } = stop.picture.file;

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "escape-key" && card !== null) {
          details.cancel();
          changeCard(null);
          return;
        }
        close();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <DialogPopup
        variant="media"
        mediaControlsPlacement="inside"
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="fixed inset-0 h-full max-h-full w-full max-w-full"
        initialFocus={stageRef}
        onKeyDown={onKeyDown}
      >
        <DialogTitle className="sr-only">{gt`Pictures in this mail`}</DialogTitle>
        <div className="absolute -inset-px flex min-h-0 flex-col bg-black text-white">
          <div
            aria-hidden
            className="h-(--media-dialog-titlebar-height) shrink-0 [-webkit-app-region:drag]"
          />
          <div className="flex h-12 shrink-0 items-center gap-3 border-b border-white/10 ps-4 pe-2 text-sm">
            <p aria-live="polite" className="flex min-w-0 flex-1 gap-3">
              <span className="shrink-0 font-semibold tabular-nums">
                {stop.position} / {pictures.length}
              </span>
              <span className="truncate text-white/70">
                {[caption?.trim() || title, group].filter(Boolean).join(" · ")}
              </span>
            </p>
            {stop.picture.mobile !== undefined && roomForTwo ? (
              <div
                role="group"
                aria-label={gt`Desktop and mobile`}
                className="flex shrink-0 gap-0.5 rounded-lg bg-white/5 p-0.5"
              >
                <LayoutButton active={layout === "single"} onClick={() => choose("single")}>
                  <T context="picture viewer layout, one picture at a time">Single</T>
                </LayoutButton>
                <LayoutButton
                  active={layout === "side-by-side"}
                  onClick={() => choose("side-by-side")}
                >
                  <T>Side by side</T>
                </LayoutButton>
              </div>
            ) : null}
            <Button
              size="icon"
              variant="media-action"
              aria-label={gt`Close picture`}
              onClick={close}
            >
              <XIcon aria-hidden="true" />
            </Button>
          </div>
          <div
            ref={stageRef}
            tabIndex={-1}
            className="relative flex min-h-0 flex-1 items-center justify-center outline-none"
          >
            <div className="flex min-w-0 items-start justify-center gap-6">
              {stop.shown.map(({ file, side }, place) => (
                <ViewerPicture
                  key={file.name}
                  ref={place === 0 ? firstRef : secondRef}
                  pins={pins}
                  seq={seq}
                  file={file}
                  side={side}
                  title={title}
                  widthShare={
                    stop.shown.length === 1
                      ? 1
                      : side === "desktop"
                        ? DESKTOP_SHARE
                        : 1 - DESKTOP_SHARE
                  }
                  card={card?.file === file.name ? card : null}
                  onCard={changeCard}
                  onLeaveCard={leaveCard}
                  onPin={(point) => startPin(file.name, point)}
                />
              ))}
            </div>
            {stops.length > 1 ? (
              <>
                <Button
                  size="icon"
                  variant="media-navigation"
                  className="start-2 top-auto bottom-2 translate-y-0 sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2"
                  aria-label={gt`Previous picture`}
                  onClick={() => move(-1)}
                >
                  <ChevronLeftIcon className="size-5" />
                </Button>
                <Button
                  size="icon"
                  variant="media-navigation"
                  className="end-2 top-auto bottom-2 translate-y-0 sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2"
                  aria-label={gt`Next picture`}
                  onClick={() => move(1)}
                >
                  <ChevronRightIcon className="size-5" />
                </Button>
              </>
            ) : null}
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function LayoutButton({
  active,
  onClick,
  children,
}: {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="xs"
      variant="media-action"
      aria-pressed={active}
      data-pressed={active ? "" : undefined}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

export function MailPinStage({
  pins,
  seq,
  pictures,
  initialFile,
  actionsRef,
  onHeaderMeta,
}: {
  readonly pins: MailPins;
  readonly seq: number;
  readonly pictures: ReadonlyArray<MailPicture>;
  readonly initialFile?: string | undefined;
  readonly actionsRef?:
    | RefObject<{
        readonly flush: () => void;
        readonly dismissActive?: () => boolean;
      } | null>
    | undefined;
  readonly onHeaderMeta?: undefined;
}) {
  const gt = useGT();
  const [layout, setLayout] = useState<"single" | "side-by-side">("side-by-side");
  const [current, setCurrent] = useState(initialFile ?? pictures[0]?.file.name ?? "");
  const [card, setCard] = useState<PinCard | null>(null);
  const [areaWidth, setAreaWidth] = useState<number>();
  const stageRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<ZoomableImageHandle>(null);
  const secondRef = useRef<ZoomableImageHandle>(null);
  const roomForTwo = useMediaQuery("md");
  const stops = stopsOf(pictures, roomForTwo && layout === "side-by-side");
  const index = Math.max(
    0,
    stops.findIndex(({ shown }) => shown.some(({ file }) => file.name === current)),
  );
  const stop = stops[index];

  const measureArea = (box: HTMLDivElement) => {
    setAreaWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setAreaWidth(Math.round(entry.contentRect.width));
    });
  };

  const leaveCard = () => {
    if (card === null) return;
    const { id, file, x, y, text, openedWith } = card;
    if (text.trim() !== openedWith.trim()) pins.save({ id, seq, file, x, y, text });
    setCard(null);
  };
  const changeCard = (next: PinCard | null) => {
    if (next !== null) return setCard(next);
    flushSync(() => setCard(null));
    stageRef.current?.focus({ preventScroll: true });
  };
  useImperativeHandle(actionsRef, () => ({
    flush: leaveCard,
    dismissActive: () => {
      if (card === null) return false;
      changeCard(null);
      return true;
    },
  }));
  const move = (by: -1 | 1) => {
    const next = stops[(index + by + stops.length) % stops.length]?.shown[0];
    if (next === undefined || stops.length < 2) return;
    leaveCard();
    setCurrent(next.file.name);
  };
  const startPin = (file: string, point: { readonly x: number; readonly y: number }) => {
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
    setCard({ id: randomUUID(), file, ...point, text: "", openedWith: "" });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLVideoElement) return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const panned = firstRef.current?.pan(event.key) || secondRef.current?.pan(event.key);
    if (!panned) {
      if (event.key === "ArrowLeft") move(-1);
      else if (event.key === "ArrowRight") move(1);
      else return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  if (stop === undefined) return null;
  const title = mailPictureTitle(stop.picture);
  const { caption, group } = stop.picture.file;
  void onHeaderMeta;

  return (
    <div
      ref={stageRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-1 flex-col bg-black text-white outline-none"
    >
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-white/10 px-4 text-xs">
        <p aria-live="polite" className="flex min-w-0 flex-1 gap-3">
          <span className="shrink-0 font-semibold tabular-nums">
            {stop.position} / {pictures.length}
          </span>
          <span className="truncate text-white/70">
            {[caption?.trim() || title, group].filter(Boolean).join(" · ")}
          </span>
        </p>
        {stop.picture.mobile !== undefined && roomForTwo ? (
          <div
            role="group"
            aria-label={gt`Desktop and mobile`}
            className="flex shrink-0 gap-0.5 rounded-lg bg-white/5 p-0.5"
          >
            <LayoutButton
              active={layout === "single"}
              onClick={() => {
                leaveCard();
                setLayout("single");
              }}
            >
              <T context="picture viewer layout, one picture at a time">Single</T>
            </LayoutButton>
            <LayoutButton
              active={layout === "side-by-side"}
              onClick={() => {
                leaveCard();
                setLayout("side-by-side");
              }}
            >
              <T>Side by side</T>
            </LayoutButton>
          </div>
        ) : null}
      </div>
      <div
        className={cn(
          "relative flex min-h-72 flex-1 items-center justify-center p-4",
          stops.length > 1 && "px-14",
        )}
      >
        <div ref={measureArea} className="flex w-full min-w-0 items-start justify-center gap-6">
          {stop.shown.map(({ file, side }, place) => {
            const usableWidth =
              areaWidth !== undefined && areaWidth > 0
                ? Math.max(1, areaWidth - (stop.shown.length > 1 ? 24 : 0))
                : undefined;
            const pictureMaxWidth =
              usableWidth === undefined
                ? undefined
                : stop.shown.length === 1
                  ? usableWidth
                  : Math.max(
                      1,
                      Math.floor(
                        usableWidth * (side === "desktop" ? DESKTOP_SHARE : 1 - DESKTOP_SHARE),
                      ),
                    );
            return (
              <ViewerPicture
                key={file.name}
                ref={place === 0 ? firstRef : secondRef}
                pins={pins}
                seq={seq}
                file={file}
                side={side}
                title={title}
                widthShare={
                  stop.shown.length === 1
                    ? 0.8
                    : side === "desktop"
                      ? DESKTOP_SHARE * 0.8
                      : (1 - DESKTOP_SHARE) * 0.8
                }
                maxWidth={pictureMaxWidth}
                card={card?.file === file.name ? card : null}
                onCard={changeCard}
                onLeaveCard={leaveCard}
                onPin={(point) => startPin(file.name, point)}
              />
            );
          })}
        </div>
        {stops.length > 1 ? (
          <>
            <Button
              size="icon"
              variant="media-navigation"
              className="start-2 top-1/2 -translate-y-1/2"
              aria-label={gt`Previous picture`}
              onClick={() => move(-1)}
            >
              <ChevronLeftIcon className="size-5" />
            </Button>
            <Button
              size="icon"
              variant="media-navigation"
              className="end-2 top-1/2 -translate-y-1/2"
              aria-label={gt`Next picture`}
              onClick={() => move(1)}
            >
              <ChevronRightIcon className="size-5" />
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function ViewerPicture({
  pins,
  seq,
  file,
  side,
  title,
  widthShare,
  maxWidth,
  card,
  onCard,
  onLeaveCard,
  onPin,
  ref,
}: {
  readonly pins: MailPins;
  readonly seq: number;
  readonly file: MailFileView;
  readonly side: Side;
  readonly title: string;
  readonly widthShare: number;
  readonly maxWidth?: number | undefined;
  readonly card: PinCard | null;
  readonly onCard: (card: PinCard | null) => void;
  readonly onLeaveCard: () => void;
  readonly onPin: (point: { readonly x: number; readonly y: number }) => void;
  readonly ref: Ref<ZoomableImageHandle>;
}) {
  const gt = useGT();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const { environmentId, mailId } = pins.mailRef;
  const resource =
    file.state === "here" ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const) : null;
  const asset = useShownImageAssetUrlState(
    environmentId,
    resource,
    useAssetUrlState(environmentId, resource),
  );
  const src = asset._tag === "Success" ? asset.url : null;
  const problem =
    file.state === "arriving"
      ? gt`This picture is still on its way.`
      : file.state === "failed"
        ? gt`This picture didn't arrive.`
        : file.state === "left_with_sender"
          ? gt`The mailbox machine is out of space, so this picture stayed with its sender.`
          : asset._tag === "Failure" || (src !== null && failedSrc === src)
            ? gt`This picture couldn't be loaded.`
            : null;
  return (
    <figure
      className="flex min-w-0 flex-col items-center gap-2 [--arrows-width:0rem] sm:[--arrows-width:6rem]"
      style={
        {
          "--media-width":
            maxWidth !== undefined
              ? `${Math.max(1, Math.floor(maxWidth))}px`
              : `calc((92vw - var(--arrows-width)) * ${widthShare})`,
        } as CSSProperties
      }
    >
      {side === "only" ? null : (
        <figcaption className="text-xs text-white/60">
          {side === "desktop" ? <T>Desktop</T> : <T>Mobile</T>}
        </figcaption>
      )}
      {problem !== null ? (
        <div
          role="alert"
          className="flex h-48 w-(--media-width) max-w-lg items-center justify-center rounded-lg border border-white/10 p-6 text-center text-sm text-white/70"
        >
          {problem}
        </div>
      ) : src === null ? (
        <div
          aria-busy="true"
          className="h-48 w-(--media-width) max-w-lg rounded-lg border border-white/10"
        />
      ) : mailFileShows(file) === "video" ? (
        <MediaVideoPlayer
          src={src}
          label={title}
          autoPlay
          preload="metadata"
          className="max-w-(--media-width)"
          videoClassName="aspect-auto max-h-[calc(100dvh-10rem)] w-auto max-w-(--media-width) rounded-lg"
        />
      ) : (
        <ZoomableImage
          key={`${widthShare} ${src}`}
          ref={ref}
          src={src}
          name={side === "mobile" ? gt`${{ title }} (Mobile)` : title}
          mimeType={file.mimeType}
          widthShare={widthShare}
          maxWidth={maxWidth}
          onError={() => setFailedSrc(src)}
          onPin={pins.canComment ? onPin : undefined}
        >
          <MailPinLayer
            pins={pins}
            seq={seq}
            file={file.name}
            side={side}
            title={title}
            card={card}
            onCard={onCard}
            onLeaveCard={onLeaveCard}
          />
        </ZoomableImage>
      )}
    </figure>
  );
}

function MailPinLayer({
  pins,
  seq,
  file,
  side,
  title,
  card,
  onCard,
  onLeaveCard,
}: {
  readonly pins: MailPins;
  readonly seq: number;
  readonly file: string;
  readonly side: Side;
  readonly title: string;
  readonly card: PinCard | null;
  readonly onCard: (card: PinCard | null) => void;
  readonly onLeaveCard: () => void;
}) {
  const gt = useGT();
  const { sent, waiting } = mailPinsOn(pins.messages, pins.comments, { seq, file });
  const isInCard = ({ id }: MailPin) => id === card?.id;
  const next = Math.max(0, ...[...sent, ...waiting].map(({ pin }) => pin)) + 1;
  const number = [...sent, ...waiting].find(isInCard)?.pin ?? next;
  const heading =
    side === "desktop"
      ? gt`Pin ${{ number }} · ${{ title }} (Desktop)`
      : side === "mobile"
        ? gt`Pin ${{ number }} · ${{ title }} (Mobile)`
        : gt`Pin ${{ number }} · ${{ title }}`;
  const sentInCard = sent.find(isInCard);
  const isWaiting = waiting.some(isInCard);
  const marker = (isSent: boolean) => (pin: MailPin) => (
    <PinMarker
      key={pin.id}
      x={pin.x}
      y={pin.y}
      number={pin.pin}
      quiet={isSent}
      active={isInCard(pin)}
      label={gt`Pin ${{ number: pin.pin }}: ${{ comment: pin.text }}`}
      onOpen={() => {
        if (isInCard(pin)) return;
        onLeaveCard();
        onCard({ ...pin, file, openedWith: pin.text });
      }}
    />
  );
  const save = (text: string) => {
    if (card === null) return;
    pins.save({ id: card.id, seq, file, x: card.x, y: card.y, text });
    onCard(null);
  };
  return (
    <div className="pointer-events-none absolute inset-0 *:pointer-events-auto">
      {sent.map(marker(true))}
      {waiting.map(marker(false))}
      {card !== null && !isWaiting && sentInCard === undefined ? (
        <PinMarker x={card.x} y={card.y} number={number} active label={gt`New pin ${{ number }}`} />
      ) : null}
      {card === null ? null : (
        <PinCardBeside
          key={card.id}
          x={card.x}
          y={card.y}
          finalFocus={false}
          opaque
          onClose={(reason) => (reason === "escape-key" ? onCard(null) : onLeaveCard())}
        >
          <div className="flex min-h-9 items-center justify-between gap-2 px-3 pt-1 text-xs font-medium text-muted-foreground">
            <span className="min-w-0 wrap-anywhere">{heading}</span>
            {isWaiting && pins.canComment ? (
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Delete pin`}
                onClick={() => {
                  pins.remove([card.id]);
                  onCard(null);
                }}
              >
                <Trash2 className="size-3" />
              </Button>
            ) : null}
          </div>
          {sentInCard !== undefined || !pins.canComment ? (
            <p
              className="max-h-[min(24rem,60vh)] overflow-y-auto px-3 pb-3 text-sm whitespace-pre-wrap wrap-anywhere"
              dir={textDirection((sentInCard ?? card).text)}
            >
              {(sentInCard ?? card).text}
            </p>
          ) : (
            <DiffCommentAnnotation
              kind="draft"
              rangeLabel={`pin ${number}`}
              text={card.text}
              onTextChange={(text) =>
                onCard({ ...card, text: text.slice(0, MAIL_COMMENT_MAX_CHARS) })
              }
              placeholder={gt`Comment on this spot…`}
              submitLabel={gt`Save comment`}
              shortcutHint=""
              onCancel={() => onCard(null)}
              onComment={save}
            />
          )}
        </PinCardBeside>
      )}
    </div>
  );
}
