import { plural, part as gtPart } from "gt-react";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ImageIcon } from "lucide-react";
import { useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { Button } from "~/components/ui/button";
import { pendingPinNumber, type CommentedImageGroup } from "~/imageComments";

import {
  useImageCommentActivity,
  useImageComments,
  type ImageComments,
} from "./ImageCommentsContext";
import { ImagePinLayer, PinCardContent, PinCardInFlow, type OpenPin } from "./ImagePinLayer";

/** Where the panel can read a commented image: its own source, else where the viewer last read it. */
function useCommentedImageUrl(comments: ImageComments, group: CommentedImageGroup) {
  const source = comments.sourceOf(group);
  const asset = useAssetUrlState(
    source && "resource" in source ? comments.threadRef.environmentId : null,
    source && "resource" in source ? source.resource : null,
  );
  if (source && "url" in source) return source.url;
  if (asset._tag === "Success") return asset.url;
  return group.pending.find((pin) => pin.src)?.src ?? null;
}

function ImageTile(props: {
  readonly comments: ImageComments;
  readonly group: CommentedImageGroup;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { comments, group } = props;
  const url = useCommentedImageUrl(comments, group);
  const count = group.sent.length + group.pending.length;
  const answered = group.sent.some((thread) =>
    comments.conversationOf(thread.id).some((entry) => entry.kind === "reply"),
  );
  return (
    <button
      type="button"
      className="group flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card text-start outline-none hover:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={props.onOpen}
    >
      <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-muted">
        {url ? (
          <img src={url} alt="" className="size-full object-cover" draggable={false} />
        ) : (
          <ImageIcon className="size-6 text-muted-foreground" aria-hidden="true" />
        )}
        {answered ? (
          <span
            className="absolute end-1.5 top-1.5 size-2 rounded-full bg-success ring-1 ring-white"
            aria-label={gt`The agent answered`}
          />
        ) : null}
      </div>
      <div className="min-w-0 px-2 py-1.5">
        <p className="truncate text-xs">{group.name}</p>
        <p className="text-2xs text-muted-foreground">
          {gt`${plural({ count }, { one: gtPart`${{ count }} pin`, other: gtPart`${{ count }} pins` })}`}
        </p>
      </div>
    </button>
  );
}

function ImageDetail(props: {
  readonly comments: ImageComments;
  readonly group: CommentedImageGroup;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const { comments, group } = props;
  const url = useCommentedImageUrl(comments, group);
  const [opened, setOpenPin] = useState<OpenPin | null>(null);
  const open =
    opened?.kind === "pending" && !group.pending.some((pin) => pin.id === opened.id)
      ? null
      : opened;
  const setOpen = (pin: OpenPin | null) => {
    comments.onActivity();
    setOpenPin(pin);
  };
  const surface = {
    comments,
    image: group.image,
    name: group.name,
    src: url,
    open,
    onOpenChange: setOpen,
  };
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="xs" onClick={props.onBack}>
          <ChevronLeftIcon className="size-3.5" />
          <T>All images</T>
        </Button>
        <span className="min-w-0 truncate text-xs text-muted-foreground">{group.name}</span>
      </div>
      {url ? (
        <div
          className="relative w-full cursor-crosshair select-none"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-pin-layer-item]")) {
              return;
            }
            const bounds = event.currentTarget.getBoundingClientRect();
            if (bounds.width === 0 || bounds.height === 0) return;
            setOpen({
              kind: "new",
              x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
              y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
            });
          }}
        >
          <img src={url} alt={group.name} className="block w-full rounded-md" draggable={false} />
          <ImagePinLayer {...surface} card="host" />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>This image can't be loaded here. Its pins and replies are below.</T>
        </p>
      )}
      {/* The panel is too narrow to float a card beside a pin, so it opens under the image. */}
      {open ? (
        <PinCardInFlow>
          <PinCardContent {...surface} />
        </PinCardInFlow>
      ) : null}
      <ol className="space-y-1.5 text-sm">
        {group.sent.map((thread) => {
          const replies = comments.conversationOf(thread.id);
          return (
            <li key={thread.id}>
              <button
                type="button"
                className="w-full rounded-md px-2 py-1 text-start hover:bg-accent"
                onClick={() => setOpen({ kind: "sent", id: thread.id })}
              >
                <span className="me-1.5 font-semibold">{thread.anchor.pin}</span>
                {thread.comment}
                {replies.length > 0 ? (
                  <span className="ms-1.5 text-2xs text-muted-foreground">
                    {gt`${plural({ count: replies.length }, { one: gtPart`${{ count: replies.length }} reply`, other: gtPart`${{ count: replies.length }} replies` })}`}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
        {group.pending.map((pin) => (
          <li key={pin.id}>
            <button
              type="button"
              className="w-full rounded-md px-2 py-1 text-start hover:bg-accent"
              onClick={() => setOpen({ kind: "pending", id: pin.id })}
            >
              <span className="me-1.5 font-semibold">{pendingPinNumber(group, pin.id)}</span>
              {pin.text}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** The thread's commented images: a grid, and one image with its pins to answer in place. */
export function ThreadImagesPanel() {
  const comments = useImageComments();
  const activity = useImageCommentActivity(comments);
  const [openKey, setOpenKey] = useState<string | null>(null);
  if (comments === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <T>Image comments need this thread's server to be updated.</T>
      </p>
    );
  }
  const openGroup = comments.groups.find((group) => group.imageKey === openKey);
  return (
    <div {...activity} className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      {openGroup ? (
        <ImageDetail comments={comments} group={openGroup} onBack={() => setOpenKey(null)} />
      ) : comments.groups.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground">
          <ImageIcon className="size-6" aria-hidden="true" />
          <p>
            <T>No image comments yet. Open an image in this thread and click on it to pin one.</T>
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
          {comments.groups.toReversed().map((group) => (
            <ImageTile
              key={group.imageKey}
              comments={comments}
              group={group}
              onOpen={() => setOpenKey(group.imageKey)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
