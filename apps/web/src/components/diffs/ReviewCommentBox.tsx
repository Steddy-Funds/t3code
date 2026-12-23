import { useGT } from "gt-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import type { ReviewCommentAnnotation, ReviewCommentDrafts } from "./useReviewCommentDrafts";

interface ReviewCommentBoxProps<TRange> {
  /** With an environment, the draft can be dictated; its project supplies vocabulary. */
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  ownerKey: string;
  annotation: ReviewCommentAnnotation<TRange>;
  drafts: Pick<
    ReviewCommentDrafts<TRange>,
    "draftText" | "setDraftText" | "addToMessage" | "sendNow" | "cancel" | "removeComment"
  >;
  /** The box closed or the comment went: drop what the surface kept for it, like a selection. */
  onDismiss?: () => void;
  onQuote?: () => void;
}

/**
 * One annotation of `useReviewCommentDrafts`: the open box with Send and Add to message, or a
 * saved comment that can be removed. Review surfaces share it so they act the same.
 */
export function ReviewCommentBox<TRange>({ annotation, ...props }: ReviewCommentBoxProps<TRange>) {
  if (annotation.kind === "draft") return <OpenCommentBox annotation={annotation} {...props} />;
  const remove = () => {
    props.onDismiss?.();
    props.drafts.removeComment(annotation.id);
  };
  return (
    <DiffCommentAnnotation
      kind="comment"
      rangeLabel={annotation.comment.rangeLabel}
      text={annotation.comment.text}
      onCancel={remove}
      onComment={() => {}}
      onDelete={remove}
    />
  );
}

function OpenCommentBox<TRange>({
  environmentId,
  projectId,
  ownerKey,
  annotation,
  drafts,
  onDismiss,
  onQuote,
}: ReviewCommentBoxProps<TRange> & {
  annotation: Extract<ReviewCommentAnnotation<TRange>, { kind: "draft" }>;
}) {
  const gt = useGT();
  const text = useSyncExternalStore(drafts.draftText.subscribe, drafts.draftText.get);
  const addToMessage = (text: string) => {
    onDismiss?.();
    drafts.addToMessage(text);
  };
  const sendNow = drafts.sendNow;
  return (
    <DiffCommentAnnotation
      environmentId={environmentId}
      projectId={projectId}
      ownerKey={ownerKey}
      kind="draft"
      rangeLabel={annotation.rangeLabel}
      text={text}
      quote={annotation.selectedText}
      pending={annotation.sending}
      onTextChange={drafts.setDraftText}
      onCancel={() => {
        onDismiss?.();
        drafts.cancel();
      }}
      {...(onQuote && !text.trim()
        ? {
            onComment: addToMessage,
            secondaryAction: {
              label: gt({ context: "verb, quotes selected code into the prompt" })`Quote`,
              allowEmpty: true,
              onAction: (text: string) => {
                if (text) addToMessage(text);
                else {
                  onDismiss?.();
                  onQuote();
                }
              },
            },
          }
        : sendNow
          ? {
              submitLabel: gt`Send`,
              onComment: (text: string) => {
                onDismiss?.();
                void sendNow(text);
              },
              secondaryAction: {
                label: gt`Add to message`,
                shiftEnter: true,
                onAction: addToMessage,
              },
            }
          : { onComment: addToMessage })}
    />
  );
}
