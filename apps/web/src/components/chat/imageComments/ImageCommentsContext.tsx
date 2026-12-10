import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ImageCommentThread } from "@t3tools/shared/reviewNote";
import { createContext, use, useState, type ReactNode } from "react";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import {
  commentedImageSource,
  drawMarkedCopy,
  imageCommentTarget,
  pendingPinNumber,
  pinFollowUpComment,
  pinReviewComment,
  useThreadImageComments,
  type CommentedImageGroup,
  type PendingImagePin,
} from "~/imageComments";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { randomUUID } from "~/lib/utils";

import type { ReviewSendOutcome } from "../composerSend.logic";

type SendReviewComments = (
  comments: ReadonlyArray<ReviewCommentContext>,
  options?: {
    readonly images?: ReadonlyArray<ComposerImageAttachment>;
    readonly keepOutOfDraft?: boolean;
  },
) => Promise<ReviewSendOutcome>;

interface ImageCommentsBinding {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly send: SendReviewComments;
}

const ImageCommentsContext = createContext<ImageCommentsBinding | null>(null);

/** Lets the image viewer and the Images panel pin comments on the thread's images. */
export function ImageCommentsProvider(props: {
  readonly binding: ImageCommentsBinding | null;
  readonly children: ReactNode;
}) {
  return <ImageCommentsContext value={props.binding}>{props.children}</ImageCommentsContext>;
}

const succeeded = (outcome: ReviewSendOutcome) =>
  outcome.status === "dispatched" || outcome.status === "queued";

/** Pins on this thread's images, and the sends that take them to its agent. Null where pins are off. */
export function useImageComments() {
  const binding = use(ImageCommentsContext);
  const comments = useThreadImageComments(binding?.threadRef ?? null);
  const [sending, setSending] = useState(false);
  if (binding === null) return null;
  const target = imageCommentTarget(binding.threadRef);

  /** One message with these pending pins, a marked copy of each image they sit on. */
  const sendPins = async (pins: ReadonlyArray<PendingImagePin>) => {
    if (pins.length === 0 || sending) return;
    setSending(true);
    try {
      const sentComments: ReviewCommentContext[] = [];
      const images: ComposerImageAttachment[] = [];
      const byImage = new Map<string, { group: CommentedImageGroup; pins: PendingImagePin[] }>();
      for (const pin of pins) {
        const group = comments.groupOf(pin.image);
        if (!group) continue;
        const entry = byImage.get(group.imageKey) ?? { group, pins: [] };
        entry.pins.push(pin);
        byImage.set(group.imageKey, entry);
      }
      for (const { group, pins: imagePins } of byImage.values()) {
        const numbered = imagePins.map((pin) => ({ pin, number: pendingPinNumber(group, pin.id) }));
        const src = imagePins.find((pin) => pin.src)?.src;
        const markedId = `pins-${randomUUID()}`;
        const marked = src
          ? await drawMarkedCopy({
              id: markedId,
              src,
              name: group.name,
              pins: [
                ...group.sent.map((thread) => ({
                  x: thread.anchor.x,
                  y: thread.anchor.y,
                  number: thread.anchor.pin,
                })),
                ...numbered.map(({ pin, number }) => ({ x: pin.x, y: pin.y, number })),
              ],
            })
          : null;
        if (marked) images.push(marked);
        for (const { pin, number } of numbered) {
          sentComments.push(
            pinReviewComment({ pin, number, markedContextId: marked ? markedId : undefined }),
          );
        }
      }
      const outcome = await binding.send(sentComments, { images, keepOutOfDraft: true });
      if (succeeded(outcome)) comments.pending.remove(pins.map((pin) => pin.id));
      else for (const image of images) URL.revokeObjectURL(image.previewUrl);
    } finally {
      setSending(false);
    }
  };

  /** A follow-up under a sent pin, sent at once. Resolves to whether it went. */
  const sendFollowUp = async (thread: ImageCommentThread, text: string) => {
    if (!text.trim()) return false;
    const outcome = await binding.send(
      [pinFollowUpComment({ id: randomUUID(), thread, text })],
      { keepOutOfDraft: true },
    );
    return succeeded(outcome);
  };

  return {
    ...comments,
    threadRef: binding.threadRef,
    targetRef: target,
    workspaceRoot: binding.workspaceRoot,
    sourceOf: (group: Pick<CommentedImageGroup, "image">) =>
      commentedImageSource(group.image, {
        threadId: target.threadId,
        workspaceRoot: binding.workspaceRoot,
      }),
    sending,
    sendPins,
    sendFollowUp,
  };
}

export type ImageComments = NonNullable<ReturnType<typeof useImageComments>>;
