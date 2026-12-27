import { T, useGT } from "gt-react";
import { AppWindowIcon, CameraIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { useObjectUrl } from "~/hooks/useObjectUrl";
import { cn } from "~/lib/utils";
import type { FireEntryPicture } from "../outbox";

type PictureProps = {
  readonly picture: FireEntryPicture;
  readonly preview: boolean;
  readonly dimmed?: boolean;
  readonly onPreview: (open: boolean) => void;
  readonly onRemove: () => void;
  readonly onToggle: () => void;
};

const shape =
  "relative isolate inline-flex h-9 shrink-0 items-center overflow-hidden rounded-full text-xs font-medium sm:h-8";

export function PicturePill(props: PictureProps) {
  const gt = useGT();
  const { picture, onRemove } = props;
  if (!picture.pendingCapture) return <ReadyPicture {...props} />;
  return (
    <span
      className={cn(
        shape,
        "w-44 gap-1.5 border border-border/70 bg-muted/75 ps-2.5 pe-1.5 text-muted-foreground",
      )}
    >
      <CameraIcon className="size-3.5 shrink-0" />
      <span role="status" className="min-w-0 flex-1 truncate">{gt`Capturing…`}</span>
      <Button
        type="button"
        size="icon-xs-pill"
        variant="ghost-muted"
        onClick={onRemove}
        aria-label={gt`Cancel screenshot`}
      >
        <XIcon />
      </Button>
    </span>
  );
}

function ReadyPicture({ picture, preview, dimmed, onPreview, onRemove, onToggle }: PictureProps) {
  const gt = useGT();
  const [blob] = useState(() => picture.blob);
  const url = useObjectUrl(blob);
  const { source, hidden } = picture;
  const title = source?.windowTitle || source?.appName || picture.name;
  const toggle = hidden ? gt`Show` : gt`Hide`;
  const remove = source
    ? gt`Remove ${{ app: source.appName }} screenshot`
    : gt`Remove ${{ name: picture.name }}`;
  const background = url ? (
    <img
      alt=""
      src={url}
      draggable={false}
      className={cn(
        "pointer-events-none absolute inset-0 -z-20 size-full object-cover",
        hidden && "scale-105 blur-xs",
      )}
    />
  ) : null;
  const close = (
    <button
      type="button"
      onClick={onRemove}
      aria-label={remove}
      className="relative inline-grid size-6 shrink-0 cursor-pointer place-content-center rounded-full bg-black/50 text-white hover:bg-black/75 focus-visible:outline-2 focus-visible:outline-white"
    >
      <XIcon className="size-3.5" />
    </button>
  );
  if (!source) {
    return (
      <span
        className={cn(shape, "w-14 justify-end border border-border/70 bg-muted pe-1")}
        data-fire-picture="paste"
      >
        {background}
        {close}
      </span>
    );
  }
  return (
    <Popover open={preview} onOpenChange={onPreview}>
      <span
        className={cn(
          shape,
          "w-fit min-w-36 max-w-full gap-1 border bg-black/30 ps-2.5 pe-1 text-white sm:max-w-64",
          hidden ? "border-dashed border-white/85 ring-1 ring-border" : "border-black/20",
          dimmed && "opacity-55",
        )}
        data-fire-picture={hidden ? "hidden" : "shown"}
      >
        {background}
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 -z-10",
            hidden ? "bg-black/30" : "bg-gradient-to-r from-black/60 via-black/15 to-black/55",
          )}
        />
        <PopoverTrigger
          openOnHover
          delay={160}
          closeDelay={160}
          aria-label={gt`Preview ${{ app: source.appName }} screenshot`}
          render={
            <button
              type="button"
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start drop-shadow-xs focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white"
            />
          }
        >
          {source.appIconDataUrl ? (
            <img
              src={source.appIconDataUrl}
              alt=""
              draggable={false}
              className="size-4 shrink-0 rounded-sm object-contain"
            />
          ) : (
            <AppWindowIcon className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{source.appName}</span>
        </PopoverTrigger>
        <button
          type="button"
          onClick={onToggle}
          className="h-6 min-w-11 shrink-0 cursor-pointer rounded-full bg-black/45 px-1.5 text-xs font-medium whitespace-nowrap hover:bg-black/65 focus-visible:outline-2 focus-visible:outline-white"
        >
          {toggle}
        </button>
        {close}
      </span>
      <PopoverPopup
        padding="none"
        side="bottom"
        sideOffset={8}
        collisionPadding={16}
        initialFocus={false}
      >
        <div className="w-[min(32rem,calc(100vw-2rem))]" data-fire-preview="">
          <div className="flex items-center gap-2 px-3 py-2">
            <PopoverTitle className="min-w-0 flex-1 wrap-anywhere">{title}</PopoverTitle>
            {hidden ? (
              <Badge variant="secondary">
                <T>Hidden</T>
              </Badge>
            ) : null}
            <Button type="button" size="xs" variant="outline" onClick={onToggle}>
              {toggle}
            </Button>
          </div>
          {url ? (
            <img
              src={url}
              alt={title}
              className="block max-h-[min(18rem,calc(var(--available-height)-3rem))] w-full bg-muted/40 object-contain"
            />
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
