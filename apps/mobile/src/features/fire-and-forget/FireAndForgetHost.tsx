import { useAtomValue } from "@effect/atom-react";
import { AudioModule, RecordingPresets } from "expo-audio";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState, Modal, Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { Toast } from "../../components/ui/Toast";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";
import {
  canDeleteFireItem,
  closeFireVoiceRecorder,
  deleteFireQueueItem,
  dismissFireToast,
  enqueueFireTextNote,
  enqueueFireVoiceNote,
  fireQueueItemsAtom,
  fireRecorderOpenAtom,
  fireToastAtom,
  openFireVoiceRecorder,
  retryFireQueueItem,
} from "./fireAndForgetRuntime";
import { FireResultToast } from "./FireDelivery";
import { fireTargetsAtom } from "./fireEnvironment";
import { formatFireDuration, type FireQueueItem } from "./fireQueueModel";

const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;

const FIRE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
};

const METER_SLOTS = Array.from({ length: 16 }, (_, slot) => `meter-${slot}`);

function normalizeMeterLevel(db: number | undefined): number {
  if (db === undefined || !Number.isFinite(db)) return 0.14;
  const clamped = Math.max(-55, Math.min(0, db));
  return Math.max(0.14, (clamped + 55) / 55);
}

type StartedRecorderSession =
  | {
      readonly ok: true;
      readonly recorder: InstanceType<typeof AudioModule.AudioRecorder>;
      readonly token: ReturnType<typeof acquireAudioSession>;
    }
  | {
      readonly ok: false;
      readonly permissionDenied?: boolean;
      readonly error?: string;
    };

async function startRecorderSession(): Promise<StartedRecorderSession> {
  try {
    const perm = await AudioModule.requestRecordingPermissionsAsync();
    if (!perm.granted) {
      return { ok: false, permissionDenied: true };
    }
    const token = acquireAudioSession("recording");
    const activated = await activateAudioSession(token, {
      allowBluetoothRecording: true,
      mixWithOthers: Platform.OS === "ios",
    });
    if (!activated) {
      await releaseAudioSession(token).catch(() => {});
      return { ok: false };
    }
    const recorder = new AudioModule.AudioRecorder(FIRE_RECORDING_OPTIONS);
    try {
      await recorder.prepareToRecordAsync();
      recorder.record();
      return { ok: true, recorder, token };
    } catch (error) {
      try {
        recorder.release();
      } catch {}
      await releaseAudioSession(token).catch(() => {});
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function stopAndReleaseRecorder(
  recorder: InstanceType<typeof AudioModule.AudioRecorder> | null,
  token: ReturnType<typeof acquireAudioSession> | null,
  startedAt: number,
  deleteTempFile: boolean,
): Promise<{ readonly uri: string | null; readonly durationMs: number }> {
  let uri: string | null = null;
  let durationMs = Math.max(0, Date.now() - startedAt);
  if (recorder) {
    try {
      const status = recorder.getStatus();
      if (status.durationMillis > 0) durationMs = status.durationMillis;
      if (status.isRecording) {
        await recorder.stop();
      }
      uri = recorder.uri ?? status.url ?? null;
    } catch {
      uri = recorder.uri ?? null;
    }
    try {
      recorder.release();
    } catch {}
  }
  if (token) {
    await releaseAudioSession(token).catch(() => {});
  }
  if (deleteTempFile && uri) {
    try {
      new File(uri).delete();
    } catch {}
    return { uri: null, durationMs: 0 };
  }
  return { uri, durationMs };
}

function FireVoiceRecorderModal() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<"starting" | "recording" | "saving" | "typing" | "error">(
    "starting",
  );
  const [elapsedMs, setElapsedMs] = useState(0);
  const [bars, setBars] = useState<ReadonlyArray<number>>(() =>
    Array<number>(METER_SLOTS.length).fill(0.16),
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [typedText, setTypedText] = useState("");
  const isOnline = useAtomValue(
    fireTargetsAtom,
    ({ ready, targets, preferred }) =>
      ready && targets.some(({ environmentId }) => !preferred || environmentId === preferred),
  );

  const recorderRef = useRef<InstanceType<typeof AudioModule.AudioRecorder> | null>(null);
  const audioTokenRef = useRef<ReturnType<typeof acquireAudioSession> | null>(null);
  const startedAtRef = useRef<number>(0);
  const finalizedRef = useRef(false);
  const [unsaved, setUnsaved] = useState<{
    readonly recordingUri: string;
    readonly durationMs: number;
  } | null>(null);

  async function releaseResources(deleteTempFile: boolean) {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    const token = audioTokenRef.current;
    audioTokenRef.current = null;
    return stopAndReleaseRecorder(recorder, token, startedAtRef.current, deleteTempFile);
  }

  async function handleSaveRecording() {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    setPhase("saving");
    const { uri, durationMs } = await releaseResources(false);
    const recording = unsaved ?? (uri ? { recordingUri: uri, durationMs } : null);
    if (!recording) {
      finalizedRef.current = false;
      setErrorText(gt`Could not read the recording.`);
      setPhase("error");
      return;
    }
    try {
      await enqueueFireVoiceNote(recording);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      closeFireVoiceRecorder();
    } catch {
      finalizedRef.current = false;
      setUnsaved(recording);
      setErrorText(gt`Could not save the recording on this device.`);
      setPhase("error");
    }
  }

  async function handleCancel() {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    await releaseResources(true);
    if (unsaved) {
      try {
        new File(unsaved.recordingUri).delete();
      } catch {}
    }
    closeFireVoiceRecorder();
  }

  async function handleSendTyped() {
    if (finalizedRef.current) return;
    const trimmed = typedText.trim();
    if (!trimmed) return;
    finalizedRef.current = true;
    await releaseResources(true);
    try {
      await enqueueFireTextNote(trimmed);
      closeFireVoiceRecorder();
    } catch {
      finalizedRef.current = false;
      Dialog.alert(gt`Could not save the note on this device.`);
    }
  }

  async function switchToTyping() {
    await releaseResources(true);
    setPhase("typing");
  }

  const awaitingRecorder = useEffectEvent(() => phase === "starting" && !finalizedRef.current);
  const saveOnBackground = useEffectEvent(() => {
    void handleSaveRecording();
  });

  const showRecorderError = useEffectEvent(
    (failure: Extract<StartedRecorderSession, { ok: false }>) => {
      setErrorText(
        failure.permissionDenied
          ? gt`Microphone access is off. Allow it in Settings or type a note.`
          : (failure.error ?? gt`Could not start recording.`),
      );
      setPhase("error");
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages native AudioRecorder lifecycle while the voice-note modal is mounted
  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "background" && !finalizedRef.current && recorderRef.current) {
        saveOnBackground();
      }
    });

    void startRecorderSession().then((started) => {
      if (cancelled || !awaitingRecorder()) {
        if (started.ok) {
          void stopAndReleaseRecorder(started.recorder, started.token, Date.now(), true);
        }
        return;
      }
      if (!started.ok) {
        showRecorderError(started);
        return;
      }
      recorderRef.current = started.recorder;
      audioTokenRef.current = started.token;
      startedAtRef.current = Date.now();
      setPhase("recording");
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

      pollTimer = setInterval(() => {
        const current = recorderRef.current;
        if (!current) return;
        const status = current.getStatus();
        const duration =
          status.durationMillis > 0
            ? status.durationMillis
            : Math.max(0, Date.now() - startedAtRef.current);
        setElapsedMs(duration);
        const level = normalizeMeterLevel(status.metering);
        setBars((prev) => [...prev.slice(1), level]);
      }, 90);
    });

    return () => {
      cancelled = true;
      appStateSub.remove();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (!finalizedRef.current) {
        const recorder = recorderRef.current;
        recorderRef.current = null;
        const token = audioTokenRef.current;
        audioTokenRef.current = null;
        void stopAndReleaseRecorder(recorder, token, startedAtRef.current, true);
      }
    };
  }, []);

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => void handleCancel()}>
      <View
        className="flex-1 justify-end bg-black/55 px-4"
        style={{ paddingBottom: Math.max(insets.bottom, 20) + 12 }}
      >
        <View className="rounded-3xl border border-border bg-card p-5 shadow-xl">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <View className="flex-row items-center gap-2">
              <View className="size-2.5 rounded-full bg-danger" />
              <AppText className="font-t3-bold text-base text-foreground">
                {phase === "typing" ? gt`Fire and forget` : gt`Voice note`}
              </AppText>
            </View>
            <AppText className="font-t3-medium text-xs text-foreground-muted">
              {isOnline ? gt`Online · best model` : gt`Offline · saving on device`}
            </AppText>
          </View>

          {phase === "typing" ? (
            <View className="mt-4 gap-3">
              <TextInput
                autoFocus
                multiline
                value={typedText}
                onChangeText={setTypedText}
                placeholder={gt`Type a note to send now or when back online…`}
                placeholderTextColor="#888888"
                className="min-h-[96px] rounded-2xl border border-border bg-screen p-3 text-base text-foreground"
                textAlignVertical="top"
              />
              <View className="flex-row flex-wrap items-center justify-between gap-3">
                <Button label={gt`Cancel`} tone="secondary" onPress={() => void handleCancel()} />
                <Button
                  label={isOnline ? gt({ context: "verb, send a note" })`Fire` : gt`Save offline`}
                  icon="arrow.up.circle"
                  tone="primary"
                  disabled={typedText.trim().length === 0}
                  onPress={() => void handleSendTyped()}
                />
              </View>
            </View>
          ) : phase === "error" ? (
            <View className="mt-4 gap-3">
              <AppText className="text-sm text-danger-foreground">{errorText}</AppText>
              <View className="flex-row flex-wrap items-center justify-between gap-3">
                <Button
                  label={unsaved ? gt`Discard` : gt`Close`}
                  tone="secondary"
                  onPress={() => void handleCancel()}
                />
                <Button
                  label={unsaved ? gt`Retry` : gt`Type note`}
                  tone="primary"
                  onPress={() => (unsaved ? void handleSaveRecording() : void switchToTyping())}
                />
              </View>
            </View>
          ) : (
            <View className="mt-5 items-center gap-4">
              <View className="h-14 w-full flex-row items-center justify-center gap-1.5">
                {METER_SLOTS.map((slot, idx) => (
                  <View
                    key={slot}
                    className="w-1.5 rounded-full bg-primary"
                    style={{ height: Math.round(8 + (bars[idx] ?? 0.16) * 44) }}
                  />
                ))}
              </View>
              <AppText className="font-t3-bold text-2xl text-foreground">
                {formatFireDuration(elapsedMs)}
              </AppText>
              <AppText className="text-center text-xs text-foreground-muted">
                {phase === "saving"
                  ? gt`Saving voice note…`
                  : isOnline
                    ? gt`The best available model transcribes your voice note.`
                    : gt`No network needed · stored on device until you reconnect`}
              </AppText>
              <View className="mt-2 w-full flex-row flex-wrap items-center justify-between gap-2">
                <Button
                  label={gt`Cancel`}
                  size="compact"
                  tone="secondary"
                  disabled={phase === "saving"}
                  onPress={() => void handleCancel()}
                />
                <Button
                  label={gt({ context: "verb, switch to typing" })`Type`}
                  size="compact"
                  tone="text"
                  disabled={phase === "saving"}
                  onPress={() => void switchToTyping()}
                />
                <Button
                  label={isOnline ? gt({ context: "verb, send a note" })`Fire` : gt`Save offline`}
                  icon="arrow.up.circle"
                  tone="primary"
                  loading={phase === "saving"}
                  disabled={phase === "starting"}
                  onPress={() => void handleSaveRecording()}
                />
              </View>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

function FireQueueSheetModal(props: {
  readonly visible: boolean;
  readonly items: ReadonlyArray<FireQueueItem>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { targets, preferred, ready } = useAtomValue(fireTargetsAtom);
  const labels = useSavedEnvironmentLabels();

  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose}>
      <View className="flex-1 justify-end bg-black/50">
        <View
          className="max-h-[75%] rounded-t-3xl border-t border-border bg-card px-5 pt-5"
          style={{ paddingBottom: Math.max(insets.bottom, 16) + 12 }}
        >
          <View className="mb-3 flex-row items-center justify-between">
            <AppText className="flex-1 font-t3-bold text-lg text-foreground">
              {gt`Pending notes`}
            </AppText>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close pending notes`}
              onPress={props.onClose}
              className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
            >
              <SymbolView name="xmark" size={15} tintColorClassName="accent-foreground" />
            </Pressable>
          </View>

          <ScrollView className="max-h-[380px]" contentContainerClassName="gap-2.5 pb-4">
            {props.items.map((item) => {
              const machine = item.target && labels.get(item.target.environmentId);
              const online = item.target
                ? targets.some(
                    (target) =>
                      target.environmentId === item.target?.environmentId &&
                      target.method === item.target.method,
                  )
                : ready &&
                  targets.some(({ environmentId }) => !preferred || environmentId === preferred);
              return (
                <View key={item.id} className="rounded-2xl border border-border bg-screen p-3.5">
                  <View className="flex-row flex-wrap items-center justify-between gap-2">
                    <View className="flex-row items-center gap-2">
                      <SymbolView
                        name={item.audioFileName ? "waveform" : "arrow.up.circle"}
                        size={14}
                        tintColorClassName="accent-primary"
                      />
                      <AppText className="font-t3-medium text-xs text-foreground-muted">
                        {item.audioFileName
                          ? gt`Voice note · ${{ duration: formatFireDuration(item.durationMs) }}`
                          : item.source === "siri"
                            ? gt`Siri note`
                            : gt`Note`}
                      </AppText>
                    </View>
                    <AppText className="shrink text-xs text-foreground-muted">
                      {item.status === "transcribing"
                        ? gt`Transcribing…`
                        : item.status === "sending"
                          ? gt`Sending…`
                          : item.status === "failed"
                            ? gt`Failed`
                            : !online
                              ? machine
                                ? gt`Waiting for ${{ title: machine }}`
                                : gt`Saved offline`
                              : item.target
                                ? gt`Awaiting confirmation`
                                : gt`Queued`}
                    </AppText>
                  </View>

                  {item.text ? (
                    <AppText className="mt-1.5 text-sm text-foreground" numberOfLines={3}>
                      {item.text}
                    </AppText>
                  ) : null}

                  {item.error ? (
                    <AppText className="mt-1 text-sm text-danger-foreground">{item.error}</AppText>
                  ) : null}

                  {item.status === "failed" || item.status === "pending" ? (
                    <View className="mt-2.5 flex-row items-center justify-end gap-2">
                      {item.status === "failed" || online ? (
                        <Button
                          label={gt`Retry`}
                          size="compact"
                          tone="secondary"
                          onPress={() =>
                            void retryFireQueueItem(item.id).catch(() =>
                              Dialog.alert(gt`Could not save the note on this device.`),
                            )
                          }
                        />
                      ) : null}
                      {canDeleteFireItem(item) ? (
                        <Button
                          label={gt`Delete`}
                          size="compact"
                          tone="danger"
                          onPress={() =>
                            void deleteFireQueueItem(item.id).catch(() =>
                              Dialog.alert(gt`Could not delete the note.`),
                            )
                          }
                        />
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>

          <View className="pt-2">
            <Button
              label={gt`Record voice note`}
              icon="waveform"
              tone="primary"
              fullWidth
              onPress={() => {
                props.onClose();
                openFireVoiceRecorder();
              }}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

export function FireAndForgetHost(props: { readonly onOpen: (deepLink: string) => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const items = useAtomValue(fireQueueItemsAtom);
  const recorderOpen = useAtomValue(fireRecorderOpenAtom);
  const toast = useAtomValue(fireToastAtom);
  const [sheetOpen, setSheetOpen] = useState(false);

  if (sheetOpen && items.length === 0) setSheetOpen(false);
  const busy = items.some((item) => item.status === "transcribing" || item.status === "sending");
  const failedCount = items.filter((item) => item.status === "failed").length;
  const pillLabel = busy
    ? items.some((item) => item.status === "transcribing")
      ? gt`Transcribing voice note…`
      : gt`Sending note…`
    : failedCount > 0
      ? gt`${plural({ count: failedCount }, { one: "1 failed note", other: part`${{ count: failedCount }} failed notes` })}`
      : gt`${plural({ count: items.length }, { one: "1 pending note", other: part`${{ count: items.length }} pending notes` })}`;

  return (
    <>
      {!recorderOpen && !sheetOpen ? (
        <View
          pointerEvents="box-none"
          className="absolute inset-x-4 z-50"
          style={{ top: Math.max(insets.top, 12) + 6 }}
        >
          {toast ? (
            <Toast
              message={toast.message}
              description={toast.description}
              tone={toast.tone}
              dismissMode="swipe"
              onDismiss={dismissFireToast}
              leading={
                <SymbolView name="arrow.up.circle" size={16} tintColorClassName="accent-primary" />
              }
              action={
                toast.deepLink
                  ? {
                      label: gt`Open`,
                      onPress: () => {
                        const target = toast.deepLink!;
                        dismissFireToast();
                        props.onOpen(target);
                      },
                    }
                  : undefined
              }
            />
          ) : (
            <FireResultToast onOpen={props.onOpen} />
          )}
        </View>
      ) : null}

      {items.length > 0 && !recorderOpen ? (
        <View
          pointerEvents="box-none"
          className="absolute inset-x-4 z-40 items-center"
          style={{ bottom: Math.max(insets.bottom, 12) + 62 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pillLabel}
            onPress={() => setSheetOpen(true)}
            className="flex-row items-center gap-2 rounded-full border border-border bg-card px-4 py-2 shadow-md shadow-black/15 active:opacity-80"
          >
            {busy ? (
              <AppActivityIndicator size="small" colorClassName="accent-primary" />
            ) : (
              <SymbolView
                name={failedCount > 0 ? "exclamationmark.triangle" : "waveform"}
                size={14}
                tintColorClassName={failedCount > 0 ? "accent-danger" : "accent-primary"}
              />
            )}
            <AppText className="font-t3-medium text-xs text-foreground">{pillLabel}</AppText>
          </Pressable>
        </View>
      ) : null}

      {recorderOpen ? <FireVoiceRecorderModal /> : null}
      <FireQueueSheetModal
        visible={sheetOpen && items.length > 0}
        items={items}
        onClose={() => setSheetOpen(false)}
      />
    </>
  );
}
