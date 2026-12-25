import {
  mailFileShows,
  mailFilesToShow,
  type MailFileGroup,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailFileView } from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { CircleAlertIcon, DownloadIcon, FileIcon, PlayIcon } from "lucide-react";
import { createContext, type ReactNode, use, useState } from "react";

import { useAssetUrls, useAssetUrlState, useShownImageAssetUrlState } from "~/assets/assetUrls";
import { formatBytes } from "~/lib/formatBytes";
import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";

import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import type { MailRef } from "./mailDraft";

interface OpenedPicture {
  readonly pictures: ReadonlyArray<MailFileView>;
  readonly name: string;
}

interface MailPicturePreview {
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly open: (message: AgentMailMessage, name: string) => void;
}

const MailPicturePreviewContext = createContext<MailPicturePreview | null>(null);

function useMailPicturePreview(): MailPicturePreview {
  const viewer = use(MailPicturePreviewContext);
  if (viewer === null) throw new Error("A mail's pictures need a MailPicturePreview around them.");
  return viewer;
}

export function MailPicturePreview({
  mailRef,
  machine,
  children,
}: {
  mailRef: MailRef;
  machine: string;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<OpenedPicture | null>(null);
  const open: MailPicturePreview["open"] = ({ files }, name) =>
    setOpened({
      name,
      pictures: mailFilesToShow(files, new Set()).pictures.filter(({ state }) => state === "here"),
    });
  return (
    <MailPicturePreviewContext value={{ mailRef, machine, open }}>
      {children}
      {opened ? (
        <OpenedPictures mailRef={mailRef} opened={opened} onClose={() => setOpened(null)} />
      ) : null}
    </MailPicturePreviewContext>
  );
}

function OpenedPictures({
  mailRef: { environmentId, mailId },
  opened: { pictures, name },
  onClose,
}: {
  mailRef: MailRef;
  opened: OpenedPicture;
  onClose: () => void;
}) {
  const urls = useAssetUrls(
    environmentId,
    pictures.map(({ sha256 }) => ({ _tag: "mail-file", mailId, sha256 })),
  );
  const index = pictures.findIndex((picture) => picture.name === name);
  if (!urls[index]) return null;
  return (
    <ExpandedImageDialog
      preview={{
        index,
        images: pictures.map((picture, at) => ({
          src: urls[at] ?? null,
          name: picture.caption ?? picture.name,
          mimeType: picture.mimeType,
          ...(mailFileShows(picture) === "video" ? { type: "video" as const } : {}),
        })),
      }}
      onClose={onClose}
    />
  );
}

function useMailFileUrl(file: MailFileView, wanted: boolean): string | "refused" | null {
  const {
    mailRef: { environmentId, mailId },
  } = useMailPicturePreview();
  const resource =
    wanted && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const url = useShownImageAssetUrlState(
    environmentId,
    resource,
    useAssetUrlState(environmentId, resource),
  );
  return url._tag === "Success" ? url.url : url._tag === "Failure" ? "refused" : null;
}

function FileAway({ file }: { file: MailFileView }) {
  const gt = useGT();
  const { machine } = useMailPicturePreview();
  if (file.state === "arriving") {
    return <Skeleton role="status" aria-label={gt`Arriving`} className="absolute inset-0" />;
  }
  return (
    <PictureProblem>
      {file.state === "failed" ? <T>Didn't arrive</T> : gt`Still on ${{ machine }}: no room here`}
    </PictureProblem>
  );
}

function PictureProblem({ children }: { children: ReactNode }) {
  return (
    <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-2 text-center text-2xs text-muted-foreground">
      <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      {children}
    </span>
  );
}

function MailPicture({
  message,
  file,
  fit,
}: {
  message: AgentMailMessage;
  file: MailFileView;
  fit: "tile" | "whole";
}) {
  const gt = useGT();
  const { open } = useMailPicturePreview();
  const [near, setNear] = useState(false);
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const url = useMailFileUrl(file, near);
  const isBroken = url !== null && (url === "refused" || url === brokenUrl);
  const isVideo = mailFileShows(file) === "video";
  const name = file.caption ?? file.name;
  const loadOnceNear = (element: HTMLButtonElement | null) =>
    element === null || near
      ? undefined
      : observeIntersection(element, ({ isIntersecting }) => isIntersecting && setNear(true), {
          rootMargin: "400px",
        });
  const mediaClass =
    fit === "tile" ? "absolute inset-0 size-full object-cover object-top" : "max-h-128 max-w-full";
  return (
    <button
      ref={loadOnceNear}
      type="button"
      aria-label={isVideo ? gt`Play ${{ name }}` : gt`Open ${{ name }}`}
      disabled={file.state !== "here"}
      onClick={() => open(message, file.name)}
      className={cn(
        "relative block overflow-hidden rounded-lg border border-border bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring enabled:cursor-zoom-in enabled:hover:border-foreground/30",
        fit === "tile"
          ? "aspect-8/5 w-full"
          : cn("max-w-full", (url === null || isBroken) && "h-48 w-80"),
      )}
    >
      {file.state !== "here" ? (
        <FileAway file={file} />
      ) : isBroken ? (
        <PictureProblem>
          <T>Couldn't be loaded</T>
        </PictureProblem>
      ) : url === null ? (
        <Skeleton className="absolute inset-0" />
      ) : isVideo ? (
        <>
          <video src={url} muted playsInline preload="metadata" className={mediaClass} />
          <PlayIcon
            aria-hidden
            className="absolute top-1/2 left-1/2 size-8 -translate-1/2 rounded-full bg-black/65 p-2 text-white"
          />
        </>
      ) : (
        <img
          src={url}
          alt=""
          decoding="async"
          className={mediaClass}
          onError={() => setBrokenUrl(url)}
        />
      )}
    </button>
  );
}

export function MailInlinePicture({
  message,
  file,
}: {
  message: AgentMailMessage;
  file: MailFileView;
}) {
  return (
    <span className="my-3 flex flex-col items-start gap-1.5">
      <MailPicture message={message} file={file} fit="whole" />
      {file.caption ? <span className="text-xs text-muted-foreground">{file.caption}</span> : null}
    </span>
  );
}

export function MailFileLink({
  message,
  file,
  label,
}: {
  message: AgentMailMessage;
  file: MailFileView;
  label: string;
}) {
  const { mailRef, open } = useMailPicturePreview();
  const className =
    "cursor-pointer font-medium text-primary underline-offset-3 hover:underline disabled:cursor-default disabled:no-underline disabled:opacity-64";
  if (mailFileShows(file) !== "download") {
    return (
      <button
        type="button"
        disabled={file.state !== "here"}
        className={className}
        onClick={() => open(message, file.name)}
      >
        {label}
      </button>
    );
  }
  return (
    <FileDownload mailRef={mailRef} file={file} className={className}>
      {label}
    </FileDownload>
  );
}

function FileDownload({
  mailRef: { environmentId, mailId },
  file: { sha256, name, state },
  className,
  children,
}: {
  mailRef: MailRef;
  file: MailFileView;
  className: string;
  children: ReactNode;
}) {
  const url = useAssetUrlState(
    environmentId,
    state === "here" ? { _tag: "mail-file", mailId, sha256, disposition: "attachment" } : null,
  );
  return (
    <a href={url._tag === "Success" ? url.url : undefined} download={name} className={className}>
      {children}
    </a>
  );
}

export function MailFiles({
  message,
  named,
}: {
  message: AgentMailMessage;
  named: ReadonlySet<string>;
}) {
  const { groups, pictures, downloads } = mailFilesToShow(message.files, named);
  const [only] = pictures;
  if (pictures.length + downloads.length === 0) return null;
  return (
    <div className="mt-4 flex flex-col gap-4">
      {only !== undefined && pictures.length === 1 ? (
        <MailInlinePicture message={message} file={only} />
      ) : (
        <PictureGroups message={message} groups={groups} count={pictures.length} />
      )}
      {downloads.length > 0 ? (
        <ul className="flex flex-col gap-1.5">
          {downloads.map((file) => (
            <DownloadRow key={file.name} file={file} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function PictureGroups({
  message,
  groups,
  count,
}: {
  message: AgentMailMessage;
  groups: ReadonlyArray<MailFileGroup<MailFileView>>;
  count: number;
}) {
  const gt = useGT();
  const picturesOf = (amount: number) =>
    gt`${plural({ count: amount }, { one: part`${{ count: amount }} picture`, other: part`${{ count: amount }} pictures` })}`;
  return (
    <>
      {groups.length > 1 ? (
        <p className="text-sm text-muted-foreground">
          {`${picturesOf(count)} · ${gt`${plural({ count: groups.length }, { one: part`${{ count: groups.length }} group`, other: part`${{ count: groups.length }} groups` })}`}`}
        </p>
      ) : null}
      {groups.map(({ title, files }) => (
        <section key={title ?? ""} className="flex flex-col gap-2">
          {title === null ? null : (
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="min-w-0 truncate text-xs font-semibold">{title}</h3>
              <span className="shrink-0 text-2xs text-muted-foreground">
                {picturesOf(files.length)}
              </span>
            </div>
          )}
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-x-2 gap-y-2.5">
            {files.map(({ file, place }) => (
              <li key={file.name} className="flex min-w-0 flex-col gap-1">
                <MailPicture message={message} file={file} fit="tile" />
                <span className="truncate text-2xs text-muted-foreground">
                  {`${`${place}`.padStart(2, "0")} · ${file.caption ?? file.name}`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function DownloadRow({ file }: { file: MailFileView }) {
  const gt = useGT();
  const { mailRef, machine } = useMailPicturePreview();
  const away =
    file.state === "arriving"
      ? gt`Arriving`
      : file.state === "failed"
        ? gt`Didn't arrive`
        : file.state === "left_with_sender"
          ? gt`Still on ${{ machine }}: no room here`
          : null;
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border px-3 py-2 text-sm">
      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{file.page?.title ?? file.caption ?? file.name}</span>
      <span className="shrink-0 text-2xs text-muted-foreground">
        {away ?? formatBytes(file.bytes)}
      </span>
      {away === null ? (
        <DownloadButton mailRef={mailRef} file={file} label={gt`Download ${{ name: file.name }}`} />
      ) : null}
    </li>
  );
}

function DownloadButton({
  mailRef: { environmentId, mailId },
  file,
  label,
}: {
  mailRef: MailRef;
  file: MailFileView;
  label: string;
}) {
  const url = useAssetUrlState(environmentId, {
    _tag: "mail-file",
    mailId,
    sha256: file.sha256,
    disposition: "attachment",
  });
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      className="ml-auto"
      disabled={url._tag !== "Success"}
      render={
        url._tag === "Success" ? (
          <a href={url.url} download={file.name} aria-label={label} />
        ) : undefined
      }
      aria-label={label}
    >
      <DownloadIcon />
    </Button>
  );
}
