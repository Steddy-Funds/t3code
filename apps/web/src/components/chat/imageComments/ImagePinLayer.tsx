import type { CommentedImage } from "@t3tools/contracts";
import { commentedImageKey, type ImageCommentThread } from "@t3tools/shared/reviewNote";
import { T, useGT } from "gt-react";
import { Trash2 } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { DiffCommentAnnotation } from "~/components/diffs/DiffCommentAnnotation";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { nextPinNumber, pendingPinNumber, type PendingImagePin } from "~/imageComments";
import { cn, randomUUID } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import type { ImageComments } from "./ImageCommentsContext";

export type OpenPin =
  | { readonly kind: "new"; readonly x: number; readonly y: number }
  | { readonly kind: "pending"; readonly id: string }
  | { readonly kind: "sent"; readonly id: string };

interface PinSurfaceProps {
  readonly comments: ImageComments;
  readonly image: CommentedImage;
  readonly name: string;
  readonly src: string | null;
  readonly open: OpenPin | null;
  readonly onOpenChange: (open: OpenPin | null) => void;
}

function PinMarker(props: {
  readonly x: number;
  readonly y: number;
  readonly number: number;
  readonly state: "new" | "pending" | "sent";
  readonly answered?: boolean;
  readonly active: boolean;
  readonly label: string;
  readonly onOpen?: () => void;
}) {
  return (
    <button
      type="button"
      data-pin-layer-item
      aria-label={props.label}
      aria-expanded={props.active}
      className={cn(
        "absolute z-10 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full font-semibold text-xs shadow-md ring-2 ring-white outline-none focus-visible:ring-ring",
        props.state === "sent"
          ? "bg-primary text-primary-foreground"
          : "border-2 border-primary border-dashed bg-background text-foreground",
        props.active && "scale-110",
      )}
      style={{ left: `${props.x * 100}%`, top: `${props.y * 100}%` }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        props.onOpen?.();
      }}
    >
      {props.number}
      {props.answered ? (
        <span className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-success ring-1 ring-white" />
      ) : null}
    </button>
  );
}

const pinCardPointerProps = {
  onPointerDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  // Arrow keys move the caret here, not to the next image.
  onKeyDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
};

/**
 * A card beside a pin, in a popover: the image's scroll box would clip a card placed inside it,
 * and the popover flips and shifts to stay on screen.
 */
function PinCardBeside(props: {
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  return (
    <>
      <span
        ref={anchorRef}
        aria-hidden="true"
        className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2"
        style={{ left: `${props.x * 100}%`, top: `${props.y * 100}%` }}
      />
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) props.onClose();
        }}
      >
        <PopoverPopup
          anchor={anchorRef}
          side="right"
          align="start"
          sideOffset={10}
          width="md"
          padding="none"
        >
          <div data-pin-layer-item role="group" {...pinCardPointerProps}>
            {props.children}
          </div>
        </PopoverPopup>
      </Popover>
    </>
  );
}

function SentPinThread(props: {
  readonly comments: ImageComments;
  readonly thread: ImageCommentThread;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const conversation = props.comments.conversationOf(props.thread.id);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const send = async (text: string) => {
    setSending(true);
    const sent = await props.comments.sendFollowUp(props.thread, text);
    setSending(false);
    if (sent) setReply("");
  };
  return (
    <div className="flex max-h-[min(24rem,60vh)] flex-col">
      <ol className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2.5 text-sm">
        <li>
          <span className="text-2xs text-muted-foreground">
            <T>You</T>
          </span>
          <p className="whitespace-pre-wrap" dir={textDirection(props.thread.comment)}>
            {props.thread.comment}
          </p>
        </li>
        {conversation.map((entry) => (
          <li key={entry.id}>
            <span className="text-2xs text-muted-foreground">
              {entry.kind === "reply" ? gt("Agent") : gt("You")}
            </span>
            <p className="whitespace-pre-wrap" dir={textDirection(entry.text)}>
              {entry.text}
            </p>
          </li>
        ))}
      </ol>
      <div className="border-t">
        <DiffCommentAnnotation
          kind="draft"
          rangeLabel={`pin ${props.thread.anchor.pin}`}
          text={reply}
          onTextChange={setReply}
          placeholder={gt("Reply…")}
          submitLabel={gt("Reply")}
          pending={sending}
          focusOnMount={false}
          onCancel={props.onClose}
          onComment={(text) => void send(text)}
        />
      </div>
    </div>
  );
}

/** A pending pin's editor: changes are kept only on Done or Send now. */
function PendingPinEditor(props: {
  readonly comments: ImageComments;
  readonly pin: PendingImagePin;
  readonly number: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { comments, pin, onClose } = props;
  const [text, setText] = useState(pin.text);
  return (
    <>
      <div className="flex items-center justify-between border-b px-3 py-1.5 text-2xs text-muted-foreground">
        <span>{gt("Pending pin {number}", { number: props.number })}</span>
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt("Delete pin")}
          onClick={() => {
            comments.pending.remove([pin.id]);
            onClose();
          }}
        >
          <Trash2 className="size-3" />
        </Button>
      </div>
      <DiffCommentAnnotation
        kind="draft"
        rangeLabel={`pin ${props.number}`}
        text={text}
        onTextChange={setText}
        submitLabel={gt("Done")}
        shortcutHint={<T>⌘/Ctrl Enter to keep</T>}
        pending={comments.sending}
        onCancel={onClose}
        onComment={(value) => {
          comments.pending.update(pin.id, { text: value });
          onClose();
        }}
        secondaryAction={{
          label: gt("Send now"),
          shiftEnter: true,
          onAction: (value) => {
            comments.pending.update(pin.id, { text: value });
            onClose();
            void comments.sendPins([{ ...pin, text: value }]);
          },
        }}
      />
    </>
  );
}

function NewPinEditor(props: PinSurfaceProps & { readonly x: number; readonly y: number }) {
  const gt = useGT();
  const { comments } = props;
  const [draft, setDraft] = useState("");
  const number = nextPinNumber(comments.groupOf(props.image));
  const add = (text: string): PendingImagePin | null => {
    if (!text.trim()) return null;
    const pin: PendingImagePin = {
      id: randomUUID(),
      image: props.image,
      name: props.name,
      x: props.x,
      y: props.y,
      text: text.trim(),
      ...(props.src ? { src: props.src } : {}),
    };
    comments.pending.add(pin);
    props.onOpenChange(null);
    return pin;
  };
  return (
    <DiffCommentAnnotation
      kind="draft"
      rangeLabel={`pin ${number}`}
      text={draft}
      onTextChange={setDraft}
      placeholder={gt("Comment on this spot…")}
      submitLabel={gt("Add")}
      shortcutHint={<T>⌘/Ctrl Enter to add</T>}
      pending={comments.sending}
      onCancel={() => props.onOpenChange(null)}
      onComment={(text) => void add(text)}
      secondaryAction={{
        label: gt("Send now"),
        shiftEnter: true,
        onAction: (text) => {
          const pin = add(text);
          if (pin) void comments.sendPins([pin]);
        },
      }}
    />
  );
}

/** What an open pin shows: a new pin's editor, a pending pin's editor, or a sent pin's thread. */
export function PinCardContent(props: PinSurfaceProps) {
  const { comments, open, onOpenChange } = props;
  const group = comments.groupOf(props.image);
  const close = () => onOpenChange(null);
  if (open === null) return null;
  if (open.kind === "new") {
    return <NewPinEditor key={`${open.x}:${open.y}`} {...props} x={open.x} y={open.y} />;
  }
  if (open.kind === "pending") {
    const pin = group?.pending.find((candidate) => candidate.id === open.id);
    if (!group || !pin) return null;
    return (
      <PendingPinEditor
        key={pin.id}
        comments={comments}
        pin={pin}
        number={pendingPinNumber(group, pin.id)}
        onClose={close}
      />
    );
  }
  const thread = group?.sent.find((candidate) => candidate.id === open.id);
  if (!thread) return null;
  return <SentPinThread key={thread.id} comments={comments} thread={thread} onClose={close} />;
}

/** Where the open pin sits, for a card placed beside it. */
function openPinPoint(props: PinSurfaceProps): { x: number; y: number } | null {
  const { open } = props;
  if (open === null) return null;
  if (open.kind === "new") return open;
  const group = props.comments.groupOf(props.image);
  if (open.kind === "pending") return group?.pending.find((pin) => pin.id === open.id) ?? null;
  const thread = group?.sent.find((candidate) => candidate.id === open.id);
  return thread ? thread.anchor : null;
}

/**
 * Pins over one image: sent ones with their threads, pending ones to edit or send. With
 * `card: "beside"` the open pin's card floats next to it; otherwise the host renders
 * `PinCardContent` where it has room.
 */
export function ImagePinLayer(props: PinSurfaceProps & { readonly card: "beside" | "host" }) {
  const gt = useGT();
  const { comments, open, onOpenChange } = props;
  const group = comments.groupOf(props.image);
  const sent = group?.sent ?? [];
  const pending = group?.pending ?? [];
  const point = props.card === "beside" ? openPinPoint(props) : null;
  return (
    <div className="pointer-events-none absolute inset-0 [&>*]:pointer-events-auto">
      {sent.map((thread) => (
        <PinMarker
          key={thread.id}
          x={thread.anchor.x}
          y={thread.anchor.y}
          number={thread.anchor.pin}
          state="sent"
          answered={comments.conversationOf(thread.id).some((entry) => entry.kind === "reply")}
          active={open?.kind === "sent" && open.id === thread.id}
          label={gt("Pin {number}: {comment}", {
            number: thread.anchor.pin,
            comment: thread.comment,
          })}
          onOpen={() => onOpenChange({ kind: "sent", id: thread.id })}
        />
      ))}
      {group
        ? pending.map((pin) => (
            <PinMarker
              key={pin.id}
              x={pin.x}
              y={pin.y}
              number={pendingPinNumber(group, pin.id)}
              state="pending"
              active={open?.kind === "pending" && open.id === pin.id}
              label={gt("Pending pin {number}: {comment}", {
                number: pendingPinNumber(group, pin.id),
                comment: pin.text,
              })}
              onOpen={() => onOpenChange({ kind: "pending", id: pin.id })}
            />
          ))
        : null}
      {open?.kind === "new" ? (
        <PinMarker
          x={open.x}
          y={open.y}
          number={nextPinNumber(group)}
          state="new"
          active
          label={gt("New pin {number}", { number: nextPinNumber(group) })}
        />
      ) : null}
      {point ? (
        <PinCardBeside x={point.x} y={point.y} onClose={() => onOpenChange(null)}>
          <PinCardContent {...props} />
        </PinCardBeside>
      ) : null}
    </div>
  );
}

/** A card in the flow of its host, for a surface too narrow to float one beside a pin. */
export function PinCardInFlow(props: { readonly children: ReactNode }) {
  return (
    <div
      data-pin-layer-item
      className="overflow-hidden rounded-lg border bg-popover text-popover-foreground"
      {...pinCardPointerProps}
    >
      {props.children}
    </div>
  );
}

/** "3 pending · Send 3" for every pending pin of the thread, or nothing when none wait. */
export function PendingPinsBar(props: {
  readonly comments: ImageComments;
  readonly className?: string;
}) {
  const gt = useGT();
  const { pins } = props.comments.pending;
  if (pins.length === 0) return null;
  const images = new Set(pins.map((pin) => commentedImageKey(pin.image))).size;
  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-md bg-black/70 px-2 py-1 text-white text-xs",
        props.className,
      )}
    >
      <span>
        {images > 1
          ? gt("{count} pending pins on {images} images", { count: pins.length, images })
          : gt("{count, plural, one {# pending pin} other {# pending pins}}", {
              count: pins.length,
            })}
      </span>
      <Button
        size="xs"
        disabled={props.comments.sending}
        onClick={() => void props.comments.sendPins(pins)}
      >
        {gt("{count, plural, one {Send # pin} other {Send # pins}}", { count: pins.length })}
      </Button>
    </div>
  );
}
