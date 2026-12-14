import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext, use, useEffect, useLayoutEffect, type ReactNode } from "react";

import {
  bindImageCommentBatch,
  commentedImageSource,
  imageCommentTarget,
  touchImageComments,
  useThreadImageComments,
  type CommentedImageGroup,
  type SendReviewComments,
} from "~/imageComments";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

interface ImageCommentsBinding {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly send: SendReviewComments;
  readonly captureSend?: () => SendReviewComments | null;
}

function useImageCommentsValue(binding: ImageCommentsBinding | null) {
  const comments = useThreadImageComments(binding?.threadRef ?? null);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const target = binding ? imageCommentTarget(binding.threadRef) : null;
  const sourceOf = (group: Pick<CommentedImageGroup, "image">) =>
    commentedImageSource(group.image, {
      threadId: target?.threadId,
      workspaceRoot: binding?.workspaceRoot,
    });
  const { groupOf, pending, acknowledged } = comments;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds stored feedback to the committed thread's composer, including on reload
  useLayoutEffect(() => {
    if (!binding || !target) return;
    if (acknowledged.length > 0) {
      pending.remove(acknowledged);
      return;
    }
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

    // The composer can disappear one render before the route changes. Keep the last
    // valid binding then, so a retry never calls the stable sender for the next thread.
    const detached =
      pending.items.length > 0 && binding.captureSend ? binding.captureSend() : binding.send;
    if (!detached) return;
    let mounted = true;
    bindImageCommentBatch(
      {
        threadRef: target,
        groupOf,
        freshSrc,
        send: (comments, options) => (mounted ? binding.send : detached)(comments, options),
      },
      pending.items,
    );
    return () => {
      mounted = false;
    };
  }, [binding, target, pending, acknowledged, groupOf, createAssetUrl, sourceOf]);

  return binding ? { ...comments, threadRef: binding.threadRef, sourceOf } : null;
}

export type ImageComments = NonNullable<ReturnType<typeof useImageCommentsValue>>;

const ImageCommentsContext = createContext<ImageComments | null>(null);

/** The queue belongs to the thread even when its viewer and Images panel are both closed. */
export function ImageCommentsProvider(props: {
  readonly binding: ImageCommentsBinding | null;
  readonly children: ReactNode;
}) {
  const value = useImageCommentsValue(props.binding);
  return <ImageCommentsContext value={value}>{props.children}</ImageCommentsContext>;
}

export function useImageComments() {
  return use(ImageCommentsContext);
}

/** Capture also sees events a pin popover stops before they can move or close the viewer. */
export function useImageCommentActivity(comments: ImageComments | null) {
  const key = comments?.pending.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening or closing an image surface restarts its thread's idle timer
  useEffect(() => {
    if (!key) return;
    touchImageComments(key);
    return () => touchImageComments(key);
  }, [key]);

  const touch = comments?.onActivity;
  return {
    onClickCapture: touch,
    onPointerDownCapture: touch,
    onPointerMoveCapture: (event: { buttons: number }) => {
      if (event.buttons) touch?.();
    },
    onWheelCapture: touch,
    onScrollCapture: touch,
    onKeyDownCapture: touch,
    onInputCapture: touch,
  };
}
