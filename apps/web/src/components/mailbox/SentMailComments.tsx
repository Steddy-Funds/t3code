import type { MailComment } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { markdownProseDirection } from "~/textDirection";

import { Button } from "../ui/button";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { MailCommentPlaceName, useMailPins } from "./MailPins";

const SHOWN_AT_FIRST = 4;

export function SentMailComments({ comments }: { readonly comments: ReadonlyArray<MailComment> }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (comments.length === 0) return null;
  const folds = comments.length > SHOWN_AT_FIRST + 1;
  const shown = folds && !expanded ? comments.slice(0, SHOWN_AT_FIRST) : comments;
  return (
    <div className="flex flex-col items-start gap-1 border-border not-last:border-b not-last:pb-2">
      <ul aria-label={gt`Comments`} className="flex max-w-full flex-col gap-2.5">
        {shown.map((comment) => (
          <SentComment key={comment.id} comment={comment} />
        ))}
      </ul>
      {folds ? (
        <div className="-ms-2">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <T>Show fewer</T> : gt`+ ${{ count: comments.length - shown.length }} more`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function SentComment({ comment }: { readonly comment: MailComment }) {
  const { open } = useMailPins();
  const cards = useOptionalMailCards();
  const { id, seq, on, text } = comment;
  const targetFile = on.what === "text" ? on.file : null;
  const openTarget =
    on.what === "picture"
      ? () => open(seq, on.file, id)
      : on.what === "result" && cards !== null
        ? () => cards.openCard(seq, on.card, { rowId: on.row, commentId: id })
        : on.what === "html" && cards !== null
          ? () => cards.openCard(seq, on.card, { commentId: id })
          : targetFile !== null && cards !== null
            ? () => void cards.openCardForFile(seq, targetFile)
            : null;
  return (
    <li className="flex min-w-0 flex-col items-start">
      {openTarget !== null ? (
        <button
          type="button"
          className="flex max-w-full cursor-pointer rounded-sm text-2xs text-muted-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={openTarget}
        >
          <MailCommentPlaceName comment={comment} />
        </button>
      ) : (
        <span className="flex max-w-full text-2xs text-muted-foreground">
          <MailCommentPlaceName comment={comment} />
        </span>
      )}
      <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(text)}>
        {text}
      </p>
    </li>
  );
}
