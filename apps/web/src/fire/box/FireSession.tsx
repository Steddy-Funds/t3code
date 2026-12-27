import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SquarePenIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ComposerDictationLevel } from "~/components/chat/ComposerSpeechButton";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { isDraftWorthKeeping } from "../drafts/model";
import { fireEntries, type FireEntry } from "../outbox";
import { type CaptureStatus, type FireCaptures, pastedPicture } from "../outbox/captures";
import { useFireTarget } from "../outbox/client";
import { type SavedSelection } from "../view";
import { FireBox } from "./FireBox";
import { FireSurface, type prepareFirePanel } from "./FireSurface";
import { openFireBox } from "./index";

export interface OpenBox {
  readonly id: string;
  readonly panel: Awaited<ReturnType<typeof prepareFirePanel>>;
  readonly opener?: HTMLElement | undefined;
  readonly openerSelection?: SavedSelection | undefined;
  readonly status?: CaptureStatus;
  readonly presentation: number;
}

export function FireSession({
  box,
  entry,
  captures,
  onClose,
  onNew,
  onError,
  registerFlush,
}: {
  readonly box: OpenBox;
  readonly entry: FireEntry;
  readonly captures: FireCaptures;
  readonly onClose: () => void;
  readonly onNew: () => Promise<void>;
  readonly onError: (error: unknown) => void;
  readonly registerFlush?: (flush: (() => Promise<boolean>) | undefined) => void;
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
    saving: Promise<void>;
    takeCount: number;
    savedCount: number;
    saveFailed: boolean;
  }>({ start: true, saving: Promise.resolve(), takeCount: 0, savedCount: 0, saveFailed: false });
  const phaseRef = useRef<string>("idle");
  const phaseWaiters = useRef(new Set<() => void>());
  const speech = useTextFieldSpeech({
    environmentId: entry.environmentId,
    ownerKey,
    group: "fire",
    text,
    textareaRef,
    label: gt`Fire and forget`,
    cancelOnEscape: false,
    onTextChange: (value) => type(value),
    persistentDraft: {
      endsOnLeave: true,
      readStoredText: () => fireEntries.record(id)?.entry.input.text ?? null,
      commitStoredText: (value) => void fireEntries.edit(id, { text: value }).catch(onError),
      open: () => openFireBox({ entryId: id }),
      onRecording: async (recording) => {
        if (!grantId) return;
        const session = voice.current;
        const at = session.at ?? textareaRef.current?.selectionStart ?? text.length;
        const sendAt = session.sendAt;
        delete session.at;
        delete session.sendAt;
        const job = session.saving.then(async () => {
          await fireEntries.recordSpeech(
            id,
            recording,
            Math.round(recording.size / 64),
            at,
            grantId,
            sendAt,
          );
          session.savedCount += 1;
        });
        session.saving = job.catch((error) => {
          session.saveFailed = true;
          onError(error);
        });
        await job;
      },
    },
  });
  const { available, start, state, status } = speech;
  const voiceActive =
    state.phase === "recording" ||
    state.phase === "transcribing" ||
    state.phase === "post-processing";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track speech controller phase transitions so Escape or draft switches wait for shortcut-stopped recordings
  useEffect(() => {
    phaseRef.current = state.phase;
    if (!voiceActive && phaseWaiters.current.size > 0) {
      for (const resolve of phaseWaiters.current) resolve();
      phaseWaiters.current.clear();
    }
  }, [state.phase, voiceActive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release any pending phase waiters if the session unmounts
  useEffect(() => {
    const waiters = phaseWaiters.current;
    return () => {
      for (const resolve of waiters) resolve();
      waiters.clear();
    };
  }, []);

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
      session.takeCount = Math.max(session.takeCount, session.savedCount) + 1;
      session.at = at;
      const stopping = speech.stop().finally(() => {
        if (session.stopping === stopping) delete session.stopping;
      });
      session.stopping = stopping;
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
    writing.current = write.catch(onError);
  }

  async function pastePictures(files: readonly File[]) {
    const pictures = await Promise.all(files.map(pastedPicture));
    const ready = pictures.filter((picture) => picture !== undefined);
    if (ready.length) await fireEntries.updatePictures(id, (current) => [...current, ...ready]);
    if (ready.length !== files.length) {
      toastManager.add({ type: "error", title: gt`Couldn’t paste picture` });
    }
  }

  function waitForVoiceSettled(): Promise<void> {
    if (
      phaseRef.current !== "recording" &&
      phaseRef.current !== "transcribing" &&
      phaseRef.current !== "post-processing"
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      phaseWaiters.current.add(resolve);
    });
  }

  const flushSession = useStableCallback(async (sendAt?: string): Promise<boolean> => {
    const session = voice.current;
    session.saveFailed = false;
    const active =
      phaseRef.current === "recording" ||
      phaseRef.current === "transcribing" ||
      phaseRef.current === "post-processing";
    const recording = active || Boolean(session.stopping);
    if (sendAt && recording) session.sendAt = sendAt;
    const stopping = stop(textareaRef.current?.selectionStart ?? text.length);
    const expectedSaves = session.takeCount;
    await Promise.all([writing.current, paste.current]);
    await stopping;
    await waitForVoiceSettled();
    await session.saving;
    delete session.sendAt;
    if (recording && (session.savedCount < expectedSaves || session.saveFailed)) {
      session.takeCount = session.savedCount;
      toastManager.add({ type: "error", title: gt`Could not finish voice recording.` });
      return false;
    }
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expose stop-and-save flush hook to FireHost before replacing an open draft
  useEffect(() => {
    if (!registerFlush) return;
    registerFlush(() => flushSession());
    return () => registerFlush(undefined);
  }, [flushSession, registerFlush]);

  function close(action: "send" | "escape" | "list" | "settings" | "new") {
    if (closing.current) return;
    closing.current = true;
    setBusy(true);
    return finish(action)
      .catch((error) => {
        onError(error);
        if (action !== "send" && action !== "new") onClose();
      })
      .finally(() => {
        closing.current = false;
        setBusy(false);
      });
  }

  async function finish(action: "send" | "escape" | "list" | "settings" | "new") {
    const firedAt = new Date().toISOString();
    const flushed = await flushSession(action === "send" ? firedAt : undefined);
    if (!flushed) return;
    if (action === "send") {
      const queued = await fireEntries.fire(id, firedAt);
      if (queued?.state === "draft") return;
      onClose();
      return;
    }
    const latest = fireEntries.record(id);
    const shouldDrop =
      latest !== undefined &&
      latest.order === undefined &&
      !isDraftWorthKeeping(latest.entry, latest);
    if (shouldDrop) {
      await fireEntries.discard(id, captures.discard);
    } else if (action === "new") {
      await fireEntries.shelve(id);
    } else {
      await fireEntries.pause(id);
    }
    if (action === "new") {
      await onNew();
      return;
    }
    onClose();
    if (action === "list") window.dispatchEvent(new CustomEvent("t3:fire:open-list"));
    if (action === "settings") void navigate({ to: "/settings/voice" });
  }
  const escape = () => void close("escape");
  const canStartNew =
    !busy &&
    (text.trim().length > 0 ||
      entry.pictures.length > 0 ||
      state.phase === "recording" ||
      state.phase === "transcribing" ||
      entry.state !== "draft");
  return (
    <FireSurface
      panel={box.panel}
      presentation={box.presentation}
      opener={box.opener}
      openerSelection={box.openerSelection}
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
            paste.current = paste.current.then(() => pastePictures(files)).catch(onError);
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
          onRetryTranscription={() => void fireEntries.retry(id).catch(onError)}
          newAction={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              type="button"
              disabled={!canStartNew}
              aria-label={gt({ context: "verb, starts a new draft" })`New`}
              title={gt({ context: "verb, starts a new draft" })`New`}
              onClick={() => void close("new")}
            >
              <SquarePenIcon />
            </Button>
          }
        />
      )}
    </FireSurface>
  );
}
