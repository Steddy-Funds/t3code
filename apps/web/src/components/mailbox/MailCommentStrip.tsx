import { type MailCommentPlace, mailCommentPlace } from "@t3tools/client-runtime/mail-pins";
import type { MailComment } from "@t3tools/contracts";
import { plural, part, T, useGT } from "gt-react";
import { MapPinIcon } from "lucide-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";

import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useMailPins } from "./MailPins";

const SHOWN_AT_FIRST = 2;

/** @public */
export function MailCommentStrip() {
  const gt = useGT();
  const { comments, remove, putBack } = useMailPins();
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
            putBack(comments);
            toastManager.close(toast);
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
            <Button size="xs" variant="ghost-muted" onClick={clear}>
              <T context="verb, removes every waiting comment">Clear</T>
            </Button>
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
          <div className="ps-7 sm:ps-6">
            <Button
              size="xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <T>Show fewer</T> : <HiddenComments hidden={hidden} />}
            </Button>
          </div>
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
  const { messages, open, remove } = useMailPins();
  const place = mailCommentPlace(messages, comment);
  const about = usePlaceName(place);
  const { id, seq, text, on } = comment;
  const words = (
    <>
      <span className="max-w-1/2 shrink-0 truncate font-medium">{about}</span>
      <span className="truncate text-muted-foreground" dir={textDirection(text)}>
        {text}
      </span>
    </>
  );
  return (
    <ComposerBanner.Row>
      <ComposerBanner.Icon />
      <ComposerBanner.Content>
        {on.what === "picture" ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer gap-2 rounded-sm text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={() => open(seq, on.file, id)}
          >
            {words}
          </button>
        ) : (
          <span className="flex min-w-0 flex-1 gap-2">{words}</span>
        )}
      </ComposerBanner.Content>
      <ComposerBanner.Actions>
        <ComposerBanner.Dismiss
          aria-label={gt`Remove comment on ${{ picture: about }}`}
          onClick={() => remove([id])}
        />
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}

function usePlaceName(place: MailCommentPlace): string {
  const gt = useGT();
  if (place.on === "words") return place.title;
  const { position, title } = place;
  return place.side === "mobile"
    ? gt`${{ position }} · ${{ title }} (Mobile)`
    : gt`${{ position }} · ${{ title }}`;
}
