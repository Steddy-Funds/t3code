import * as Equal from "effect/Equal";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import {
  CommentedImage,
  ImageCommentAnchor,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type AssetResource,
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
import { create } from "zustand";

import type { ReviewSendOutcome } from "./components/chat/composerSend.logic";
import type { ComposerImageAttachment } from "./composerDraftStore";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "./hooks/useLocalStorage";
import { randomUUID } from "./lib/utils";
import type { ReviewCommentContext } from "./reviewCommentContext";
import { useThreadReviewNotes } from "./reviewNotes";

/**
 * The thread a pin goes to and is read from. The thread itself for now; a hidden side chat
 * that triages pins for the thread can take its place here.
 */
export const imageCommentTarget = (ref: ScopedThreadRef): ScopedThreadRef => ref;

export const IMAGE_COMMENTS_DEBOUNCE_MS = 45_000;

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

// Keep the original pin shape and storage key. A reply carries its anchor even if the
// opening message is outside the loaded history after a reload.
const PendingImageReply = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  thread: Schema.Struct({
    id: Schema.String,
    sectionId: Schema.String,
    anchor: ImageCommentAnchor,
  }),
});
type PendingImageReply = typeof PendingImageReply.Type;
const PendingImageComments = Schema.Array(Schema.Union([PendingImagePin, PendingImageReply]));
type PendingImageComments = typeof PendingImageComments.Type;
const NO_PENDING: PendingImageComments = [];

const pendingKey = (ref: ScopedThreadRef | null) =>
  `t3code.pendingImagePins:${ref ? scopedThreadKey(ref) : ""}`;
const readPending = (key: string) => readLocalStorageValue(key, NO_PENDING, PendingImageComments);
const Deadline = Schema.NullOr(Schema.Number);
const writeDeadline = (key: string, deadline: number | null) =>
  writeLocalStorageValue(`${key}:deadline`, deadline, null, Deadline);
const remainingIdleTime = (key: string) =>
  Math.min(
    IMAGE_COMMENTS_DEBOUNCE_MS,
    (readLocalStorageValue(`${key}:deadline`, null, Deadline) ?? 0) - Date.now(),
  );

function usePendingImageComments(ref: ScopedThreadRef | null) {
  const key = pendingKey(ref);
  const [items, setItems] = useLocalStorage(key, NO_PENDING, PendingImageComments);
  const change = (update: (current: PendingImageComments) => PendingImageComments) => {
    if (!ref) return;
    setItems(update);
    touchImageComments(key);
  };
  return {
    key,
    items,
    add: (pin: PendingImagePin) => {
      change((current) => [...current, pin]);
    },
    reply: ({ id, sectionId, anchor }: ImageCommentThread, text: string) => {
      if (!text.trim()) return;
      const reply = { id: randomUUID(), text: text.trim(), thread: { id, sectionId, anchor } };
      change((current) => [...current, reply]);
    },
    update: (id: string, patch: Partial<Pick<PendingImagePin, "text" | "x" | "y">>) => {
      change((current) =>
        current.map((pin) => ("image" in pin && pin.id === id ? { ...pin, ...patch } : pin)),
      );
    },
    remove: (ids: ReadonlyArray<string>) => {
      change((current) => current.filter((pin) => !ids.includes(pin.id)));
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
  const pending = usePendingImageComments(target);
  const acknowledged: string[] = [];
  const replies = new Map<string, ReadonlyArray<ReviewThreadEntry>>();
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
  for (const pin of pending.items) {
    // A reload can land between the server accepting a message and the browser clearing it.
    const contextId = toKindScopedComposerContextId("review-comment", pin.id);
    if (
      imageThreads.some((thread) => thread.id === contextId) ||
      ("thread" in pin && conversations.get(pin.thread.id)?.some((entry) => entry.id === contextId))
    ) {
      acknowledged.push(pin.id);
      continue;
    }
    if ("thread" in pin) {
      const threadId = pin.thread.id;
      const conversation = replies.get(threadId) ?? conversations.get(threadId) ?? NO_CONVERSATION;
      replies.set(threadId, [...conversation, { kind: "comment", id: pin.id, text: pin.text }]);
      continue;
    }
    const group = groupOf(pin.image, pin.name);
    groups.set(group.imageKey, { ...group, pending: [...group.pending, pin] });
  }
  return {
    groups: [...groups.values()],
    groupOf: (image: CommentedImage | undefined) =>
      image ? groups.get(commentedImageKey(image)) : undefined,
    conversationOf: (threadId: string) =>
      replies.get(threadId) ?? conversations.get(threadId) ?? NO_CONVERSATION,
    pending,
    acknowledged,
    onActivity: () => touchImageComments(pending.key),
  };
}

const highestSentPin = (group: Pick<CommentedImageGroup, "sent">) =>
  group.sent.reduce((highest, thread) => Math.max(highest, thread.anchor.pin), 0);

/** The number a pending pin shows: after the image's highest sent pin, in the order it was written. */
export function pendingPinNumber(group: CommentedImageGroup, pinId: string): number {
  return highestSentPin(group) + group.pending.findIndex((pin) => pin.id === pinId) + 1;
}

/** The number the image's next new pin takes. */
export const nextPinNumber = (group: CommentedImageGroup | undefined) =>
  group ? highestSentPin(group) + group.pending.length + 1 : 1;

/**
 * The pins a send takes, by image, each with its number. A pin written in the same tick is not in
 * the rendered groups yet, so it joins its image's pending list here. A pin with no words is left.
 */
export function planPinSend(
  groupOf: (image: CommentedImage) => CommentedImageGroup | undefined,
  pins: ReadonlyArray<PendingImagePin>,
): ReadonlyArray<{
  readonly group: CommentedImageGroup;
  readonly numbered: ReadonlyArray<{ readonly pin: PendingImagePin; readonly number: number }>;
}> {
  const byImage = new Map<string, { group: CommentedImageGroup; pins: PendingImagePin[] }>();
  for (const pin of pins) {
    if (!pin.text.trim()) continue;
    const imageKey = commentedImageKey(pin.image);
    const entry = byImage.get(imageKey) ?? {
      group: groupOf(pin.image) ?? {
        imageKey,
        image: pin.image,
        name: pin.name,
        sent: [],
        pending: [],
      },
      pins: [],
    };
    if (!entry.group.pending.some((pending) => pending.id === pin.id)) {
      entry.group = { ...entry.group, pending: [...entry.group.pending, pin] };
    }
    entry.pins.push(pin);
    byImage.set(imageKey, entry);
  }
  return [...byImage.values()].map(({ group, pins: imagePins }) => ({
    group,
    numbered: imagePins.map((pin) => ({ pin, number: pendingPinNumber(group, pin.id) })),
  }));
}

const IMAGE_NAME_MAX_CHARS = 255;

/** An image's name as a record holds it: trimmed, within the schema's 255 characters. */
const anchorName = (name: string) => name.trim().slice(0, IMAGE_NAME_MAX_CHARS).trim() || "image";

/** The review comment a pending pin becomes when sent. */
export function pinReviewComment(input: {
  readonly pin: PendingImagePin;
  readonly number: number;
  readonly markedContextId?: string | undefined;
}): ReviewCommentContext {
  const { pin } = input;
  const image: ImageCommentAnchor = {
    image: pin.image,
    name: anchorName(pin.name),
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
    filePath: anchorName(pin.name),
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
  readonly thread: Pick<ImageCommentThread, "sectionId" | "anchor">;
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
      // A file anchor holds a decoded path: it must not be parsed as a URL again.
      const media = resolveMediaSource(image.source === "file" ? image.path : image.url, {
        threadId: input.threadId,
        workspaceRoot: input.workspaceRoot,
        imageEmbed: true,
        ...(image.source === "file" ? { resolvedFilePath: image.path } : {}),
      });
      if (media === null || media.access === "unavailable") return null;
      return media.access === "direct" ? { url: media.uri } : { resource: media.resource };
    }
    case "tool-output":
    case "mail-file":
      return null;
  }
}

const MARKED_COPY_MAX_EDGE = 2048;

interface MarkedCopyInput {
  readonly src: string;
  readonly name: string;
  readonly pins: ReadonlyArray<{ readonly x: number; readonly y: number; readonly number: number }>;
}

/**
 * The image with its pins drawn on and numbered, for the agent to see where each one sits.
 * Null when the browser cannot read the image's pixels (another origin without CORS).
 */
export async function drawMarkedCopyFile(input: MarkedCopyInput): Promise<File | null> {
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
    const encode = (type: string, quality?: number) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
    // A detailed photo can pass the attachment limit as a PNG; JPEG keeps it under.
    let blob = await encode("image/png");
    if (blob && blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
      blob = await encode("image/jpeg", 0.85);
    if (!blob || blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return null;
    const extension = blob.type === "image/jpeg" ? "jpg" : "png";
    const suffix = `-pins.${extension}`;
    const baseName =
      anchorName(input.name)
        .replace(/\.[^.]+$/u, "")
        .slice(0, IMAGE_NAME_MAX_CHARS - suffix.length) || "image";
    return new File([blob], `${baseName}${suffix}`, { type: blob.type });
  } catch {
    // A tainted canvas or an image that no longer loads: the pins still go, as words.
    return null;
  }
}

async function drawMarkedCopy({
  id,
  ...input
}: MarkedCopyInput & { readonly id: string }): Promise<ComposerImageAttachment | null> {
  const file = await drawMarkedCopyFile(input);
  return (
    file && {
      type: "image",
      id,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: URL.createObjectURL(file),
      file,
    }
  );
}

/** Sends review comments to a thread: `sendReviewComments` from the composer's send. */
export type SendReviewComments = (
  comments: ReadonlyArray<ReviewCommentContext>,
  options?: {
    readonly images?: ReadonlyArray<ComposerImageAttachment>;
    readonly keepOutOfDraft?: boolean;
    readonly threadRef?: ScopedThreadRef;
    readonly retrySigning?: (sendUnsigned: boolean) => void;
    readonly dismissSigning?: () => void;
    readonly sendUnsigned?: boolean;
  },
) => Promise<ReviewSendOutcome>;

const sent = (outcome: ReviewSendOutcome) =>
  outcome.status === "dispatched" || outcome.status === "queued";

/**
 * One message with these pending pins and a marked copy of each image they sit on. The pins
 * leave the pending store only once the message dispatched or queued.
 */
export async function sendPendingPins(input: {
  readonly pins: ReadonlyArray<PendingImagePin>;
  readonly replies?: ReadonlyArray<PendingImageReply>;
  readonly groupOf: (image: CommentedImage) => CommentedImageGroup | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly send: SendReviewComments;
  /** Where to read the image now; the URL saved with a pin may have expired. */
  readonly freshSrc: (group: CommentedImageGroup) => Promise<string | null>;
  readonly removePending: (ids: ReadonlyArray<string>) => void;
  readonly newId: () => string;
  readonly stillIdle?: () => boolean;
}): Promise<ReviewSendOutcome | null> {
  const plan = planPinSend(input.groupOf, input.pins);
  const replies = input.replies?.filter((reply) => reply.text.trim()) ?? [];
  if (plan.length === 0 && replies.length === 0) return null;
  const comments: ReviewCommentContext[] = [];
  const images: ComposerImageAttachment[] = [];
  for (const { group, numbered } of plan) {
    const markedId = `pins-${input.newId()}`;
    const draw = (src: string) =>
      drawMarkedCopy({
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
      });
    const fresh = await input.freshSrc(group).catch(() => null);
    const saved = numbered.findLast(({ pin }) => pin.src)?.pin.src;
    const marked = (fresh ? await draw(fresh) : null) ?? (saved ? await draw(saved) : null);
    if (marked) images.push(marked);
    for (const { pin, number } of numbered) {
      comments.push(
        pinReviewComment({ pin, number, markedContextId: marked ? markedId : undefined }),
      );
    }
  }
  comments.push(...replies.map(pinFollowUpComment));
  let delivered = false;
  try {
    if (input.stillIdle && !input.stillIdle()) return null;
    const outcome = await input.send(comments, {
      images,
      keepOutOfDraft: true,
      threadRef: input.threadRef,
    });
    delivered = sent(outcome);
    if (delivered) input.removePending(comments.map((comment) => comment.id));
    return outcome;
  } finally {
    if (!delivered) for (const image of images) URL.revokeObjectURL(image.previewUrl);
  }
}

type BatchBinding = Pick<
  Parameters<typeof sendPendingPins>[0],
  "threadRef" | "groupOf" | "send" | "freshSrc"
>;

interface ImageCommentBatch {
  binding: BatchBinding;
  timer: ReturnType<typeof setTimeout> | undefined;
  sending: boolean;
  interrupted: boolean;
}

// ChatView is reused across thread switches. Only a nonempty queue or an in-flight send
// keeps its binding alive, independently of which image surfaces are still mounted.
const batches = new Map<string, ImageCommentBatch>();
const useSendingPins = create<ReadonlySet<string>>(() => new Set());

export function useImagePinSending(id: string) {
  return useSendingPins((ids) => ids.has(id));
}

function hasFeedback(items: PendingImageComments) {
  return items.some((item) => item.text.trim());
}

interface SigningRetry {
  readonly items: PendingImageComments;
  readonly sendUnsigned: boolean;
}

async function flushImageComments(key: string, batch: ImageCommentBatch, retry?: SigningRetry) {
  // A second tab may already have sent this batch. Read after acquiring the lock.
  const items = readPending(key);
  if (!hasFeedback(items) || batch.interrupted) return;
  if (retry && !Equal.equals(items, retry.items)) return;
  const pins = items.filter((item) => "image" in item);
  const replies = items.filter((item) => "thread" in item);
  return sendPendingPins({
    ...batch.binding,
    pins,
    replies,
    newId: randomUUID,
    stillIdle: () => !batch.interrupted && remainingIdleTime(key) <= 0,
    send: async (comments, options) => {
      const ids = pins.map((pin) => pin.id);
      useSendingPins.setState((current) => new Set([...current, ...ids]), true);
      try {
        return await batch.binding.send(comments, {
          ...options,
          ...(retry?.sendUnsigned ? { sendUnsigned: true } : {}),
          dismissSigning: () => {
            if (batches.get(key) === batch && hasFeedback(readPending(key)))
              touchImageComments(key);
          },
          retrySigning: (sendUnsigned) => {
            if (batches.get(key) !== batch || batch.sending) return;
            armImageCommentBatch(key, batch, 0, { items, sendUnsigned });
          },
        });
      } finally {
        useSendingPins.setState(
          (current) => new Set([...current].filter((id) => !ids.includes(id))),
          true,
        );
      }
    },
    removePending: (ids) => {
      writeLocalStorageValue(
        key,
        (current) => current.filter((item) => !ids.includes(item.id)),
        NO_PENDING,
        PendingImageComments,
      );
    },
  });
}

export function touchImageComments(key: string) {
  const batch = batches.get(key);
  if (!batch) return;
  writeDeadline(key, Date.now() + IMAGE_COMMENTS_DEBOUNCE_MS);
  if (batch.sending) {
    // New activity while the marked copies are being drawn invalidates that snapshot.
    batch.interrupted = true;
    return;
  }
  armImageCommentBatch(key, batch, IMAGE_COMMENTS_DEBOUNCE_MS);
}

function clearImageCommentBatch(key: string, batch: ImageCommentBatch) {
  clearTimeout(batch.timer);
  batches.delete(key);
  writeDeadline(key, null);
}

function armImageCommentBatch(
  key: string,
  batch: ImageCommentBatch,
  delay: number,
  retry?: SigningRetry,
) {
  clearTimeout(batch.timer);
  batch.timer = setTimeout(() => {
    batch.sending = true;
    batch.interrupted = false;
    const locks = typeof window !== "undefined" ? window.navigator.locks : undefined;
    // Other windows share the pins. Recheck their activity under the send lock, including
    // when a background tab wakes with a timer set before the most recent edit.
    // A losing window retries locally. Moving the shared deadline would cancel the
    // winner's marked copy every time both timers fire together.
    let remaining = IMAGE_COMMENTS_DEBOUNCE_MS;
    let signingBlocked = false;
    const flush = async () => {
      remaining = remainingIdleTime(key);
      if (remaining <= 0) {
        const result = await flushImageComments(key, batch, retry);
        signingBlocked = result?.status === "failed" && result.signingBlocked === true;
      }
    };
    const attempt = locks
      ? locks.request(key, { ifAvailable: true }, (lock) => (lock ? flush() : undefined))
      : flush();
    void attempt
      .catch(() => null)
      .finally(() => {
        batch.sending = false;
        if (!hasFeedback(readPending(key))) clearImageCommentBatch(key, batch);
        else if (remaining > 0) armImageCommentBatch(key, batch, remaining);
        else if (!signingBlocked || batch.interrupted) touchImageComments(key);
      });
  }, delay);
}

/** Refresh the sender without treating unrelated thread renders as image activity. */
export function bindImageCommentBatch(binding: BatchBinding, items: PendingImageComments) {
  const key = pendingKey(binding.threadRef);
  const batch = batches.get(key);
  if (!hasFeedback(items)) {
    if (batch && !batch.sending) clearImageCommentBatch(key, batch);
    return;
  }
  if (batch) {
    batch.binding = binding;
    return;
  }
  batches.set(key, { binding, timer: undefined, sending: false, interrupted: false });
  touchImageComments(key);
}
