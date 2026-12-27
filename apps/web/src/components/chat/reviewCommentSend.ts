import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { msg, plural, useMessages } from "gt-react";
import { useRef } from "react";

import {
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { providerInstanceEntriesFor } from "../../providerInstances";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentProviders } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { getAntigravitySendBlockReason } from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { DirectComposerSend, ReviewSendOutcome } from "./composerSend.logic";

/** Tells the user why review comments did not go; the composer that holds the reason may be covered. */
export function useReviewSendNotices(routeThreadKey: string) {
  const m = useMessages();
  const imageNoticeByThread = useRef(new Map<string, string>());
  // A review surface can cover the composer, so it gets the reason as a toast.
  const kept = (
    reason: string,
    send: {
      readonly comments: ReadonlyArray<ReviewCommentContext>;
      readonly keepOutOfDraft?: boolean | undefined;
    },
    type: "warning" | "error" = "warning",
  ) => {
    // A blocked automatic batch retries until the thread is ready. Repeating the same
    // notice on every attempt would interrupt the user, even after switching threads.
    if (send.keepOutOfDraft) {
      const notice = JSON.stringify([reason, send.comments.map((comment) => comment.id)]);
      if (imageNoticeByThread.current.get(routeThreadKey) === notice) return;
      imageNoticeByThread.current.set(routeThreadKey, notice);
    }
    const count = send.comments.length;
    toastManager.add(
      stackedThreadToast({
        type,
        title: count === 1 ? m(msg("Comment not sent")) : m(msg("Comments not sent")),
        // A caller that keeps its comments itself (a pin stays pending) has them where they were.
        description: send.keepOutOfDraft
          ? reason
          : m(
              msg`${{ reason }} ${plural({ count }, { one: "It is", other: "They are" })} in your message draft.`,
            ),
      }),
    );
  };
  return {
    kept,
    sent: () => {
      imageNoticeByThread.current.delete(routeThreadKey);
    },
  };
}

interface DetachedSend {
  readonly prompt: string;
  readonly sendContext: ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;
}

/** The two ways review comments leave without the composer's draft, over the composer's own `onSend`. */
export function useReviewCommentSends({
  environmentId,
  activeThread,
  activeProject,
  composerRef,
  threadDraftTarget,
  notices,
  onSend,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeProject: EnvironmentProject | null;
  readonly composerRef: ComposerHandleRef;
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly notices: ReturnType<typeof useReviewSendNotices>;
  readonly onSend: (
    event: undefined,
    dispatchMode: ComposerDispatchMode,
    submissionIntent: "foreground",
    direct: DirectComposerSend,
    detachedOverride?: DetachedSend,
    answers?: undefined,
    signingOptions?: { readonly sendUnsigned: boolean },
  ) => Promise<ReviewSendOutcome | void>;
}) {
  const m = useMessages();
  /**
   * Sends one message holding only these review comments, as the composer would send one now:
   * same guards, same queue or steer preference. The comments leave the draft only once the
   * message is on its way; otherwise they wait in the thread's draft and the reason is shown.
   */
  const sendReviewComments = async (
    comments: ReadonlyArray<ReviewCommentContext>,
    options?: {
      readonly images?: ReadonlyArray<ComposerImageAttachment>;
      /** The caller keeps the comments itself when the send does not go. */
      readonly keepOutOfDraft?: boolean;
      /** The thread the comments were written for; another thread showing now refuses them. */
      readonly threadRef?: ScopedThreadRef;
      readonly retrySigning?: (sendUnsigned: boolean) => void;
      readonly dismissSigning?: () => void;
      readonly sendUnsigned?: boolean;
    },
    detachedOverride?: DetachedSend,
  ): Promise<ReviewSendOutcome> => {
    const keepOutOfDraft = options?.keepOutOfDraft === true;
    const intended = options?.threadRef;
    if (
      intended &&
      (activeThread?.id !== intended.threadId ||
        activeThread.environmentId !== intended.environmentId)
    ) {
      const reason = m(msg("You moved to another thread before they went."));
      notices.kept(reason, { comments, keepOutOfDraft });
      return { status: "refused", reason };
    }
    let outcome = await onSend(
      undefined,
      detachedOverride?.sendContext.dispatchMode ??
        composerRef.current?.getSendContext().dispatchMode ??
        "auto",
      "foreground",
      {
        kind: "review-comments",
        comments,
        images: options?.images,
        keepOutOfDraft,
        retrySigning: options?.retrySigning,
        dismissSigning: options?.dismissSigning,
      },
      detachedOverride,
      undefined,
      options?.sendUnsigned ? { sendUnsigned: true } : undefined,
    );
    if (!outcome) {
      outcome = {
        status: "refused",
        reason: m(msg("This thread can't take a message right now.")),
      };
      notices.kept(outcome.reason, { comments, keepOutOfDraft });
    }
    if (keepOutOfDraft && (outcome.status === "queued" || outcome.status === "dispatched")) {
      notices.sent();
    }
    if (!keepOutOfDraft && (outcome.status === "refused" || outcome.status === "failed")) {
      // Never the draft of a queued message under edit: cancelling that edit would drop them.
      const store = useComposerDraftStore.getState();
      for (const comment of comments) {
        store.addReviewComment(threadDraftTarget, comment, { insertAtCaret: false });
      }
    }
    return outcome;
  };

  // The viewer can close and ChatView can switch threads before a batch finishes drawing.
  // Keep this thread's model and dispatch preference, never the next composer's draft.
  const captureImageCommentSend = () => {
    // Capture this render's getter, not the mutable ref. Read it only when a detached
    // batch actually runs, not on every streaming update while feedback waits.
    const getSendContext = composerRef.current?.getSendContext;
    if (!getSendContext) return null;
    return (
      comments: ReadonlyArray<ReviewCommentContext>,
      options?: Parameters<typeof sendReviewComments>[1],
    ) => {
      const context = getSendContext();
      const presentation = appAtomRegistry
        .get(environmentPresentations.presentationsAtom)
        .get(environmentId);
      const providers = readEnvironmentProviders(environmentId);
      const settings = presentation?.serverConfig?.settings;
      const cwd = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
      const provider =
        providers && settings
          ? providerInstanceEntriesFor(
              resolveProvidersForCwd(providers, cwd),
              settings,
              activeProject?.id ?? null,
            ).find((entry) => entry.instanceId === context.selectedModelSelection.instanceId)
          : undefined;
      const sendContext = {
        ...context,
        providerAvailable:
          providers && settings
            ? provider?.enabled === true &&
              provider.isAvailable &&
              getAntigravitySendBlockReason(provider.snapshot, context.selectedModel, m) === null
            : context.providerAvailable,
        prompt: "",
        images: [],
        files: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
      };
      return sendReviewComments(comments, options, { prompt: "", sendContext });
    };
  };

  return { sendReviewComments, captureImageCommentSend };
}
