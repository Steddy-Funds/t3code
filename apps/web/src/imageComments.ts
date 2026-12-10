import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import {
  CommentedImage,
  type AssetResource,
  type ImageCommentAnchor,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import {
  commentedImageKey,
  imageCommentSectionId,
  type ImageCommentThread,
  type ReviewThreadEntry,
} from "@t3tools/shared/reviewNote";
import * as Schema from "effect/Schema";

import type { ComposerImageAttachment } from "./composerDraftStore";
import { useLocalStorage } from "./hooks/useLocalStorage";
import type { ReviewCommentContext } from "./reviewCommentContext";
import { useThreadReviewNotes } from "./reviewNotes";

/**
 * The thread a pin goes to and is read from. The thread itself for now; a hidden side chat
 * that triages pins for the thread can take its place here.
 */
export const imageCommentTarget = (ref: ScopedThreadRef): ScopedThreadRef => ref;

const PendingImagePin = Schema.Struct({
  id: Schema.String,
  image: CommentedImage,
  name: Schema.String,
  x: Schema.Number,
  y: Schema.Number,
  text: Schema.String,
  /** Where the viewer last read the image, for the marked copy a send draws. */
  src: Schema.optional(Schema.String),
});
export type PendingImagePin = typeof PendingImagePin.Type;

const PendingImagePins = Schema.Array(PendingImagePin);
const NO_PENDING_PINS: ReadonlyArray<PendingImagePin> = [];

/** Pins written and not sent yet: per thread, in this browser, kept across reloads. */
function usePendingImagePins(ref: ScopedThreadRef | null) {
  const [pins, setPins] = useLocalStorage(
    `t3code.pendingImagePins:${ref ? scopedThreadKey(imageCommentTarget(ref)) : ""}`,
    NO_PENDING_PINS,
    PendingImagePins,
  );
  return {
    pins,
    add: (pin: PendingImagePin) => {
      if (ref) setPins((current) => [...current, pin]);
    },
    update: (id: string, patch: Partial<Pick<PendingImagePin, "text" | "x" | "y">>) => {
      if (ref)
        setPins((current) => current.map((pin) => (pin.id === id ? { ...pin, ...patch } : pin)));
    },
    remove: (ids: ReadonlyArray<string>) => {
      if (ref) setPins((current) => current.filter((pin) => !ids.includes(pin.id)));
    },
  };
}

export interface CommentedImageGroup {
  readonly imageKey: string;
  readonly image: CommentedImage;
  readonly name: string;
  readonly sent: ReadonlyArray<ImageCommentThread>;
  readonly pending: ReadonlyArray<PendingImagePin>;
}

const NO_CONVERSATION: ReadonlyArray<ReviewThreadEntry> = [];

/** The thread's commented images, newest activity last, with their sent and pending pins. */
export function useThreadImageComments(ref: ScopedThreadRef | null) {
  const target = ref ? imageCommentTarget(ref) : null;
  const { imageThreads, conversations } = useThreadReviewNotes(target);
  const pending = usePendingImagePins(ref);
  const groups = new Map<string, CommentedImageGroup>();
  const groupOf = (image: CommentedImage, name: string) => {
    const imageKey = commentedImageKey(image);
    const existing = groups.get(imageKey);
    if (existing) return existing;
    const group = { imageKey, image, name, sent: [], pending: [] };
    groups.set(imageKey, group);
    return group;
  };
  for (const thread of imageThreads) {
    const group = groupOf(thread.anchor.image, thread.anchor.name);
    groups.set(group.imageKey, { ...group, sent: [...group.sent, thread] });
  }
  for (const pin of pending.pins) {
    const group = groupOf(pin.image, pin.name);
    groups.set(group.imageKey, { ...group, pending: [...group.pending, pin] });
  }
  return {
    groups: [...groups.values()],
    groupOf: (image: CommentedImage | undefined) =>
      image ? groups.get(commentedImageKey(image)) : undefined,
    conversationOf: (threadId: string) => conversations.get(threadId) ?? NO_CONVERSATION,
    pending,
  };
}

/** The number a pending pin shows: after the image's sent pins, in the order it was written. */
export function pendingPinNumber(group: CommentedImageGroup, pinId: string): number {
  return group.sent.length + group.pending.findIndex((pin) => pin.id === pinId) + 1;
}

/** The review comment a pending pin becomes when sent. */
export function pinReviewComment(input: {
  readonly pin: PendingImagePin;
  readonly number: number;
  readonly markedContextId?: string | undefined;
}): ReviewCommentContext {
  const { pin } = input;
  const image: ImageCommentAnchor = {
    image: pin.image,
    name: pin.name,
    x: Math.min(1, Math.max(0, pin.x)),
    y: Math.min(1, Math.max(0, pin.y)),
    pin: input.number,
    ...(input.markedContextId === undefined
      ? {}
      : { markedContextId: toKindScopedComposerContextId("image", input.markedContextId) }),
  };
  return {
    id: pin.id,
    sectionId: imageCommentSectionId(pin.image),
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the review comment record sent to the agent
    sectionTitle: "Image comment",
    filePath: pin.name,
    startIndex: 0,
    endIndex: 0,
    rangeLabel: `pin ${input.number}`,
    text: pin.text.trim(),
    diff: "",
    image,
  };
}

/** A follow-up the user writes under a sent pin. */
export function pinFollowUpComment(input: {
  readonly id: string;
  readonly thread: ImageCommentThread;
  readonly text: string;
}): ReviewCommentContext {
  const { thread } = input;
  const { markedContextId: _marked, ...anchor } = thread.anchor;
  return {
    id: input.id,
    sectionId: thread.sectionId,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the review comment record sent to the agent
    sectionTitle: "Image comment thread",
    filePath: anchor.name,
    startIndex: 0,
    endIndex: 0,
    rangeLabel: `pin ${anchor.pin}`,
    text: input.text.trim(),
    diff: "",
    image: anchor,
  };
}

/** The asset or direct URL a commented image is read from, when it can be read here. */
export function commentedImageSource(
  image: CommentedImage,
  input: { readonly threadId?: ThreadId | undefined; readonly workspaceRoot?: string | undefined },
): { readonly url: string } | { readonly resource: AssetResource } | null {
  switch (image.source) {
    case "attachment":
      return { resource: { _tag: "attachment", attachmentId: image.attachmentId } };
    case "file":
    case "url": {
      const media = resolveMediaSource(image.source === "file" ? image.path : image.url, {
        threadId: input.threadId,
        workspaceRoot: input.workspaceRoot,
        imageEmbed: true,
      });
      if (media === null || media.access === "unavailable") return null;
      return media.access === "direct" ? { url: media.uri } : { resource: media.resource };
    }
    case "tool-output":
      return null;
  }
}

const MARKED_COPY_MAX_EDGE = 2048;

/**
 * The image with its pins drawn on and numbered, for the agent to see where each one sits.
 * Null when the browser cannot read the image's pixels (another origin without CORS).
 */
export async function drawMarkedCopy(input: {
  readonly id: string;
  readonly src: string;
  readonly name: string;
  readonly pins: ReadonlyArray<{ readonly x: number; readonly y: number; readonly number: number }>;
}): Promise<ComposerImageAttachment | null> {
  try {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = input.src;
    await image.decode();
    const scale = Math.min(
      1,
      MARKED_COPY_MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight, 1),
    );
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(image, 0, 0, width, height);
    const radius = Math.max(12, Math.round(Math.min(width, height) * 0.018));
    for (const pin of input.pins) {
      const x = pin.x * width;
      const y = pin.y * height;
      context.beginPath();
      context.arc(x, y, radius, 0, Math.PI * 2);
      context.fillStyle = "#e11d48";
      context.fill();
      context.lineWidth = Math.max(2, radius / 6);
      context.strokeStyle = "#ffffff";
      context.stroke();
      context.fillStyle = "#ffffff";
      context.font = `bold ${Math.round(radius * 1.1)}px system-ui, sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(String(pin.number), x, y + 1);
    }
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return null;
    const baseName = input.name.replace(/\.[^.]+$/u, "") || "image";
    const file = new File([blob], `${baseName}-pins.png`, { type: "image/png" });
    return {
      type: "image",
      id: input.id,
      name: file.name,
      mimeType: "image/png",
      sizeBytes: file.size,
      previewUrl: URL.createObjectURL(file),
      file,
    };
  } catch {
    // A tainted canvas or an image that no longer loads: the pins still go, as words.
    return null;
  }
}
