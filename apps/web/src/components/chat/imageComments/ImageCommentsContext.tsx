import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ImageCommentThread } from "@t3tools/shared/reviewNote";
import { createContext, use, useState, type ReactNode } from "react";

import {
  commentedImageSource,
  imageCommentTarget,
  pinFollowUpComment,
  sendPendingPins,
  useThreadImageComments,
  type CommentedImageGroup,
  type PendingImagePin,
  type SendReviewComments,
} from "~/imageComments";
import { randomUUID } from "~/lib/utils";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

interface ImageCommentsBinding {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly send: SendReviewComments;
}

interface ImageCommentsValue {
  readonly binding: ImageCommentsBinding;
  /** One flag for every surface, so two Send buttons can't send the same pins twice. */
  readonly sending: boolean;
  readonly setSending: (sending: boolean) => void;
}

const ImageCommentsContext = createContext<ImageCommentsValue | null>(null);

/** Lets the image viewer and the Images panel pin comments on the thread's images. */
export function ImageCommentsProvider(props: {
  readonly binding: ImageCommentsBinding | null;
  readonly children: ReactNode;
}) {
  const [sending, setSending] = useState(false);
  return (
    <ImageCommentsContext
      value={props.binding ? { binding: props.binding, sending, setSending } : null}
    >
      {props.children}
    </ImageCommentsContext>
  );
}

/** Pins on this thread's images, and the sends that take them to its agent. Null where pins are off. */
export function useImageComments() {
  const value = use(ImageCommentsContext);
  const comments = useThreadImageComments(value?.binding.threadRef ?? null);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  if (value === null) return null;
  const { binding, sending, setSending } = value;
  const target = imageCommentTarget(binding.threadRef);
  const sourceOf = (group: Pick<CommentedImageGroup, "image">) =>
    commentedImageSource(group.image, {
      threadId: target.threadId,
      workspaceRoot: binding.workspaceRoot,
    });

  const freshSrc = async (group: CommentedImageGroup) => {
    const source = sourceOf(group);
    if (source === null) return null;
    if ("url" in source) return source.url;
    const httpBaseUrl = readPreparedConnection(target.environmentId)?.httpBaseUrl;
    if (!httpBaseUrl) return null;
    const result = await createAssetUrl({
      environmentId: target.environmentId,
      input: { resource: source.resource },
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  };

  const sendPins = async (pins: ReadonlyArray<PendingImagePin>) => {
    if (pins.length === 0 || sending) return;
    setSending(true);
    await sendPendingPins({
      pins,
      groupOf: comments.groupOf,
      threadRef: target,
      send: binding.send,
      freshSrc,
      removePending: comments.pending.remove,
      newId: randomUUID,
    }).catch(() => null);
    setSending(false);
  };

  /** A follow-up under a sent pin, sent at once. Resolves to whether it went. */
  const sendFollowUp = async (thread: ImageCommentThread, text: string) => {
    if (!text.trim()) return false;
    const outcome = await binding.send([pinFollowUpComment({ id: randomUUID(), thread, text })], {
      keepOutOfDraft: true,
      threadRef: target,
    });
    return outcome.status === "dispatched" || outcome.status === "queued";
  };

  return {
    ...comments,
    threadRef: binding.threadRef,
    sourceOf,
    sending,
    sendPins,
    sendFollowUp,
  };
}

export type ImageComments = NonNullable<ReturnType<typeof useImageComments>>;
