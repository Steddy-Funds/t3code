import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { ComposerDictationLevel } from "~/components/chat/ComposerSpeechButton";
import { toastManager } from "~/components/ui/toast";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { fireEntries, type FireEntry } from "../outbox";
import { type CaptureStatus, type FireCaptures, pastedPicture } from "../outbox/captures";
import { useFireTarget } from "../outbox/client";
import { FireBox } from "./FireBox";
import { FireSurface, type prepareFirePanel } from "./FireSurface";
import { openFireBox } from "./index";

export interface OpenBox {
  readonly id: string;
  readonly panel: Awaited<ReturnType<typeof prepareFirePanel>>;
  readonly opener?: HTMLElement | undefined;
  readonly status?: CaptureStatus;
  readonly presentation: number;
}

export function FireSession({
  box,
  entry,
  captures,
  onClose,
  onError,
}: {
  readonly box: OpenBox;
  readonly entry: FireEntry;
  readonly captures: FireCaptures;
  readonly onClose: () => void;
  readonly onError: (error: unknown) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { id } = entry;
  const target = useFireTarget(entry.environmentId);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [typing, setTyping] = useState<{ text: string; transcript: string | undefined }>();
  const text = typing?.text ?? entry.input.text;
  const take = fireEntries.record(id)?.recording;
  const renderedTranscript = take?.inserted !== undefined ? take.id : undefined;
  const [busy, setBusy] = useState(false);
  const closing = useRef(false);
  const paste = useRef(Promise.resolve());
  const writing = useRef<Promise<unknown>>(Promise.resolve());
  const { grantId } = useVoiceTranscriptionDestination();
  const ownerKey = "fire:" + id;
  const voice = useRef<{
    start: boolean;
    at?: number;
    sendAt?: string;
    stopping?: Promise<void>;
    saved?: boolean;
    pending?: () => Promise<void>;
  }>({ start: true });
  const speech = useTextFieldSpeech({
    environmentId: entry.environmentId,
    ownerKey,
    group: "fire",
    text,
    textareaRef,
    label: gt`Fire and forget`,
    onTextChange: (value) => type(value),
    persistentDraft: {
      endsOnLeave: true,
      readStoredText: () => fireEntries.record(id)?.entry.input.text ?? null,
      commitStoredText: (value) => void fireEntries.edit(id, { text: value }).catch(onError),
      open: () => openFireBox({ entryId: id }),
      onRecording: async (recording) => {
        if (!grantId) return;
        const state = voice.current;
        const at = state.at ?? text.length;
        state.pending = async () => {
          await fireEntries.recordSpeech(
            id,
            recording,
            Math.round(recording.size / 64),
            at,
            grantId,
            state.sendAt,
          );
          state.saved = true;
          delete state.pending;
        };
        await state.pending();
      },
    },
  });
  const { available, start, state, status } = speech;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acquire the main window's microphone once, only with an existing dictation grant
  useEffect(() => {
    if (
      !grantId ||
      !available ||
      state.phase !== "idle" ||
      entry.state !== "draft" ||
      (status?.supported && status.state === "missing-model")
    )
      return;
    let live = true;
    queueMicrotask(() => {
      if (!live || !voice.current.start || closing.current) return;
      voice.current.start = false;
      void start().catch(onError);
    });
    return () => {
      live = false;
    };
  }, [available, entry.state, grantId, onError, start, state.phase, status]);

  function stop(at: number) {
    const session = voice.current;
    session.start = false;
    if (state.phase === "preparing") speech.cancel();
    else if (state.phase === "recording" && !session.stopping) {
      session.at = at;
      session.stopping = speech.stop();
    }
    return session.stopping;
  }

  function type(value: string) {
    if (closing.current) return;
    const transcript = typing ? typing.transcript : renderedTranscript;
    const edit = { text: value, transcript };
    setTyping(edit);
    const write = fireEntries.type(id, value, transcript).then(() => {
      setTyping((latest) => (latest === edit ? undefined : latest));
    });
    writing.current = write;
    void write.catch(onError);
  }

  async function pastePictures(files: readonly File[]) {
    const pictures = await Promise.all(files.map(pastedPicture));
    const ready = pictures.filter((picture) => picture !== undefined);
    if (ready.length) await fireEntries.updatePictures(id, (current) => [...current, ...ready]);
    if (ready.length !== files.length) {
      toastManager.add({ type: "error", title: gt`Couldn’t paste picture` });
    }
  }

  function close(action: "send" | "escape" | "list" | "settings") {
    if (closing.current) return;
    closing.current = true;
    setBusy(true);
    return finish(action)
      .catch(onError)
      .finally(() => {
        closing.current = false;
        setBusy(false);
      });
  }

  async function finish(action: "send" | "escape" | "list" | "settings") {
    const session = voice.current;
    const firedAt = new Date().toISOString();
    const recording =
      state.phase === "recording" || state.phase === "transcribing" || !!session.stopping;
    const stopping = stop(textareaRef.current?.selectionStart ?? text.length);
    await Promise.all([writing.current, paste.current]);
    if (action === "send") session.sendAt = firedAt;
    await stopping;
    if (session.pending) await session.pending();
    if (recording && !session.saved) {
      delete session.stopping;
      delete session.sendAt;
      toastManager.add({ type: "error", title: gt`Could not finish voice recording.` });
      return;
    }
    if (action === "send") {
      const queued = await fireEntries.fire(id, firedAt);
      if (queued?.state === "draft") return;
    } else await fireEntries.shelve(id);
    onClose();
    if (action === "list") window.dispatchEvent(new CustomEvent("t3:fire:open-list"));
    if (action === "settings") void navigate({ to: "/settings/voice" });
  }
  const escape = () => void close("escape");
  return (
    <FireSurface
      panel={box.panel}
      presentation={box.presentation}
      opener={box.opener}
      textareaRef={textareaRef}
      onClose={escape}
    >
      {(native) => (
        <FireBox
          native={native}
          entry={entry}
          text={text}
          busy={busy}
          textareaRef={textareaRef}
          microphone={
            state.errorCode === "microphone-blocked"
              ? "blocked"
              : state.phase === "recording" || state.phase === "preparing"
                ? state.phase
                : "idle"
          }
          recordingStartedAt={speech.recordingStartedAt}
          meter={
            state.phase === "recording" ? (
              <ComposerDictationLevel ownerKey={ownerKey} size="compact" live />
            ) : null
          }
          supportsDesktop={target.desktop}
          captureStatus={box.status}
          onChange={type}
          onStop={stop}
          onSpeechSettings={() => void close("settings")}
          onPaste={(files) => {
            paste.current = paste.current.then(() => pastePictures(files));
            void paste.current.catch(onError);
          }}
          onAllow={() =>
            void window.desktopBridge?.requestSnapShotPermissions(false).catch(onError)
          }
          onRemove={(picture) => void captures.remove(id, picture).catch(onError)}
          onToggle={(picture) =>
            void fireEntries
              .updatePictures(id, (current) =>
                current.map((item) =>
                  item.id === picture.id ? { ...item, hidden: !item.hidden } : item,
                ),
              )
              .catch(onError)
          }
          onView={(viewLeftOut) => void fireEntries.edit(id, { viewLeftOut }).catch(onError)}
          onSend={() => void close("send")}
          onEscape={escape}
          onList={() => void close("list")}
        />
      )}
    </FireSurface>
  );
}
