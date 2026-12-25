import type { MailComment } from "@t3tools/contracts";
import { plural, part, T, useGT } from "gt-react";
import { MapPinIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { textDirection } from "~/textDirection";

import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { MailCommentPlaceName, useMailCommentPlaceName, useMailPins } from "./MailPins";

const SHOWN_AT_FIRST = 2;

export function MailCommentStrip({ children }: { readonly children?: ReactNode }) {
  const gt = useGT();
  const { canComment, comments, remove, putBack } = useMailPins();
  const [expanded, setExpanded] = useState(false);
  const count = comments.length;
  if (count === 0) return null;

  const folds = count > SHOWN_AT_FIRST + 1;
  const shown = folds && !expanded ? comments.slice(0, SHOWN_AT_FIRST) : comments;
  const hidden = comments.slice(shown.length);
  const clear = () => {
    remove(comments.map(({ id }) => id));
    const toast = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Removed ${plural({ count }, { one: part`${{ count }} comment`, other: part`${{ count }} comments` })}`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            if (putBack(comments)) toastManager.close(toast);
          },
        },
      }),
    );
  };

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root>
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <MapPinIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="truncate font-medium">
              {gt`${plural({ count }, { one: part`${{ count }} comment ready`, other: part`${{ count }} comments ready` })}`}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            {children}
            {canComment ? (
              <Button size="xs" variant="ghost-muted" onClick={clear}>
                <T context="verb, removes every waiting comment">Clear</T>
              </Button>
            ) : null}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <ComposerBanner.Scroll>
          <ComposerBanner.Children>
            {shown.map((comment) => (
              <WaitingComment key={comment.id} comment={comment} />
            ))}
          </ComposerBanner.Children>
        </ComposerBanner.Scroll>
        {folds ? (
          <ComposerBanner.Row
            render={
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              />
            }
          >
            <ComposerBanner.Icon />
            <ComposerBanner.Content>
              <span className="truncate text-muted-foreground">
                {expanded ? <T>Show fewer</T> : <HiddenComments hidden={hidden} />}
              </span>
            </ComposerBanner.Content>
          </ComposerBanner.Row>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function HiddenComments({ hidden }: { readonly hidden: ReadonlyArray<MailComment> }) {
  const gt = useGT();
  const count = hidden.length;
  const pictures = new Set(
    hidden.flatMap(({ seq, on }) =>
      on.what === "picture" ? [JSON.stringify([seq, on.file])] : [],
    ),
  ).size;
  return pictures > 1 && hidden.every(({ on }) => on.what === "picture")
    ? gt`+ ${{ count }} more on ${{ pictures }} pictures`
    : gt`+ ${{ count }} more`;
}

function WaitingComment({ comment }: { readonly comment: MailComment }) {
  const gt = useGT();
  const { canComment, open, remove } = useMailPins();
  const cards = useOptionalMailCards();
  const about = useMailCommentPlaceName(comment);
  const { id, seq, text, on } = comment;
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
  const words = (
    <>
      <span className="flex max-w-3/5 shrink-0 font-medium">
        <MailCommentPlaceName comment={comment} />
      </span>
      <span className="truncate text-muted-foreground" dir={textDirection(text)}>
        {text}
      </span>
    </>
  );
  return (
    <ComposerBanner.Row>
      <ComposerBanner.Icon />
      <ComposerBanner.Content>
        {openTarget !== null ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer gap-2 rounded-sm text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={openTarget}
          >
            {words}
          </button>
        ) : (
          <span className="flex min-w-0 flex-1 gap-2">{words}</span>
        )}
      </ComposerBanner.Content>
      {canComment ? (
        <ComposerBanner.Actions>
          <ComposerBanner.Dismiss
            aria-label={gt`Remove comment on ${{ picture: about }}`}
            onClick={() => remove([id])}
          />
        </ComposerBanner.Actions>
      ) : null}
    </ComposerBanner.Row>
  );
}
