import type {
  EnvironmentId,
  PreviewAnnotationPayload,
  ThreadContextRecord,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";
import type { ComposerImageAttachment, ComposerThreadDraftState } from "../../composerDraftStore";
import {
  collectInlineContextIds,
  ensureInlineContextReferences,
} from "../../lib/composerContextReferences";
import {
  imageContextReference,
  reviewCommentContextReference,
} from "../../lib/composerContextRecords";
import type { ReviewCommentContext } from "../../reviewCommentContext";

/** Compare user content, including edited image bytes, without treating upload metadata as an edit. */
export function composerDraftContentChanged(
  before: ComposerThreadDraftState | null,
  after: ComposerThreadDraftState | null,
): boolean {
  if (before === after) return false;
  if (!before || !after) return true;
  const sameIds = (left: ReadonlyArray<{ id: string }>, right: ReadonlyArray<{ id: string }>) =>
    left.length === right.length && left.every((item, index) => item.id === right[index]?.id);
  return (
    before.prompt !== after.prompt ||
    !sameIds(before.images, after.images) ||
    before.images.some((image, index) => image.file !== after.images[index]?.file) ||
    !sameIds(before.files, after.files) ||
    before.terminalContexts !== after.terminalContexts ||
    before.previewAnnotations !== after.previewAnnotations ||
    before.reviewComments !== after.reviewComments ||
    before.threadContexts !== after.threadContexts ||
    before.environmentContexts !== after.environmentContexts ||
    before.replyTo !== after.replyTo
  );
}

/** A send started outside the composer. */
export type DirectComposerSend =
  /** The draft as it is, plus an annotation written to it in the same tick. */
  | {
      readonly kind: "preview-annotation";
      readonly annotation: PreviewAnnotationPayload;
      readonly image: ComposerImageAttachment | null;
    }
  /** One message holding these comments and nothing the composer holds. */
  | {
      readonly kind: "review-comments";
      readonly comments: ReadonlyArray<ReviewCommentContext>;
      /** Pictures the comments point at, such as an image with its pins drawn on. */
      readonly images?: ReadonlyArray<ComposerImageAttachment> | undefined;
      /** The caller keeps the comments when the send does not go; they never enter the draft. */
      readonly keepOutOfDraft?: boolean | undefined;
    };

/**
 * How a review send ended. The comments left the draft only when it was `dispatched` (started
 * a turn or went into the running one) or `queued` (waits behind the running turn).
 */
export type ReviewSendOutcome =
  | { readonly status: "dispatched" }
  | { readonly status: "queued" }
  /** The thread could not take a message; nothing was sent. */
  | { readonly status: "refused"; readonly reason: string }
  /** The message was sent and the server did not accept it. */
  | { readonly status: "failed"; readonly reason: string };

/** What a review send carries in place of the composer's draft. */
export function reviewSendContent(
  comments: ReadonlyArray<ReviewCommentContext>,
  images: ReadonlyArray<ComposerImageAttachment> = [],
) {
  return {
    // The marked copies are referenced too, so each pin's `ref=` resolves to its picture.
    prompt: ensureInlineContextReferences("", [
      ...comments.map(reviewCommentContextReference),
      ...images.map(imageContextReference),
    ]),
    images,
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: comments,
    threadContexts: [],
    environmentContexts: [],
  };
}

/** Attached threads the prompt still links to; replacing linked text leaves stale records. */
export function referencedThreadContexts(draft: {
  readonly prompt: string;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
}): ReadonlyArray<ThreadContextRecord> {
  if (draft.threadContexts.length === 0) return [];
  const referenced = new Set(collectInlineContextIds(draft.prompt));
  return draft.threadContexts.filter((record) => referenced.has(record.contextId));
}

/** Why a send waits for the user to pick a machine when no machine was chosen automatically. */
export function loadBalancingSendWarning(
  input: {
    readonly pending: boolean;
    readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
    readonly candidateEnvironmentIds: ReadonlyArray<EnvironmentId>;
  },
  resolve: MessageResolver = m,
) {
  if (input.pending) {
    return {
      title: resolve(msg("Checking machine resources")),
      description: resolve(
        msg("Resource checks are still running. You can choose a machine in the composer."),
      ),
    };
  }
  const noMachineReadsEveryThread =
    input.threadContexts.length > 0 &&
    !input.candidateEnvironmentIds.some((environmentId) =>
      input.threadContexts.every((record) => record.environmentId === environmentId),
    );
  return {
    title: resolve(msg("Choose a machine to continue")),
    description: noMachineReadsEveryThread
      ? resolve(
          msg(
            "No machine can read every attached thread. Choose a machine in the composer or remove the threads.",
          ),
        )
      : resolve(
          msg(
            "No eligible machine has available resources. Choose a machine in the composer to override.",
          ),
        ),
  };
}

/**
 * Why a multiple-model send cannot start: the server predates worktree bootstrap, or the
 * draft is not a new thread on a Git branch with at least one model.
 */
export function multipleModelSendBlock(input: {
  readonly selectionCount: number;
  readonly serverSupportsWorktreeBootstrap: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  readonly branch: string | null;
}): "server-outdated" | "needs-new-git-thread" | null {
  if (!input.serverSupportsWorktreeBootstrap) return "server-outdated";
  if (
    !input.isLocalDraftThread ||
    !input.isGitRepo ||
    !input.branch ||
    input.selectionCount === 0
  ) {
    return "needs-new-git-thread";
  }
  return null;
}

/** Why a message sent over pending approvals did not go out, or null to stop quietly. */
export function approvalRedirectNotice(
  input: {
    readonly draftChanged: boolean;
    readonly declined: boolean;
    readonly approvalResponding: boolean;
    readonly approvalArrived: boolean;
  },
  resolve: MessageResolver = m,
): string | null {
  if (input.draftChanged) {
    return input.declined
      ? resolve(msg("Approval declined. Your message changed, so it wasn't sent."))
      : resolve(msg("Your message changed, so it wasn't sent."));
  }
  if (input.approvalResponding) {
    return resolve(msg("An approval is already being answered, so your message wasn't sent."));
  }
  if (input.declined && input.approvalArrived) {
    return resolve(msg("Another approval arrived, so your message wasn't sent."));
  }
  return null;
}
