import { T, useGT } from "gt-react";
import { ArrowUpIcon, ClockIcon, MicOffIcon, SendIcon, SquareIcon, XIcon } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useState } from "react";
import { Button, InlineButton } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import type { FireEntry, FireEntryPicture } from "../outbox";
import type { CaptureStatus } from "../outbox/captures";
import { fireView } from "../view/pieces";
import { PicturePill } from "./PicturePill";
import { ViewChip, ViewDetails } from "./ViewChip";

export interface FireBoxProps {
  readonly entry: FireEntry;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly microphone?: "idle" | "blocked" | "recording" | "preparing";
  readonly recordingStartedAt?: number | null;
  readonly meter?: ReactNode;
  readonly captureStatus?: CaptureStatus;
  readonly supportsDesktop?: boolean | undefined;
  readonly native?: boolean;
  readonly busy?: boolean;
  readonly onChange: (text: string) => void;
  readonly onStop: (at: number) => void;
  readonly onSpeechSettings: () => void;
  readonly onPaste: (pictures: readonly File[]) => void;
  readonly onAllow: () => void;
  readonly onRemove: (picture: FireEntryPicture) => void;
  readonly onToggle: (picture: FireEntryPicture) => void;
  readonly onView: (leftOut: readonly string[]) => void;
  readonly onSend: () => void;
  readonly onEscape: () => void;
  readonly onList: () => void;
  readonly onRetryTranscription?: () => void;
  readonly newAction?: ReactNode;
}

function RecordingTime({ since }: { since: number }) {
  const [seconds, setSeconds] = useState(() => Math.floor((Date.now() - since) / 1000));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the recording timer follows wall time even after sleep
  useEffect(() => {
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - since) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [since]);
  return (
    <span className="text-xs font-medium tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

export function FireBox(props: FireBoxProps) {
  const gt = useGT();
  const { entry, text, microphone, textareaRef, busy } = props;
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const view = fireView(entry.input);
  const recording = microphone === "recording";
  const canSend = !busy && (recording || text.trim().length > 0);
  const legacyServer = props.supportsDesktop === false;
  const details = view && {
    record: view,
    leftOut: entry.viewLeftOut ?? [],
    expanded,
    dimmed: legacyServer,
    onExpand: setExpanded,
    onChange: props.onView,
  };
  const stop = () => props.onStop(textareaRef.current?.selectionStart ?? text.length);

  return (
    <section
      data-fire-box=""
      className="@container flex min-h-0 flex-col text-foreground"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
          return;
        event.stopPropagation();
        event.preventDefault();
        if (preview) setPreview(null);
        else props.onEscape();
      }}
    >
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-3.5 py-2">
        <div className="flex shrink-0 items-center gap-2">
          <SendIcon className="size-4 shrink-0" />
          <h2 className="text-sm font-medium whitespace-nowrap">
            <T>Fire and forget</T>
          </h2>
        </div>
        <span className="min-w-0 flex-1" />
        {recording ? (
          <div className="flex shrink-0 items-center gap-2">
            {props.recordingStartedAt != null ? (
              <RecordingTime since={props.recordingStartedAt} />
            ) : null}
            <button
              type="button"
              aria-label={gt`Stop recording`}
              onClick={stop}
              className="grid size-7 cursor-pointer place-items-center rounded-full bg-destructive/10 text-destructive-foreground hover:bg-destructive/20 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <SquareIcon className="size-3 fill-current" />
            </button>
          </div>
        ) : null}
        <div className="flex shrink-0 items-center gap-0.5 @min-[28rem]:order-3">
          {props.newAction}
          <Button
            size="icon-sm"
            variant="ghost-muted"
            type="button"
            aria-label={gt`Fired messages`}
            onClick={props.onList}
          >
            <ClockIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            type="button"
            aria-label={gt`Close`}
            onClick={props.onEscape}
          >
            <XIcon />
          </Button>
        </div>
        {!recording && entry.state === "transcribing" ? (
          <span
            role="status"
            className="flex basis-full items-center justify-end text-xs whitespace-nowrap text-muted-foreground @min-[28rem]:order-2 @min-[28rem]:basis-auto"
          >
            <T>Transcribing…</T>
          </span>
        ) : !recording && entry.state === "untranscribed" && props.onRetryTranscription ? (
          <span
            role="status"
            className="flex basis-full items-center justify-end gap-1.5 text-xs whitespace-nowrap text-destructive-foreground @min-[28rem]:order-2 @min-[28rem]:basis-auto"
          >
            <T>Transcription failed</T>
            <Button size="xs" variant="outline" type="button" onClick={props.onRetryTranscription}>
              <T>Retry</T>
            </Button>
          </span>
        ) : null}
      </header>
      <div
        className={cn(
          "relative min-h-0 overflow-y-auto px-1.5 text-base",
          recording && !text && "[&_textarea]:placeholder:text-transparent",
        )}
      >
        <Textarea
          unstyled
          ref={textareaRef}
          rows={3}
          readOnly={busy}
          aria-label={gt`Message`}
          placeholder={gt`What’s on your mind?`}
          value={text}
          className="block [&_textarea]:block [&_textarea]:resize-none"
          onBeforeInput={stop}
          onChange={(event) => props.onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.stopPropagation();
              if (canSend) props.onSend();
            } else if (
              (!event.metaKey && !event.ctrlKey && event.key.length === 1) ||
              ["Backspace", "Delete", "Enter"].includes(event.key)
            )
              stop();
          }}
          onPaste={(event) => {
            const pictures = Array.from(event.clipboardData.files).filter((file) =>
              file.type.startsWith("image/"),
            );
            if (!pictures.length) return;
            event.preventDefault();
            props.onPaste(pictures);
          }}
          onDrop={(event) => event.preventDefault()}
        />
        {recording && !text ? (
          <div
            role="status"
            className="pointer-events-none absolute inset-0 flex items-center gap-3 px-4 text-muted-foreground"
          >
            <span className="text-sm">
              <T>Listening</T>
            </span>
            {props.meter}
          </div>
        ) : null}
      </div>
      <footer className="flex items-end gap-2 px-3.5 pt-2 pb-3.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {details ? <ViewChip {...details} /> : null}
          {entry.pictures.map((picture) => (
            <PicturePill
              key={picture.id}
              picture={picture}
              dimmed={legacyServer && Boolean(picture.source || picture.captureId)}
              preview={preview === picture.id}
              onPreview={(open) =>
                setPreview((current) =>
                  open ? picture.id : current === picture.id ? null : current,
                )
              }
              onToggle={() => props.onToggle(picture)}
              onRemove={() => {
                if (preview === picture.id) setPreview(null);
                props.onRemove(picture);
              }}
            />
          ))}
          {props.captureStatus === "permission" ? (
            <span className="inline-flex h-9 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground sm:h-8">
              <T>No screenshot</T>
              <InlineButton type="button" onClick={props.onAllow}>
                <T>Allow</T>
              </InlineButton>
            </span>
          ) : props.captureStatus === "failed" ? (
            <span
              role="status"
              className="inline-flex h-9 items-center text-xs whitespace-nowrap text-muted-foreground sm:h-8"
            >
              <T>Couldn't capture</T>
            </span>
          ) : null}
          {microphone === "blocked" ? (
            <span className="inline-flex h-9 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground sm:h-8">
              <MicOffIcon className="size-3.5" />
              <T>Mic blocked</T>
              <InlineButton type="button" onClick={props.onSpeechSettings}>
                <T>Settings</T>
              </InlineButton>
            </span>
          ) : null}
          {legacyServer ? (
            <span
              role="status"
              className="inline-flex min-h-9 basis-full items-center text-xs text-muted-foreground sm:min-h-8"
            >
              <T>This server doesn’t support screenshots or view context.</T>
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          size="icon-pill"
          disabled={!canSend}
          aria-label={gt`Send`}
          onClick={props.onSend}
        >
          <ArrowUpIcon />
        </Button>
      </footer>
      {details && expanded ? <ViewDetails {...details} /> : null}
      {props.native && preview ? <div aria-hidden className="h-[22rem] shrink-0" /> : null}
    </section>
  );
}
