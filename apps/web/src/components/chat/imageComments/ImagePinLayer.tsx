import type { CommentedImage } from "@t3tools/contracts";
import { commentedImageKey, type ImageCommentThread } from "@t3tools/shared/reviewNote";
import { T, useGT } from "gt-react";
import { Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";

import { DiffCommentAnnotation } from "~/components/diffs/DiffCommentAnnotation";
import { Button } from "~/components/ui/button";
import { pendingPinNumber, type PendingImagePin } from "~/imageComments";
import { randomUUID } from "~/lib/utils";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import type { ImageComments } from "./ImageCommentsContext";

export type OpenPin =
  | { readonly kind: "new"; readonly x: number; readonly y: number }
  | { readonly kind: "pending"; readonly id: string }
  | { readonly kind: "sent"; readonly id: string };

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

/** A card beside a pin, on whichever side has room. */
function PinCard(props: { readonly x: number; readonly y: number; readonly children: ReactNode }) {
  return (
    <div
      data-pin-layer-item
      role="dialog"
      className="absolute z-20 w-72 max-w-[80vw] overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-xl"
      style={{
        ...(props.x > 0.6
          ? { right: `calc(${(1 - props.x) * 100}% + 18px)` }
          : { left: `calc(${props.x * 100}% + 18px)` }),
        ...(props.y > 0.6
          ? { bottom: `calc(${(1 - props.y) * 100}% - 12px)` }
          : { top: `calc(${props.y * 100}% - 12px)` }),
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // Arrow keys move the caret here, not to the next image.
        event.stopPropagation();
      }}
    >
      {props.children}
    </div>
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

/** Pins over one image in the viewer: sent ones with their threads, pending ones to edit or send. */
export function ImagePinLayer(props: {
  readonly comments: ImageComments;
  readonly image: CommentedImage;
  readonly name: string;
  readonly src: string;
  readonly open: OpenPin | null;
  readonly onOpenChange: (open: OpenPin | null) => void;
}) {
  const gt = useGT();
  const { comments, open, onOpenChange } = props;
  const group = comments.groupOf(props.image);
  const [draft, setDraft] = useState("");
  const close = () => {
    setDraft("");
    onOpenChange(null);
  };
  const sent = group?.sent ?? [];
  const pending = group?.pending ?? [];
  const nextNumber = sent.length + pending.length + 1;

  const addPending = (text: string): PendingImagePin | null => {
    if (open?.kind !== "new" || !text.trim()) return null;
    const pin: PendingImagePin = {
      id: randomUUID(),
      image: props.image,
      name: props.name,
      x: open.x,
      y: open.y,
      text: text.trim(),
      src: props.src,
    };
    comments.pending.add(pin);
    close();
    return pin;
  };

  const openPending = open?.kind === "pending" ? pending.find((pin) => pin.id === open.id) : null;
  const openSent = open?.kind === "sent" ? sent.find((thread) => thread.id === open.id) : null;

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
          active={openSent?.id === thread.id}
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
              active={openPending?.id === pin.id}
              label={gt("Pending pin {number}: {comment}", {
                number: pendingPinNumber(group, pin.id),
                comment: pin.text,
              })}
              onOpen={() => onOpenChange({ kind: "pending", id: pin.id })}
            />
          ))
        : null}
      {open?.kind === "new" ? (
        <>
          <PinMarker
            x={open.x}
            y={open.y}
            number={nextNumber}
            state="new"
            active
            label={gt("New pin {number}", { number: nextNumber })}
          />
          <PinCard x={open.x} y={open.y}>
            <DiffCommentAnnotation
              kind="draft"
              rangeLabel={`pin ${nextNumber}`}
              text={draft}
              onTextChange={setDraft}
              placeholder={gt("Comment on this spot…")}
              submitLabel={gt("Add")}
              shortcutHint={<T>⌘/Ctrl Enter to add</T>}
              pending={comments.sending}
              onCancel={close}
              onComment={(text) => void addPending(text)}
              secondaryAction={{
                label: gt("Send now"),
                shiftEnter: true,
                onAction: (text) => {
                  const pin = addPending(text);
                  if (pin) void comments.sendPins([pin]);
                },
              }}
            />
          </PinCard>
        </>
      ) : null}
      {openPending && group ? (
        <PinCard x={openPending.x} y={openPending.y}>
          <div className="flex items-center justify-between border-b px-3 py-1.5 text-2xs text-muted-foreground">
            <span>
              {gt("Pending pin {number}", { number: pendingPinNumber(group, openPending.id) })}
            </span>
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt("Delete pin")}
              onClick={() => {
                comments.pending.remove([openPending.id]);
                close();
              }}
            >
              <Trash2 className="size-3" />
            </Button>
          </div>
          <DiffCommentAnnotation
            kind="draft"
            rangeLabel={`pin ${pendingPinNumber(group, openPending.id)}`}
            text={openPending.text}
            onTextChange={(text) => comments.pending.update(openPending.id, { text })}
            submitLabel={gt("Done")}
            shortcutHint={<T>⌘/Ctrl Enter to keep</T>}
            pending={comments.sending}
            onCancel={close}
            onComment={close}
            secondaryAction={{
              label: gt("Send now"),
              shiftEnter: true,
              onAction: () => {
                close();
                void comments.sendPins([openPending]);
              },
            }}
          />
        </PinCard>
      ) : null}
      {openSent ? (
        <PinCard x={openSent.anchor.x} y={openSent.anchor.y}>
          <SentPinThread comments={comments} thread={openSent} onClose={close} />
        </PinCard>
      ) : null}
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
