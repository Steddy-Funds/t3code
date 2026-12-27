import {
  postProcessEnvironmentTranscript,
  VoiceInputController,
  VoiceTranscriptionError,
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecordingHandler,
  type VoiceInputFailure,
  type VoiceInputState,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  ClientSettings,
  EnvironmentId,
  EnvironmentSpeechStatus,
  SpeechCustomWords,
  SpeechPostProcessingOptions,
  SpeechStreamText,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentInternalError } from "@t3tools/contracts";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { useEffect, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  bindAudioGrant,
  readCleanupGrant,
  readRawAudioChoice,
  useRawAudioChoice,
} from "./voiceConsent";
import { getMessages, msg, useMessages } from "gt-react";
import { translatableError, translatableMessage } from "@t3tools/client-runtime/errors";

const MAIL_TRANSCRIPTION_TIMEOUT_MS = 120_000;

const DIVERTED_RETRY_FAILURE = translatableMessage(
  msg("Option kept. Retry to get your words, or dismiss to discard."),
);

export type SpokenSubmission = {
  readonly ownerKey: string;
  readonly text: string;
  readonly diverted: boolean;
};

const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

export const IDLE_VOICE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

/** What a recording needs from its editor, read once when it starts. */
export type VoiceRecordingContext = {
  readonly environmentId: EnvironmentId;
  readonly projectName: string | null;
  readonly projectWords: SpeechCustomWords;
  readonly clientSettings: ClientSettings;
  readonly cleanup: boolean;
  readonly cleanupPrepared: PreparedConnection | null;
  /** False when the editor shows no live transcript, so the stream skips partial text. */
  readonly partialText: boolean;
};

export type VoiceInputTarget = {
  readonly onRecording?: (recording: Blob) => Promise<void>;
  readonly attachRecording?: VoiceRecordingHandler | null;
  readonly ownerKey: string;
  /** Names the draft in the indicator shown while its editor is off screen. */
  readonly label: string | null;
  /** A target that can outlive its editor (a thread draft) keeps recording when the owner changes. */
  readonly persistent: boolean;
  readonly endsOnLeave?: boolean;
  readonly group?: string | null;
  readonly open: (() => void) | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  readonly waitForSubmission?: VoiceInputControllerDependencies["waitForDraft"];
  readonly readDraft: () => DraftInput | null;
  readonly readStoredText?: (() => string | null) | undefined;
  readonly commitDraft: (text: string, selection: DraftInput["selection"]) => boolean | void;
  readonly readContext: () => VoiceRecordingContext;
};

export type VoiceInputSessionSnapshot = {
  readonly state: VoiceInputState;
  readonly target: VoiceInputTarget | null;
  /** Wall-clock start of the current recording, so every view shows the same elapsed time. */
  readonly recordingStartedAt: number | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly sendPending: boolean;
  readonly nextOwnerKey: string | null;
  readonly hasRecordingToRetry: boolean;
  readonly wordsSetAside: boolean;
  readonly waitingRecordingPromptCount: number;
};

export type VoiceInputSessionActivity = {
  readonly level: number;
  /** Counts levels received, so a meter redraws its scrolling history even when the level repeats. */
  readonly levels: number;
  readonly preview: SpeechStreamText | null;
};

type SessionKey = {
  /** Apple Speech and attachment-only sessions don't need an environment. */
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly cloudProvider: CloudSpeechProvider | undefined;
  readonly cloudModel: CloudSpeechModelId | undefined;
};

const IDLE_SNAPSHOT: VoiceInputSessionSnapshot = {
  state: IDLE_VOICE_STATE,
  target: null,
  recordingStartedAt: null,
  draftHadText: false,
  sendPending: false,
  nextOwnerKey: null,
  hasRecordingToRetry: false,
  wordsSetAside: false,
  waitingRecordingPromptCount: 0,
};
const SILENT_ACTIVITY: VoiceInputSessionActivity = { level: 0, levels: 0, preview: null };
/** More levels than any meter draws at once, newest last. */
const VOICE_LEVEL_HISTORY = 512;
export const SILENT_LEVEL_HISTORY: Float32Array = new Float32Array(VOICE_LEVEL_HISTORY);

function cleanupContext({ text, selection }: DraftInput): DraftInput {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

/**
 * The browser has one microphone, so every editor shares one dictation per destination. The
 * recording belongs to the target that started it, not to whichever editor is mounted now.
 */
export class VoiceInputSession {
  readonly key: SessionKey;
  private currentPrepared: PreparedConnection | null;
  private readonly controller: VoiceInputController;
  private target: VoiceInputTarget | null = null;
  private pendingSubmission: {
    readonly ownerKey: string;
    readonly submit: (text: string, spoken?: SpokenSubmission) => void;
    readonly shouldWithdraw?: (() => boolean) | undefined;
    text?: string;
  } | null = null;
  private postProcessingTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTranscriptionFail: ((error: VoiceTranscriptionError) => void) | null = null;
  private next: {
    readonly ownerKey: string;
    readonly settle: (starts: boolean) => void;
  } | null = null;
  private snapshot = IDLE_SNAPSHOT;
  private endedOnLeave = false;
  private areWordsSetAside = false;
  private activity = SILENT_ACTIVITY;
  // Kept here, not in a meter, so a meter that remounts (a thread switch) draws the same recording.
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly listeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private disposed = false;
  private onSpeechStatus: ((status: EnvironmentSpeechStatus) => void) | undefined;

  constructor(key: SessionKey) {
    this.key = key;
    this.currentPrepared = key.prepared;
    const hasAudioConsent = key.grantId ? bindAudioGrant(key.grantId) : () => false;
    let recordingPreferences:
      | {
          readonly cleanup: SpeechPostProcessingOptions | null;
          readonly cleanupGrant: string | null;
          readonly cleanupPrepared: PreparedConnection | null;
        }
      | undefined;
    const platformInput = {
      hasAudioConsent,
      getStatusListener: () => this.onSpeechStatus,
      getStreamingEnabled: () =>
        this.target?.readContext().clientSettings.speechStreaming ??
        DEFAULT_CLIENT_SETTINGS.speechStreaming,
      getPartialText: () => this.target?.readContext().partialText ?? true,
      getTranscriptionOptions: (): SpeechTranscriptionOptions => {
        const context = this.target?.readContext();
        if (!context) throw translatableError(msg("Voice input has no draft to record into."));
        const settings = context.clientSettings;
        const cleanupGrant = context.cleanup ? readCleanupGrant() : null;
        const cleanupEnabled = cleanupGrant !== null;
        const cue = cleanupEnabled && context.cleanupPrepared ? settings.speechCorrectionWord : "";
        const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: context.projectWords,
          hints: [cue, context.projectName ?? ""],
        });
        recordingPreferences = {
          cleanupGrant,
          cleanupPrepared: context.cleanupPrepared,
          cleanup: cleanupEnabled
            ? {
                speechCustomWords,
                speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
                ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
              }
            : null,
        };
        return {
          speechLanguage: settings.speechLanguage,
          speechTranslateToEnglish: settings.speechTranslateToEnglish,
          speechCustomWords,
          ...(speechHints.length > 0 ? { speechHints } : {}),
          speechRemoveFillerWords: settings.speechRemoveFillerWords,
          ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
          speechSilenceFiltering: settings.speechSilenceFiltering,
        };
      },
      getMicrophoneId: chooseRecordingMicrophone,
      onLevel: (level: number) => {
        this.levelHistory.copyWithin(0, 1);
        this.levelHistory[VOICE_LEVEL_HISTORY - 1] = level;
        for (const listener of this.levelListeners) listener();
        this.publishActivity({ ...this.activity, level, levels: this.activity.levels + 1 });
      },
      onError: (failure: VoiceInputFailure) => {
        if (!this.disposed) void this.controller.interruptRecording(failure);
      },
    };
    const platform = key.prepared
      ? createBrowserVoiceInputPlatform({
          ...platformInput,
          prepared: key.prepared,
          getPrepared: () => this.currentPrepared,
          keepAudioForRetry: () => this.target?.group != null,
          cloudProvider: key.cloudProvider,
          cloudModel: key.cloudModel,
          onText: (preview) => {
            if (!this.disposed) this.publishActivity({ ...this.activity, preview });
          },
        })
      : createAppleSpeechVoiceInputPlatform(platformInput);
    const postProcess: NonNullable<VoiceInputControllerDependencies["postProcess"]> = (
      transcript,
      options,
    ) => {
      const preferences = recordingPreferences;
      if (
        !preferences?.cleanup ||
        !hasAudioConsent() ||
        preferences.cleanupGrant !== readCleanupGrant() ||
        this.target?.ownerKey !== options.draft.ownerKey
      )
        return null;
      if (!preferences.cleanupPrepared)
        return Promise.reject(
          translatableError(msg("The draft's environment is unavailable for transcript cleanup.")),
        );
      return runEnvironmentSpeech(
        postProcessEnvironmentTranscript(
          preferences.cleanupPrepared,
          transcript,
          cleanupContext(options.draft),
          preferences.cleanup,
          () => hasAudioConsent() && preferences.cleanupGrant === readCleanupGrant(),
        ),
        options,
      ).then((result) => result.text);
    };
    this.controller = new VoiceInputController({
      retryFailedRecording: true,
      recorder: platform.recorder,
      canStart: () => !this.target?.attachRecording || readRawAudioChoice() === true,
      getRecordingHandler: () => {
        const target = this.target;
        const persist = target?.onRecording;
        if (persist) {
          return async (uri, { signal }) => {
            const recording = await (await fetch(uri, { signal })).blob();
            signal.throwIfAborted();
            await persist(recording);
          };
        }
        const attach = target?.attachRecording;
        if (!target || !attach) return null;
        return async (uri, options) => {
          await attach(uri, options);
          const waiting = this.pendingSubmission && target.waitForSubmission?.(options.signal);
          if (waiting) await waiting;
          if (!options.signal.aborted && this.pendingSubmission?.ownerKey === target.ownerKey) {
            const draft = target.readDraft();
            if (draft) this.pendingSubmission.text = draft.text;
          }
        };
      },
      getTranscriber: () => (key.grantId ? this.wrapTranscriber(platform.transcriber) : null),
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => undefined,
      releaseRecording: async () => platform.cancelRecording(),
      deleteRecording: platform.deleteRecording,
      postProcess,
      onPostProcessingError: async (error) => {
        const m = await getMessages();
        const added = m(msg("The original transcript was added."));
        const detail = isEnvironmentInternalError(error) ? error.detail : undefined;
        toastManager.add({
          type: "warning",
          title: m(msg("Transcript cleanup failed")),
          description: detail ? `${detail} ${added}` : added,
        });
      },
      waitForDraft: (signal) => {
        const target = this.target;
        const waiting = this.pendingSubmission && target?.waitForSubmission?.(signal);
        if (!waiting) return target?.waitForDraft?.(signal);
        return waiting.then(() =>
          signal.aborted ? undefined : this.target?.waitForDraft?.(signal),
        );
      },
      readDraft: (): VoiceDraftSnapshot | null => {
        const target = this.target;
        const draft = target?.readDraft();
        return target && draft ? { ownerKey: target.ownerKey, ...draft } : null;
      },
      commitDraft: (text, selection, applyToDraft) => {
        const ownerKey = this.target?.ownerKey ?? null;
        let pending =
          ownerKey !== null && this.pendingSubmission?.ownerKey === ownerKey
            ? this.pendingSubmission
            : null;
        if (pending?.shouldWithdraw?.() === true) {
          this.clearPostProcessingTimer();
          this.pendingSubmission = null;
          pending = null;
          this.publish({ ...this.snapshot, sendPending: false });
          if (this.areWordsSetAside) {
            const rebased = applyToDraft?.({
              ownerKey: ownerKey!,
              text: "",
              selection: { start: 0, end: 0 },
            });
            if (rebased?.kind === "commit") {
              this.target?.commitDraft(rebased.text, rebased.selection);
              return;
            }
          } else {
            const stored = this.target?.readStoredText?.();
            if (stored != null) {
              const rebased = applyToDraft?.({
                ownerKey: ownerKey!,
                text: stored,
                selection: { start: stored.length, end: stored.length },
              });
              if (rebased?.kind === "commit") {
                this.target?.commitDraft(rebased.text, rebased.selection);
                return;
              }
            }
          }
        }
        const kept = this.target?.commitDraft(text, selection) !== false;
        if (kept && pending !== null) {
          pending.text = text;
        }
      },
      onStateChange: (state) => {
        if (this.disposed) return;
        this.clearPostProcessingTimer();
        if (state.phase === "error" && this.areWordsSetAside) {
          const pending = this.pendingSubmission;
          this.pendingSubmission = null;
          if (!this.controller.hasRecordingToRetry) {
            this.areWordsSetAside = false;
            this.controller.cancel();
            if (pending !== null) {
              if (this.target?.group != null) {
                pending.submit(pending.text ?? "", {
                  ownerKey: pending.ownerKey,
                  text: pending.text ?? "",
                  diverted: true,
                });
              } else {
                pending.submit(pending.text ?? "");
              }
            }
            return;
          }
          const divertedState: VoiceInputState = {
            ...state,
            error: DIVERTED_RETRY_FAILURE.message,
            i18nMessage: DIVERTED_RETRY_FAILURE.i18nMessage,
            errorAction: "retry",
            errorCode: "transcription-failed",
          };
          this.publish({
            ...this.snapshot,
            state: divertedState,
            recordingStartedAt: null,
            sendPending: false,
            hasRecordingToRetry: true,
            wordsSetAside: true,
            waitingRecordingPromptCount: this.snapshot.waitingRecordingPromptCount,
          });
          this.publishActivity(SILENT_ACTIVITY);
          this.settleNext(false);
          if (pending !== null) {
            if (this.target?.group != null) {
              pending.submit(pending.text ?? "", {
                ownerKey: pending.ownerKey,
                text: pending.text ?? "",
                diverted: true,
              });
            } else {
              pending.submit(pending.text ?? "");
            }
          }
          return;
        }
        if (state.phase === "idle" && this.pendingSubmission === null) {
          this.areWordsSetAside = false;
        }
        const recordingStartedAt =
          state.phase !== "recording" ? null : (this.snapshot.recordingStartedAt ?? Date.now());
        this.publish({
          ...this.snapshot,
          state,
          recordingStartedAt,
          sendPending: voiceInputBlocksSubmission(state) && this.pendingSubmission !== null,
          hasRecordingToRetry: this.controller.hasRecordingToRetry,
          wordsSetAside: this.areWordsSetAside,
          waitingRecordingPromptCount:
            state.phase === "error" && this.controller.hasRecordingToRetry
              ? this.snapshot.waitingRecordingPromptCount
              : 0,
        });
        if (
          state.phase === "post-processing" &&
          this.target?.group != null &&
          this.pendingSubmission !== null
        ) {
          this.armPostProcessingTimeout();
        }
        if (this.target?.attachRecording) {
          for (const listener of registryListeners) listener();
        }
        if (state.phase !== "recording" && state.phase !== "transcribing")
          this.publishActivity(SILENT_ACTIVITY);
        const startsNext =
          this.pendingSubmission === null &&
          (state.phase === "idle" || state.errorCode === "no-speech");
        const holdsUpOthers =
          this.pendingSubmission !== null || (this.next !== null && !startsNext);
        if (!voiceInputBlocksSubmission(state)) this.settleNext(startsNext);
        if (state.phase === "error") {
          this.pendingSubmission = null;
          if (holdsUpOthers) this.revealField();
          return;
        }
        if (state.phase === "idle" && this.pendingSubmission !== null) {
          const pending = this.pendingSubmission;
          const diverted = this.areWordsSetAside;
          this.pendingSubmission = null;
          this.areWordsSetAside = false;
          if (pending.text !== undefined) {
            if (this.target?.group != null) {
              pending.submit(pending.text, {
                ownerKey: pending.ownerKey,
                text: pending.text,
                diverted,
              });
            } else {
              pending.submit(pending.text);
            }
          }
        }
      },
    });
  }

  get state(): VoiceInputState {
    return this.controller.currentState;
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSessionSnapshot => this.snapshot;

  readonly subscribeActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  /** Notifies as each level joins the history, so a meter can draw it without a React render. */
  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getActivity = (): VoiceInputSessionActivity => this.activity;

  /** The recording's levels so far, mutated in place as each one arrives. */
  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  /** Starts recording into `target`, or does nothing while another draft holds the microphone. */
  start(
    target: VoiceInputTarget,
    onSpeechStatus?: (status: EnvironmentSpeechStatus) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const busyElsewhere =
      voiceInputBlocksSubmission(this.controller.currentState) &&
      this.target?.ownerKey !== target.ownerKey;
    if (busyElsewhere) {
      return target.group != null &&
        target.group === this.target?.group &&
        this.pendingSubmission === null
        ? this.startAfterCurrent(target, onSpeechStatus)
        : Promise.resolve();
    }
    if (
      this.areWordsSetAside &&
      this.target?.ownerKey === target.ownerKey &&
      this.controller.hasRecordingToRetry &&
      this.controller.currentState.phase === "error"
    ) {
      this.settleNext(false);
      this.pendingSubmission = null;
      this.onSpeechStatus = onSpeechStatus;
      this.publish({ ...this.snapshot, waitingRecordingPromptCount: 0 });
      return this.controller.start();
    }
    if (
      this.target?.ownerKey !== target.ownerKey &&
      this.target?.group != null &&
      this.controller.hasRecordingToRetry
    ) {
      if (!this.revealField()) {
        this.publish({
          ...this.snapshot,
          waitingRecordingPromptCount: this.snapshot.waitingRecordingPromptCount + 1,
        });
      }
      return Promise.resolve();
    }
    this.settleNext(false);
    this.pendingSubmission = null;
    this.endedOnLeave = false;
    this.areWordsSetAside = false;
    this.target = target;
    this.onSpeechStatus = onSpeechStatus;
    this.levelHistory.fill(0);
    for (const listener of this.levelListeners) listener();
    this.publishActivity(SILENT_ACTIVITY);
    const draftHadText = (target.readDraft()?.text.trim().length ?? 0) > 0;
    this.publish({ ...this.snapshot, target, draftHadText, waitingRecordingPromptCount: 0 });
    return this.controller.start();
  }

  private async startAfterCurrent(
    target: VoiceInputTarget,
    onSpeechStatus?: (status: EnvironmentSpeechStatus) => void,
  ): Promise<void> {
    this.settleNext(false);
    const starts = await new Promise<boolean>((settle) => {
      this.next = { ownerKey: target.ownerKey, settle };
      this.publish({ ...this.snapshot, nextOwnerKey: target.ownerKey });
      const { phase } = this.controller.currentState;
      if (phase === "recording") void this.controller.stop();
      if (phase === "preparing") this.controller.cancel();
    });
    if (starts) await this.start(target, onSpeechStatus);
  }

  private settleNext(starts: boolean): void {
    const next = this.next;
    if (next === null) return;
    this.next = null;
    if (!this.disposed) this.publish({ ...this.snapshot, nextOwnerKey: null });
    next.settle(starts);
  }

  private revealField(): boolean {
    const reveal = this.target === null ? undefined : fieldRevealers.get(this.target.ownerKey);
    reveal?.();
    return reveal !== undefined;
  }

  revealRecordingToRetry(group: string | null | undefined): boolean {
    return (
      group != null &&
      this.target?.group === group &&
      this.controller.hasRecordingToRetry &&
      this.revealField()
    );
  }

  cancelNext(ownerKey: string): void {
    if (this.next?.ownerKey === ownerKey) this.settleNext(false);
  }

  /** A newly mounted editor for the recording's draft replaces the target that started it. */
  adopt(target: VoiceInputTarget): void {
    if (this.disposed || this.endedOnLeave || this.target?.ownerKey !== target.ownerKey) return;
    this.target = target;
    this.publish({ ...this.snapshot, target });
  }

  hasPendingSubmission(group?: string | null, ownerKey?: string | null): boolean {
    if (
      this.pendingSubmission === null ||
      !voiceInputBlocksSubmission(this.controller.currentState)
    ) {
      return false;
    }
    return (
      (ownerKey != null && this.pendingSubmission.ownerKey === ownerKey) ||
      (group != null && this.target?.group === group)
    );
  }

  queueSubmission(
    ownerKey: string,
    submit: (text: string, spoken?: SpokenSubmission) => void,
    options?: { readonly shouldWithdraw?: (() => boolean) | undefined },
  ): boolean {
    if (
      this.disposed ||
      this.target?.ownerKey !== ownerKey ||
      !voiceInputBlocksSubmission(this.controller.currentState)
    ) {
      return false;
    }
    if (this.pendingSubmission !== null && this.target.group != null) {
      return false;
    }
    this.settleNext(false);
    this.pendingSubmission = {
      ownerKey,
      submit,
      shouldWithdraw: options?.shouldWithdraw,
    };
    this.publish({ ...this.snapshot, sendPending: true });
    if (this.controller.currentState.phase === "recording") {
      void this.controller.stop();
    } else if (
      this.controller.currentState.phase === "post-processing" &&
      this.target?.group != null
    ) {
      this.armPostProcessingTimeout();
    }
    return true;
  }

  stop(): Promise<void> {
    return this.controller.stop();
  }

  cancel(): void {
    this.clearPostProcessingTimer();
    this.settleNext(false);
    this.pendingSubmission = null;
    this.areWordsSetAside = false;
    this.controller.cancel();
  }

  withdrawSubmission(group: string): void {
    if (this.pendingSubmission === null || this.target?.group !== group) return;
    this.clearPostProcessingTimer();
    this.pendingSubmission = null;
    this.publish({ ...this.snapshot, sendPending: false });
  }

  setConnection(prepared: PreparedConnection | null): void {
    if (this.disposed || this.key.prepared === null) return;
    this.currentPrepared = prepared;
    if (
      prepared === null &&
      this.target?.group != null &&
      this.controller.currentState.phase === "transcribing" &&
      this.activeTranscriptionFail !== null
    ) {
      this.activeTranscriptionFail(
        new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(msg("Lost the connection")),
        }),
      );
    }
  }

  divertWords(ownerKey: string, keepWords: (words: string) => void): void {
    this.cancelNext(ownerKey);
    const { phase } = this.controller.currentState;
    if (this.target?.ownerKey !== ownerKey || phase === "idle") return;
    if (phase === "preparing" || (phase === "error" && !this.controller.hasRecordingToRetry)) {
      return this.cancel();
    }
    this.endedOnLeave = true;
    this.areWordsSetAside = true;
    this.target = {
      ...this.target,
      readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
      readStoredText: undefined,
      commitDraft: keepWords,
    };
    if (phase === "error") {
      this.publish({
        ...this.snapshot,
        target: this.target,
        state: {
          ...this.snapshot.state,
          error: DIVERTED_RETRY_FAILURE.message,
          i18nMessage: DIVERTED_RETRY_FAILURE.i18nMessage,
          errorAction: "retry",
          errorCode: "transcription-failed",
        },
        hasRecordingToRetry: true,
        wordsSetAside: true,
      });
      return;
    }
    this.publish({ ...this.snapshot, target: this.target, wordsSetAside: true });
    if (phase === "recording") void this.controller.stop();
  }

  skipPostProcessing(): void {
    this.controller.skipPostProcessing();
  }

  /** The editor for `ownerKey` now shows another draft; only a persistent target whose stored draft still exists keeps going. */
  ownerChanged(ownerKey: string, ends = this.target?.endsOnLeave === true): void {
    this.cancelNext(ownerKey);
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.target.persistent && this.target.readDraft() !== null) {
      if (!ends) return;
      this.endedOnLeave = true;
      const { phase } = this.controller.currentState;
      if (phase === "recording") void this.controller.stop();
      if (phase !== "preparing") return;
    }
    this.pendingSubmission = null;
    this.controller.ownerChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.clearPostProcessingTimer();
    this.settleNext(false);
    this.pendingSubmission = null;
    this.controller.dispose();
    this.listeners.clear();
    this.activityListeners.clear();
    notifyVoiceActivity();
  }

  private clearPostProcessingTimer(): void {
    if (this.postProcessingTimer !== null) {
      clearTimeout(this.postProcessingTimer);
      this.postProcessingTimer = null;
    }
  }

  private armPostProcessingTimeout(): void {
    this.clearPostProcessingTimer();
    this.postProcessingTimer = setTimeout(() => {
      this.postProcessingTimer = null;
      if (this.disposed) return;
      const group = this.target?.group;
      if (group != null) this.withdrawSubmission(group);
      this.controller.skipPostProcessing();
    }, MAIL_TRANSCRIPTION_TIMEOUT_MS);
  }

  private wrapTranscriber(transcriber: VoiceTranscriber): VoiceTranscriber {
    const runTimed = (signal: AbortSignal, run: (signal: AbortSignal) => Promise<string>) =>
      this.runTimedTranscription(signal, run);
    return {
      prepare: async (options) => {
        const prepared = await transcriber.prepare(options);
        return {
          get locale() {
            return prepared.locale;
          },
          get streaming() {
            const stream = prepared.streaming;
            if (!stream) return undefined;
            return {
              finish: (finishOptions: { readonly signal: AbortSignal }) =>
                runTimed(finishOptions.signal, (signal) => stream.finish({ signal })),
            };
          },
          ...(prepared.start
            ? {
                start: (uri, startOptions) => prepared.start!(uri, startOptions),
              }
            : {}),
          transcribe: (uri, transcribeOptions) =>
            runTimed(transcribeOptions.signal, (signal) => prepared.transcribe(uri, { signal })),
        };
      },
    };
  }

  private runTimedTranscription(
    outerSignal: AbortSignal,
    run: (signal: AbortSignal) => Promise<string>,
  ): Promise<string> {
    if (this.target?.group == null) return run(outerSignal);
    const attempt = new AbortController();
    const forwardAbort = () => attempt.abort(outerSignal.reason);
    outerSignal.addEventListener("abort", forwardAbort, { once: true });
    if (outerSignal.aborted) forwardAbort();
    let failed: VoiceTranscriptionError | null = null;
    let rejectAttempt!: (error: VoiceTranscriptionError) => void;
    const failurePromise = new Promise<never>((_, reject) => {
      rejectAttempt = reject;
    });
    const failAttempt = (error: VoiceTranscriptionError) => {
      if (failed !== null) return;
      failed = error;
      attempt.abort(error);
      rejectAttempt(error);
    };
    this.activeTranscriptionFail = failAttempt;
    const timer = setTimeout(() => {
      failAttempt(
        new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(msg("Voice transcription timed out. Try again.")),
        }),
      );
    }, MAIL_TRANSCRIPTION_TIMEOUT_MS);
    const work = run(attempt.signal).catch((error) => {
      throw failed ?? error;
    });
    void work.catch(() => undefined);
    return Promise.race([work, failurePromise]).finally(() => {
      clearTimeout(timer);
      if (this.activeTranscriptionFail === failAttempt) this.activeTranscriptionFail = null;
      outerSignal.removeEventListener("abort", forwardAbort);
    });
  }

  private publish(snapshot: VoiceInputSessionSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
    notifyVoiceActivity();
  }

  private publishActivity(activity: VoiceInputSessionActivity): void {
    if (
      activity.level === this.activity.level &&
      activity.levels === this.activity.levels &&
      activity.preview === this.activity.preview
    )
      return;
    this.activity = activity;
    for (const listener of this.activityListeners) listener();
  }
}

const fieldRevealers = new Map<string, () => void>();

export function registerFieldRevealer(ownerKey: string, reveal: () => void): () => void {
  fieldRevealers.set(ownerKey, reveal);
  return () => {
    if (fieldRevealers.get(ownerKey) === reveal) fieldRevealers.delete(ownerKey);
  };
}

const sessions = new Map<VoiceInputSession, number>();
const registryListeners = new Set<() => void>();
const voiceActivityListeners = new Set<() => void>();

function notifyVoiceActivity(): void {
  for (const listener of voiceActivityListeners) listener();
}

function subscribeVoiceActivity(listener: () => void): () => void {
  voiceActivityListeners.add(listener);
  return () => voiceActivityListeners.delete(listener);
}

export function hasActiveVoiceInput(ownerKey: string): boolean {
  for (const session of sessions.keys()) {
    if (session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.state)) return true;
  }
  return false;
}

export function divertVoiceInput(ownerKey: string, keepWords: (words: string) => void): void {
  for (const session of sessions.keys()) session.divertWords(ownerKey, keepWords);
}

export function withdrawVoiceSubmissions(groups: ReadonlySet<string>): void {
  for (const session of sessions.keys()) {
    const group = session.getSnapshot().target?.group;
    if (group != null && groups.has(group)) session.withdrawSubmission(group);
  }
}

export function activeVoiceOwnerInGroup(group: string): string | null {
  for (const session of sessions.keys()) {
    const { target, state } = session.getSnapshot();
    if (target?.group === group && voiceInputBlocksSubmission(state)) return target.ownerKey;
  }
  return null;
}

export function useHasActiveVoiceInput(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribeVoiceActivity,
    () => ownerKey !== null && hasActiveVoiceInput(ownerKey),
  );
}

export function hasActiveVoiceInputMatching(predicate: (ownerKey: string) => boolean): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      voiceInputBlocksSubmission(session.state) &&
      predicate(session.ownerKey)
    ) {
      return true;
    }
  }
  return false;
}

export function isVoiceSendPending(group: string | null | undefined): boolean {
  if (group == null) return false;
  for (const session of sessions.keys()) {
    const { target, sendPending } = session.getSnapshot();
    if (target?.group === group && sendPending) return true;
  }
  return false;
}

export function useIsVoiceSendPending(group: string | null | undefined): boolean {
  return useSyncExternalStore(subscribeVoiceActivity, () => isVoiceSendPending(group));
}

export function useVoiceInputBusyOutside(group: string): boolean {
  return useSyncExternalStore(subscribeVoiceActivity, () => {
    for (const session of sessions.keys()) {
      const { target, sendPending } = session.getSnapshot();
      if ((target?.group !== group || sendPending) && voiceInputBlocksSubmission(session.state))
        return true;
    }
    return false;
  });
}

const STARTING_VOICE_STATE: VoiceInputState = {
  phase: "preparing",
  error: null,
  errorAction: null,
};

export function voiceStateOf(
  snapshot: VoiceInputSessionSnapshot,
  ownerKey: string,
): VoiceInputState {
  if (snapshot.nextOwnerKey === ownerKey) return STARTING_VOICE_STATE;
  return snapshot.target?.ownerKey === ownerKey ? snapshot.state : IDLE_VOICE_STATE;
}

function snapshotOfOwner(ownerKey: string): VoiceInputSessionSnapshot {
  for (const session of sessions.keys()) {
    const snapshot = session.getSnapshot();
    if (voiceStateOf(snapshot, ownerKey).phase !== "idle") return snapshot;
  }
  return IDLE_SNAPSHOT;
}

export function useVoiceOwner(ownerKey: string) {
  const m = useMessages();
  const snapshot = useSyncExternalStore(subscribeVoiceActivity, () => snapshotOfOwner(ownerKey));
  const owns = snapshot.target?.ownerKey === ownerKey;
  return {
    ownerKey,
    state: resolveVoiceInputState(voiceStateOf(snapshot, ownerKey), m),
    draftHadText: snapshot.draftHadText,
    hasRecordingToRetry: owns && snapshot.hasRecordingToRetry,
    wordsSetAside: owns && snapshot.wordsSetAside,
  };
}

export function whenVoiceOwnerIdle(ownerKey: string, release: () => void): void {
  const isDone = () => snapshotOfOwner(ownerKey) === IDLE_SNAPSHOT;
  if (isDone()) return release();
  const unsubscribe = subscribeVoiceActivity(() => {
    if (!isDone()) return;
    unsubscribe();
    release();
  });
}

function sameKey(session: VoiceInputSession, key: SessionKey): boolean {
  return (
    session.key.prepared === key.prepared &&
    session.key.grantId === key.grantId &&
    session.key.cloudProvider === key.cloudProvider &&
    session.key.cloudModel === key.cloudModel
  );
}

function findSession(key: SessionKey): VoiceInputSession | null {
  for (const session of sessions.keys()) if (sameKey(session, key)) return session;
  return null;
}

/** Every holder of a destination shares one session; the last release disposes it. */
function retainVoiceInputSession(key: SessionKey): () => void {
  const session = findSession(key) ?? new VoiceInputSession(key);
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  for (const listener of registryListeners) listener();
  notifyVoiceActivity();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (sessions.get(session) ?? 1) - 1;
    if (count > 0) {
      sessions.set(session, count);
      return;
    }
    sessions.delete(session);
    session.dispose();
    for (const listener of registryListeners) listener();
    notifyVoiceActivity();
  };
}

function retainExistingSession(session: VoiceInputSession): () => void {
  if (!sessions.has(session)) return () => {};
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (sessions.get(session) ?? 1) - 1;
    if (count > 0) {
      sessions.set(session, count);
      return;
    }
    sessions.delete(session);
    session.dispose();
    for (const listener of registryListeners) listener();
    notifyVoiceActivity();
  };
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

// A raw recording and its error belong to the draft until it finishes or is dismissed.
function activeRecording() {
  for (const session of sessions.keys()) {
    if (session.getSnapshot().target?.attachRecording && session.state.phase !== "idle")
      return session;
  }
  return null;
}

function retainedMailSession(grantId: string | null) {
  if (grantId === null) return null;
  for (const session of sessions.keys()) {
    const { target, state, hasRecordingToRetry } = session.getSnapshot();
    if (
      target?.group != null &&
      session.key.grantId === grantId &&
      (voiceInputBlocksSubmission(state) || (state.phase === "error" && hasRecordingToRetry))
    ) {
      return session;
    }
  }
  return null;
}

export function useRetainedVoiceInputSession(input: {
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly onDevice?: boolean | undefined;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
  readonly disconnected?: boolean | undefined;
}) {
  const [rawAudio] = useRawAudioChoice();
  const recording = useSyncExternalStore(subscribeRegistry, activeRecording);
  const protectedMail = useSyncExternalStore(subscribeVoiceActivity, () =>
    retainedMailSession(input.grantId),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain raw capture independently of changes to the transcription destination
  useEffect(() => (recording ? retainVoiceInputSession(recording.key) : undefined), [recording]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain active or retryable mail recordings across machine disconnects while consent holds
  useEffect(
    () => (protectedMail ? retainExistingSession(protectedMail) : undefined),
    [protectedMail],
  );
  const { cloudProvider, cloudModel } = input;
  const prepared = input.onDevice ? null : input.prepared;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- route mail transcription retries over the latest environment connection
  useEffect(() => {
    protectedMail?.setConnection(input.disconnected ? null : prepared);
  }, [protectedMail, prepared, input.disconnected]);
  const grantId = input.onDevice || prepared ? input.grantId : null;
  const ready = grantId !== null || rawAudio === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains the shared recording session for this destination while mounted
  useEffect(() => {
    if (!ready || typeof navigator === "undefined") return;
    return retainVoiceInputSession({ prepared, grantId, cloudProvider, cloudModel });
  }, [ready, prepared, grantId, cloudProvider, cloudModel]);
  const destinationSession = useSyncExternalStore(subscribeRegistry, () =>
    ready ? findSession({ prepared, grantId, cloudProvider, cloudModel }) : null,
  );
  return { session: recording ?? protectedMail ?? destinationSession, destinationSession };
}

const noSubscription = () => () => {};

export function useVoiceInputSessionSnapshot(
  session: VoiceInputSession | null,
): VoiceInputSessionSnapshot {
  const m = useMessages();
  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session ? session.getSnapshot : () => IDLE_SNAPSHOT,
  );
  const state = resolveVoiceInputState(snapshot.state, m);
  return state === snapshot.state ? snapshot : { ...snapshot, state };
}

export function useVoiceInputSessionActivity<T>(
  session: VoiceInputSession | null,
  ownerKey: string | null,
  select: (activity: VoiceInputSessionActivity) => T,
): T {
  // Activity changes many times a second, so only the owning editor reads it, and only the part
  // it shows: a reader of the live text does not re-render for each level.
  const owns = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session !== null && ownerKey !== null && session.ownerKey === ownerKey,
  );
  return useSyncExternalStore(owns && session ? session.subscribeActivity : noSubscription, () =>
    select(owns && session ? session.getActivity() : SILENT_ACTIVITY),
  );
}

// Editors register the owner they show, so the indicator appears only while its draft is off screen.
const presentedOwners = new Map<string, number>();
const presentationListeners = new Set<() => void>();

export function presentVoiceOwner(ownerKey: string): () => void {
  presentedOwners.set(ownerKey, (presentedOwners.get(ownerKey) ?? 0) + 1);
  for (const listener of presentationListeners) listener();
  return () => {
    const count = (presentedOwners.get(ownerKey) ?? 1) - 1;
    if (count > 0) presentedOwners.set(ownerKey, count);
    else presentedOwners.delete(ownerKey);
    for (const listener of presentationListeners) listener();
  };
}

function subscribePresentation(listener: () => void): () => void {
  presentationListeners.add(listener);
  return () => presentationListeners.delete(listener);
}

export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribePresentation,
    () => ownerKey !== null && presentedOwners.has(ownerKey),
  );
}

export function backgroundVoiceInput() {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      !presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    )
      return session;
  }
  return null;
}

export function hasPresentedActiveVoiceInput(): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    ) {
      return true;
    }
  }
  return false;
}
