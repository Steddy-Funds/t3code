import { useAtomValue } from "@effect/atom-react";
import { AudioModule, RecordingPresets } from "expo-audio";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { Toast, topToastOffset } from "../../components/ui/Toast";
import { appAtomRegistry } from "../../state/atom-registry";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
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
import {
  addFireLiveActivityInteractionListener,
  claimFireRecordingLiveActivity,
  dismissFireLiveActivity,
  startOrUpdateFireLiveActivity,
  type FireLiveActivityAction,
} from "./fireLiveActivity";
import {
  fireQueueStatusLabel,
  fireTargetStatus,
  fireWaitReason,
  formatFireDuration,
  type FireQueueItem,
} from "./fireQueueModel";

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
let keepAwakeSequence = 0;

function keepFireRecorderAwake(): () => void {
  const tag = `fire-voice-note:${++keepAwakeSequence}`;
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  return () => void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
}

function normalizeMeterLevel(db: number | undefined): number {
  if (db === undefined || !Number.isFinite(db)) return 0.14;
  const clamped = Math.max(-55, Math.min(0, db));
  return Math.max(0.14, (clamped + 55) / 55);
}

export type StartedRecorderSession =
  | {
      readonly ok: true;
      readonly recorder: InstanceType<typeof AudioModule.AudioRecorder>;
      readonly token: ReturnType<typeof acquireAudioSession>;
    }
  | {
      readonly ok: false;
      readonly permissionDenied?: boolean;
      readonly busy?: boolean;
      readonly cancelled?: boolean;
      readonly error?: string;
    };

export async function startFireRecorderSession(options?: {
  readonly isCancelled?: () => boolean;
  readonly onToken?: (token: ReturnType<typeof acquireAudioSession>) => void;
}): Promise<StartedRecorderSession> {
  const isCancelled = () => options?.isCancelled?.() === true;
  let token: ReturnType<typeof acquireAudioSession> | null = null;
  let recorder: InstanceType<typeof AudioModule.AudioRecorder> | null = null;
  try {
    const perm = await AudioModule.requestRecordingPermissionsAsync();
    if (isCancelled()) return { ok: false, cancelled: true };
    if (!perm.granted) {
      return { ok: false, permissionDenied: true };
    }
    const acquired = acquireAudioSession("recording");
    if (!isAudioSessionOwner(acquired)) {
      await releaseAudioSession(acquired).catch(() => {});
      return { ok: false, busy: true };
    }
    token = acquired;
    options?.onToken?.(token);
    if (isCancelled()) {
      await releaseAudioSession(token).catch(() => {});
      return { ok: false, cancelled: true };
    }
    const activated = await activateAudioSession(token, {
      allowBluetoothRecording: true,
      backgroundRecording: true,
      mixWithOthers: Platform.OS === "ios",
    });
    if (isCancelled()) {
      await releaseAudioSession(token).catch(() => {});
      return { ok: false, cancelled: true };
    }
    if (!activated) {
      await releaseAudioSession(token).catch(() => {});
      return { ok: false, busy: true };
    }
    recorder = new AudioModule.AudioRecorder(FIRE_RECORDING_OPTIONS);
    if (isCancelled()) {
      await stopAndReleaseRecorder(recorder, token, Date.now(), true);
      return { ok: false, cancelled: true };
    }
    await recorder.prepareToRecordAsync();
    if (isCancelled()) {
      await stopAndReleaseRecorder(recorder, token, Date.now(), true);
      return { ok: false, cancelled: true };
    }
    recorder.record();
    return { ok: true, recorder, token };
  } catch (error) {
    if (recorder) {
      try {
        recorder.release();
      } catch {}
    }
    if (token) {
      await releaseAudioSession(token).catch(() => {});
    }
    return isCancelled()
      ? { ok: false, cancelled: true }
      : {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
  }
}

function hasRecordedAudio(uri: string): boolean {
  try {
    const size = new File(uri).size;
    if (typeof size !== "number") return false;
    return size > (uri.toLowerCase().endsWith(".wav") ? 44 : 0);
  } catch {
    return false;
  }
}

async function stopAndReleaseRecorder(
  recorder: InstanceType<typeof AudioModule.AudioRecorder> | null,
  token: ReturnType<typeof acquireAudioSession> | null,
  startedAt: number,
  deleteTempFile: boolean,
  fallbackUri?: string | null,
): Promise<{ readonly uri: string | null; readonly durationMs: number }> {
  let uri: string | null = null;
  let statusUrl: string | null = null;
  let durationMs = startedAt > 0 ? Math.max(0, Date.now() - startedAt) : 0;
  if (recorder) {
    try {
      const status = recorder.getStatus();
      if (status.durationMillis > 0) durationMs = status.durationMillis;
      statusUrl = status.url ?? null;
      await recorder.stop();
      uri = recorder.uri ?? statusUrl ?? fallbackUri ?? null;
    } catch {
      uri = recorder.uri ?? statusUrl ?? fallbackUri ?? null;
    }
    try {
      recorder.release();
    } catch {}
  } else {
    uri = fallbackUri ?? null;
  }
  if (token) {
    await releaseAudioSession(token).catch(() => {});
  }
  if (uri && (deleteTempFile || !hasRecordedAudio(uri))) {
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
  const keyboardVisible = useKeyboardState((keyboard) => keyboard.isVisible);
  const [phase, setPhase] = useState<"starting" | "recording" | "saving" | "typing" | "error">(
    "starting",
  );
  const [elapsedMs, setElapsedMs] = useState(0);
  const [bars, setBars] = useState<ReadonlyArray<number>>(() =>
    Array<number>(METER_SLOTS.length).fill(0.16),
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [typedText, setTypedText] = useState("");
  const m = useMessages();
  const status = useAtomValue(fireTargetsAtom, (targets) => fireTargetStatus(targets));
  const saveLabel =
    status === "ready"
      ? gt({ context: "verb, send a note" })`Fire`
      : status === "offline"
        ? gt`Save offline`
        : gt`Save`;

  const recorderRef = useRef<InstanceType<typeof AudioModule.AudioRecorder> | null>(null);
  const audioTokenRef = useRef<ReturnType<typeof acquireAudioSession> | null>(null);
  const keepAwakeReleaseRef = useRef<(() => void) | null>(null);
  const recordingLiveActivityLeaseRef = useRef<(() => void) | null>(null);
  const startedAtRef = useRef<number>(0);
  const finalizedRef = useRef(false);
  const savingRef = useRef(false);
  const startCancelledRef = useRef(false);
  const discardedRef = useRef(false);
  const mountedRef = useRef(true);
  const interruptingRef = useRef(false);
  const pendingInterruptRef = useRef<Promise<{
    readonly uri: string | null;
    readonly durationMs: number;
  }> | null>(null);
  const unsavedRef = useRef<{
    readonly recordingUri: string;
    readonly durationMs: number;
    readonly interrupted?: boolean;
  } | null>(null);
  const [unsaved, setUnsaved] = useState<{
    readonly recordingUri: string;
    readonly durationMs: number;
    readonly interrupted?: boolean;
  } | null>(null);

  function releaseKeepAwake() {
    const release = keepAwakeReleaseRef.current;
    keepAwakeReleaseRef.current = null;
    release?.();
  }

  function releaseRecordingLiveActivityLease() {
    const release = recordingLiveActivityLeaseRef.current;
    recordingLiveActivityLeaseRef.current = null;
    release?.();
  }

  function dismissRecordingLiveActivity() {
    releaseRecordingLiveActivityLease();
    dismissFireLiveActivity();
  }

  async function releaseResources(deleteTempFile: boolean, fallbackUri?: string | null) {
    releaseKeepAwake();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    const token = audioTokenRef.current;
    audioTokenRef.current = null;
    return stopAndReleaseRecorder(
      recorder,
      token,
      startedAtRef.current,
      deleteTempFile,
      fallbackUri,
    );
  }

  async function preserveInterruptedRecording(input?: {
    readonly message?: string | null;
    readonly fallbackUri?: string | null;
  }) {
    if (finalizedRef.current || interruptingRef.current || !recorderRef.current) return;
    interruptingRef.current = true;
    startCancelledRef.current = true;
    const stopPromise = releaseResources(false, input?.fallbackUri).catch(() => ({
      uri: null as string | null,
      durationMs: 0,
    }));
    pendingInterruptRef.current = stopPromise;
    const { uri, durationMs } = await stopPromise;
    if (pendingInterruptRef.current === stopPromise) {
      pendingInterruptRef.current = null;
    }
    interruptingRef.current = false;
    if (savingRef.current) {
      return;
    }
    if (discardedRef.current || !mountedRef.current) {
      dismissRecordingLiveActivity();
      if (uri) {
        try {
          new File(uri).delete();
        } catch {}
      }
      return;
    }
    if (finalizedRef.current) {
      return;
    }
    dismissRecordingLiveActivity();
    if (uri) {
      const preserved = { recordingUri: uri, durationMs, interrupted: true };
      unsavedRef.current = preserved;
      setElapsedMs(durationMs);
      setUnsaved(preserved);
      setErrorText(input?.message || gt`Voice recording was interrupted.`);
    } else {
      setErrorText(input?.message || gt`This recording couldn’t be read. Try recording again.`);
    }
    setPhase("error");
  }

  async function handleSaveRecording() {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    savingRef.current = true;
    setPhase("saving");
    if (pendingInterruptRef.current) {
      const interrupted = await pendingInterruptRef.current;
      if (interrupted.uri && !unsavedRef.current) {
        unsavedRef.current = {
          recordingUri: interrupted.uri,
          durationMs: interrupted.durationMs,
        };
      }
    }
    const { uri, durationMs } = await releaseResources(false);
    const recording = unsavedRef.current ?? (uri ? { recordingUri: uri, durationMs } : null);
    if (!recording) {
      dismissRecordingLiveActivity();
      savingRef.current = false;
      finalizedRef.current = false;
      if (mountedRef.current) {
        setErrorText(gt`This recording couldn’t be read. Try recording again.`);
        setPhase("error");
      }
      return;
    }
    releaseRecordingLiveActivityLease();
    try {
      await enqueueFireVoiceNote(recording);
      unsavedRef.current = null;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      closeFireVoiceRecorder();
    } catch {
      dismissRecordingLiveActivity();
      savingRef.current = false;
      finalizedRef.current = false;
      if (!mountedRef.current) {
        try {
          new File(recording.recordingUri).delete();
        } catch {}
        return;
      }
      const failedRecording = {
        recordingUri: recording.recordingUri,
        durationMs: recording.durationMs,
      };
      unsavedRef.current = failedRecording;
      setUnsaved(failedRecording);
      setErrorText(gt`Could not save the recording on this device.`);
      setPhase("error");
    }
  }

  function handleCancel() {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    startCancelledRef.current = true;
    discardedRef.current = true;
    dismissRecordingLiveActivity();
    void releaseResources(true);
    const pendingUnsaved = unsavedRef.current;
    unsavedRef.current = null;
    if (pendingUnsaved) {
      try {
        new File(pendingUnsaved.recordingUri).delete();
      } catch {}
    }
    closeFireVoiceRecorder();
  }

  async function handleSendTyped() {
    if (finalizedRef.current) return;
    const trimmed = typedText.trim();
    if (!trimmed) return;
    finalizedRef.current = true;
    startCancelledRef.current = true;
    void releaseResources(true);
    try {
      await enqueueFireTextNote(trimmed);
      closeFireVoiceRecorder();
    } catch {
      finalizedRef.current = false;
      Dialog.alert(gt`Could not save the note on this device.`);
    }
  }

  function switchToTyping() {
    startCancelledRef.current = true;
    discardedRef.current = true;
    dismissRecordingLiveActivity();
    void releaseResources(true);
    const pendingUnsaved = unsavedRef.current;
    unsavedRef.current = null;
    setUnsaved(null);
    if (pendingUnsaved) {
      try {
        new File(pendingUnsaved.recordingUri).delete();
      } catch {}
    }
    setPhase("typing");
  }

  const awaitingRecorder = useEffectEvent(
    () => phase === "starting" && !finalizedRef.current && !startCancelledRef.current,
  );
  const startRecordingLiveActivity = useEffectEvent((startedAtMs: number) => {
    releaseRecordingLiveActivityLease();
    recordingLiveActivityLeaseRef.current = claimFireRecordingLiveActivity();
    startOrUpdateFireLiveActivity({
      phase: "recording",
      title: gt`Recording voice note`,
      subtitle: gt`Tap to return to ${{ appName: "Akiva Bot" }}`,
      startedAtMs,
    });
  });
  const onForegroundReturn = useEffectEvent(() => {
    if (finalizedRef.current || interruptingRef.current) return;
    const current = recorderRef.current;
    if (!current || startedAtRef.current <= 0) return;
    const status = current.getStatus();
    const duration =
      status.durationMillis > 0
        ? status.durationMillis
        : Math.max(0, Date.now() - startedAtRef.current);
    setElapsedMs(duration);
    if (!status.isRecording || status.mediaServicesDidReset) {
      void preserveInterruptedRecording();
    }
  });
  const onRecordingInterrupted = useEffectEvent(
    (input: { readonly message?: string | null; readonly fallbackUri?: string | null }) => {
      void preserveInterruptedRecording(input);
    },
  );
  const onLiveActivityInteraction = useEffectEvent((action: FireLiveActivityAction) => {
    if (finalizedRef.current) return;
    if (action === "send") {
      if (
        phase === "recording" ||
        pendingInterruptRef.current !== null ||
        unsavedRef.current !== null
      ) {
        void handleSaveRecording();
      }
      return;
    }
    if (action === "cancel" && phase !== "typing" && phase !== "saving") {
      handleCancel();
    }
  });

  const showRecorderError = useEffectEvent(
    (failure: Extract<StartedRecorderSession, { ok: false }>) => {
      dismissRecordingLiveActivity();
      setErrorText(
        failure.permissionDenied
          ? gt`Microphone access is off. Allow it in Settings or type a note.`
          : failure.busy
            ? gt`Another recording is already in progress.`
            : (failure.error ?? gt`Could not start recording.`),
      );
      setPhase("error");
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages native AudioRecorder lifecycle while the voice-note modal is mounted
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let statusSub: { remove(): void } | null = null;
    const isCancelled = () => cancelled || startCancelledRef.current || finalizedRef.current;
    const clearKeepAwake = () => {
      const release = keepAwakeReleaseRef.current;
      keepAwakeReleaseRef.current = null;
      release?.();
    };
    keepAwakeReleaseRef.current = keepFireRecorderAwake();
    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        onForegroundReturn();
      }
    });
    const removeLiveActivityListener =
      addFireLiveActivityInteractionListener(onLiveActivityInteraction);

    void startFireRecorderSession({
      isCancelled,
      onToken: (token) => {
        if (isCancelled()) {
          void releaseAudioSession(token).catch(() => {});
          return;
        }
        audioTokenRef.current = token;
      },
    }).then((started) => {
      if (cancelled || !awaitingRecorder()) {
        clearKeepAwake();
        if (started.ok) {
          if (recorderRef.current === started.recorder) recorderRef.current = null;
          if (audioTokenRef.current === started.token) audioTokenRef.current = null;
          void stopAndReleaseRecorder(started.recorder, started.token, 0, true);
        }
        return;
      }
      if (!started.ok) {
        clearKeepAwake();
        recorderRef.current = null;
        audioTokenRef.current = null;
        if (!started.cancelled) showRecorderError(started);
        return;
      }
      recorderRef.current = started.recorder;
      audioTokenRef.current = started.token;
      const startedAt = Date.now();
      startedAtRef.current = startedAt;
      statusSub =
        started.recorder.addListener?.("recordingStatusUpdate", (event) => {
          if (event.hasError || event.mediaServicesDidReset || event.isFinished) {
            onRecordingInterrupted({ message: event.error, fallbackUri: event.url });
          }
        }) ?? null;
      setPhase("recording");
      startRecordingLiveActivity(startedAt);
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
      mountedRef.current = false;
      cancelled = true;
      startCancelledRef.current = true;
      clearKeepAwake();
      appStateSub.remove();
      removeLiveActivityListener();
      statusSub?.remove();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (!finalizedRef.current) {
        const recorder = recorderRef.current;
        recorderRef.current = null;
        const token = audioTokenRef.current;
        audioTokenRef.current = null;
        const releaseLease = recordingLiveActivityLeaseRef.current;
        recordingLiveActivityLeaseRef.current = null;
        releaseLease?.();
        if (recorder || pendingInterruptRef.current !== null) dismissFireLiveActivity();
        void stopAndReleaseRecorder(recorder, token, startedAtRef.current, true);
        const pendingUnsaved = unsavedRef.current;
        unsavedRef.current = null;
        if (pendingUnsaved) {
          try {
            new File(pendingUnsaved.recordingUri).delete();
          } catch {}
        }
      }
    };
  }, []);

  return (
    <Modal
      visible
      transparent
      statusBarTranslucent
      animationType="fade"
      onRequestClose={handleCancel}
    >
      <View className="flex-1 bg-black/55">
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          className="flex-1"
        >
          <View
            className="flex-1 justify-end px-4"
            style={{
              paddingTop: Math.max(insets.top, 12) + 12,
              paddingBottom: keyboardVisible ? 12 : Math.max(insets.bottom, 20) + 12,
            }}
          >
            <Pressable
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no"
              testID="fire-recorder-backdrop"
              onPress={() => Keyboard.dismiss()}
              style={StyleSheet.absoluteFill}
            />
            <View className="max-h-[88%] w-full rounded-3xl border border-border bg-card shadow-xl">
              <ScrollView
                bounces={false}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                className="grow-0 rounded-3xl"
                contentContainerClassName="p-5"
              >
                <View className="flex-row flex-wrap items-center justify-between gap-2">
                  <View className="flex-row items-center gap-2">
                    <View className="size-2.5 rounded-full bg-danger" />
                    <AppText className="font-t3-bold text-base text-foreground">
                      {phase === "typing" ? gt`Fire and forget` : gt`Voice note`}
                    </AppText>
                  </View>
                  <AppText className="font-t3-medium text-xs text-foreground-muted">
                    {status === "ready"
                      ? gt`Online · best model`
                      : status === "offline"
                        ? gt`Offline · saving on device`
                        : gt`Saving on device`}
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
                      className="max-h-40 min-h-[96px] rounded-2xl border border-border bg-screen p-3 text-base text-foreground"
                      textAlignVertical="top"
                    />
                    <View className="flex-row flex-wrap items-center justify-between gap-3">
                      <Button label={gt`Cancel`} tone="secondary" onPress={handleCancel} />
                      <Button
                        label={saveLabel}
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
                        onPress={handleCancel}
                      />
                      <Button
                        label={
                          unsaved ? (unsaved.interrupted ? saveLabel : gt`Retry`) : gt`Type note`
                        }
                        tone="primary"
                        onPress={() => (unsaved ? void handleSaveRecording() : switchToTyping())}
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
                        : status === "ready"
                          ? gt`The best available model transcribes your voice note.`
                          : status === "offline"
                            ? gt`No network needed · stored on device until you reconnect`
                            : fireWaitReason(status, m)}
                    </AppText>
                    <View className="mt-2 w-full flex-row flex-wrap items-center justify-between gap-2">
                      <Button
                        label={gt`Cancel`}
                        size="compact"
                        tone="secondary"
                        disabled={phase === "saving"}
                        onPress={handleCancel}
                      />
                      <Button
                        label={
                          phase === "recording"
                            ? gt`Discard and type`
                            : gt({ context: "verb, switch to typing" })`Type`
                        }
                        size="compact"
                        tone="text"
                        disabled={phase === "saving"}
                        onPress={switchToTyping}
                      />
                      <Button
                        label={saveLabel}
                        icon="arrow.up.circle"
                        tone="primary"
                        loading={phase === "saving"}
                        disabled={phase === "starting"}
                        onPress={() => void handleSaveRecording()}
                      />
                    </View>
                  </View>
                )}
              </ScrollView>
            </View>
          </View>
        </KeyboardAvoidingView>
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
  const targets = useAtomValue(fireTargetsAtom);
  const m = useMessages();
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
              const status = fireTargetStatus(targets, item.target);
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
                      {fireQueueStatusLabel(item, status, machine, m)}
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

                  {canDeleteFireItem(item) ? (
                    <View className="mt-2.5 flex-row items-center justify-end gap-2">
                      {item.status === "failed" || status === "ready" ? (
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
                      <Button
                        label={
                          item.target && item.status === "pending"
                            ? gt`Remove from queue`
                            : gt`Delete`
                        }
                        size="compact"
                        tone="danger"
                        onPress={() =>
                          void deleteFireQueueItem(item.id).catch(() =>
                            Dialog.alert(gt`Could not delete the note.`),
                          )
                        }
                      />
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

export function dismissFireToastIfCurrent(toastId: string): void {
  if (appAtomRegistry.get(fireToastAtom)?.id === toastId) {
    dismissFireToast();
  }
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
          className="absolute inset-x-3 z-50"
          style={{ top: topToastOffset(insets.top) }}
        >
          {toast ? (
            <Toast
              key={toast.id}
              placement="top"
              message={toast.message}
              description={toast.description}
              tone={toast.tone}
              dismissMode="swipe"
              onDismiss={() => dismissFireToastIfCurrent(toast.id)}
              leading={
                <SymbolView name="arrow.up.circle" size={16} tintColorClassName="accent-primary" />
              }
              action={
                toast.deepLink
                  ? {
                      label: gt`Open`,
                      onPress: () => {
                        const target = toast.deepLink!;
                        dismissFireToastIfCurrent(toast.id);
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
