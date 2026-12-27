import { translatableMessage } from "@t3tools/client-runtime/errors";
import {
  VoiceInputController,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecordingHandler,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react-native";

import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { resolvePendingDictationSend } from "./voiceInputPresentation";

const VOICE_METERING_INTERVAL_MS = 80;
const NO_SPEECH_NOTE_MS = 2_500;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const STARTING_STATE: VoiceInputState = { phase: "preparing", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);
const DIVERTED_RETRY_FAILURE = translatableMessage(
  msg("Option kept. Retry to get your words, or dismiss to discard."),
);

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly group?: string | null;
  readonly endsOnLeave?: boolean;
  readonly label?: string;
  /** Brings the draft being dictated into back on screen. */
  readonly open?: () => void;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  /** Editable drafts can change text during dictation, but a reset still invalidates the recording. */
  readonly readResetGeneration?: (() => number) | undefined;
  readonly commitDraft: (
    text: string,
    selection: VoiceDraftSnapshot["selection"],
    rebase?: Parameters<VoiceInputControllerDependencies["commitDraft"]>[2],
  ) => boolean | void;
  readonly recordingHandler?: VoiceRecordingHandler | null;
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly group: string | null;
  readonly nextOwnerKey: string | null;
  readonly hasRecordingToRetry: boolean;
  readonly waitingRecordingPromptCount: number;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
  /** The owner waiting for a transcript or recording before sending. */
  readonly pendingSendOwnerKey: string | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly rawAudio: boolean;
};

export function voiceStateForOwner(
  snapshot: VoiceInputSnapshot,
  ownerKey: string | null,
): VoiceInputState {
  if (ownerKey === null) return IDLE_STATE;
  if (snapshot.nextOwnerKey === ownerKey) return STARTING_STATE;
  return snapshot.ownerKey === ownerKey ? snapshot.state : IDLE_STATE;
}

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  | "readDraft"
  | "waitForDraft"
  | "commitDraft"
  | "onDraftCommitted"
  | "onStateChange"
  | "getRecordingHandler"
  | "canStart"
> & {
  readonly canStart: (rawAudio: boolean) => boolean;
  /** Reads the live recorder, or null when it is not capturing. */
  readonly sampleRecording: () => VoiceRecordingSample | null;
  /** Levels change every metering tick, so they bypass React state. */
  readonly publishAudioLevels: (levels: ReadonlyArray<number>) => void;
  /** Holds the screen awake while recording; returns the release. */
  readonly keepAwake: () => () => void;
};

export function createVoiceInputTarget(
  ownerKey: string,
  readText: () => string | null,
  commitDraft: VoiceInputTarget["commitDraft"],
  selection: VoiceDraftSnapshot["selection"] | (() => VoiceDraftSnapshot["selection"]),
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      if (text === null) return null;
      return {
        ownerKey,
        text,
        selection: typeof selection === "function" ? selection() : selection,
      };
    },
    commitDraft,
  };
}

/**
 * The app's single voice input: it owns the controller, the recording-only
 * side effects (keep-awake, metering) and publishes what the UI renders.
 */
export class VoiceInputSession {
  readonly controller: VoiceInputController;
  private readonly dependencies: VoiceInputSessionDependencies;
  private target: VoiceInputTarget | null = null;
  private nextTranscriptId = 0;
  private transcript: {
    id: number;
    text: string;
    rebase: NonNullable<Parameters<VoiceInputTarget["commitDraft"]>[2]>;
  } | null = null;
  private startRevision: string | number | null = null;
  private lastCommitKept = true;
  private areWordsSetAside = false;
  private pendingSend: {
    readonly ownerKey: string;
    readonly send: () => void;
    readonly onLeft?: (areWordsKept: boolean) => void;
    committed: boolean;
    left: boolean;
  } | null = null;
  private next: {
    readonly ownerKey: string;
    readonly settle: (starts: boolean) => void;
  } | null = null;
  private readonly fieldRevealers = new Map<string, () => void>();
  private snapshot: VoiceInputSnapshot = {
    state: IDLE_STATE,
    ownerKey: null,
    group: null,
    nextOwnerKey: null,
    hasRecordingToRetry: false,
    waitingRecordingPromptCount: 0,
    label: null,
    elapsedSeconds: 0,
    focusedOwners: new Set(),
    pendingSendOwnerKey: null,
    draftHadText: false,
    rawAudio: false,
  };
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    this.controller = new VoiceInputController({
      ...dependencies,
      canStart: () => dependencies.canStart(this.snapshot.rawAudio),
      getRecordingHandler: () => this.target?.recordingHandler ?? null,
      onStateChange: (state) => this.handleStateChange(state),
      waitForDraft: (signal) => this.target?.waitForDraft?.(signal),
      readDraft: () => {
        if (this.areWordsSetAside) return this.target?.readDraft() ?? null;
        const draft = this.target?.readDraft() ?? null;
        const revision = this.target?.readResetGeneration?.() ?? draft?.text;
        return revision === this.startRevision ? draft : null;
      },
      commitDraft: (text, selection, rebase) => {
        // Native events can outlive the hook that started the recording, including after navigation.
        if (rebase && this.target?.readResetGeneration) {
          this.transcript = { id: ++this.nextTranscriptId, text, rebase };
        }
        this.lastCommitKept = this.target?.commitDraft(text, selection, rebase) !== false;
      },
      onDraftCommitted: () => {
        if (this.lastCommitKept && this.pendingSend?.ownerKey === this.ownerKey) {
          this.pendingSend.committed = true;
        }
      },
    });
  }

  dictationEditFor(ownerKey: string | null) {
    const current = () =>
      ownerKey !== null &&
      this.ownerKey === ownerKey &&
      this.target?.readResetGeneration?.() === this.startRevision
        ? this.transcript
        : null;
    return {
      idFor: (value: string) => {
        const pending = current();
        return pending?.text === value ? pending.id : undefined;
      },
      rebase: (event: {
        value: string;
        selection: VoiceDraftSnapshot["selection"];
        dictationId?: number;
      }) => {
        const pending = current();
        if (!pending || !ownerKey) return;
        if (
          event.dictationId === undefined ||
          event.dictationId === pending.id ||
          pending.text !== this.target?.readDraft()?.text
        ) {
          this.transcript = null;
          return;
        }
        const result = pending.rebase(
          { ownerKey, text: event.value, selection: event.selection },
          "text" in event ? "paste" : undefined,
        );
        if (result.kind !== "commit") return;
        pending.text = result.text;
        return { value: result.text, selection: result.selection };
      },
    };
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get group(): string | null {
    return this.target?.group ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
  }

  registerFieldRevealer(ownerKey: string, reveal: () => void): () => void {
    this.fieldRevealers.set(ownerKey, reveal);
    return () => {
      if (this.fieldRevealers.get(ownerKey) === reveal) this.fieldRevealers.delete(ownerKey);
    };
  }

  private revealField(): boolean {
    const reveal = this.target === null ? undefined : this.fieldRevealers.get(this.target.ownerKey);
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

  whenOwnerIdle(ownerKey: string, release: () => void): void {
    const isDone = () => voiceStateForOwner(this.snapshot, ownerKey).phase === "idle";
    if (isDone()) {
      release();
      return;
    }
    const unsubscribe = this.subscribe(() => {
      if (!isDone()) return;
      unsubscribe();
      release();
    });
  }

  openDraft(): void {
    this.target?.open?.();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    if (!focused && this.next?.ownerKey === ownerKey) this.settleNext(false);
    const endsOnLeave =
      !focused && this.target?.ownerKey === ownerKey && this.target.endsOnLeave === true;
    const marksSendLeft =
      endsOnLeave &&
      this.pendingSend?.ownerKey === ownerKey &&
      this.pendingSend.onLeft !== undefined;
    if (marksSendLeft && this.pendingSend !== null) this.pendingSend.left = true;
    // A draft the user left never sends on its own; its transcript still lands in it.
    const dropsSend = !focused && !marksSendLeft && this.pendingSend?.ownerKey === ownerKey;
    if (dropsSend) this.pendingSend = null;
    if (this.snapshot.focusedOwners.has(ownerKey) !== focused || dropsSend) {
      const focusedOwners = new Set(this.snapshot.focusedOwners);
      if (focused) focusedOwners.add(ownerKey);
      else focusedOwners.delete(ownerKey);
      this.publish({
        ...this.snapshot,
        focusedOwners,
        pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
      });
    }
    if (endsOnLeave) {
      const { phase } = this.controller.currentState;
      if (phase === "recording") void this.controller.stop();
      else if (phase === "preparing" && !this.controller.hasRecordingToRetry) {
        this.controller.cancel();
      }
    }
  }

  endActiveRecording(ownerKey: string): void {
    if (this.next?.ownerKey === ownerKey) this.settleNext(false);
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.pendingSend?.ownerKey === ownerKey) {
      this.pendingSend = null;
      this.publish({ ...this.snapshot, pendingSendOwnerKey: null });
    }
    const { phase } = this.controller.currentState;
    if (phase === "recording") void this.controller.stop();
    else if (phase === "preparing" && !this.controller.hasRecordingToRetry) {
      this.controller.cancel();
    }
  }

  divertWords(ownerKey: string, keepWords: (words: string) => void): void {
    if (this.next?.ownerKey === ownerKey) this.settleNext(false);
    const { phase } = this.controller.currentState;
    if (this.target?.ownerKey !== ownerKey || phase === "idle") return;
    if ((phase === "preparing" || phase === "error") && !this.controller.hasRecordingToRetry) {
      this.cancel(ownerKey);
      return;
    }
    this.areWordsSetAside = true;
    this.target = {
      ...this.target,
      readDraft: () => ({ ownerKey, text: "", selection: { start: 0, end: 0 } }),
      commitDraft: (text) => {
        keepWords(text);
      },
    };
    if (phase === "error") {
      this.publish({
        ...this.snapshot,
        state: {
          ...this.snapshot.state,
          error: DIVERTED_RETRY_FAILURE.message,
          i18nMessage: DIVERTED_RETRY_FAILURE.i18nMessage,
          errorAction: "retry",
          errorCode: "transcription-failed",
        },
        hasRecordingToRetry: true,
      });
      return;
    }
    this.publish({ ...this.snapshot });
    if (phase === "recording") void this.controller.stop();
  }

  cancel(ownerKey: string | null): void {
    if (ownerKey === null) return;
    if (this.next?.ownerKey === ownerKey) {
      this.settleNext(false);
      return;
    }
    if (this.ownerKey === ownerKey) {
      this.settleNext(false);
      this.pendingSend = null;
      this.areWordsSetAside = false;
      this.controller.cancel();
    }
  }

  // The first visible note starts the deadline. Moving between the composer and pill
  // must not restart it or announce the same result twice.
  showSilenceNote(): boolean {
    const { state } = this.snapshot;
    if (state.errorCode !== "no-speech" || this.silenceTimer !== undefined) return false;
    this.silenceTimer = setTimeout(() => {
      if (this.snapshot.state === state) this.controller.cancel();
    }, NO_SPEECH_NOTE_MS);
    return true;
  }

  retry(): Promise<void> {
    // A fresh recording needs the composer's current model and attachment limits.
    if (!this.target || this.target.recordingHandler || this.snapshot.state.phase !== "error")
      return Promise.resolve();
    return this.start(this.target);
  }

  /** Finish recording and send once the audio or transcript is in the owner's draft. */
  queueSend(ownerKey: string, send: () => void, onLeft?: (areWordsKept: boolean) => void): boolean {
    const phase = this.controller.currentState.phase;
    if (
      this.ownerKey !== ownerKey ||
      this.pendingSend !== null ||
      (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
    ) {
      return false;
    }
    this.settleNext(false);
    this.pendingSend = { ownerKey, send, onLeft, committed: false, left: false };
    this.publish({ ...this.snapshot, pendingSendOwnerKey: ownerKey });
    if (phase === "recording") void this.controller.stop();
    return true;
  }

  queueGroupSend(
    group: string,
    send: () => void,
    onLeft?: (areWordsKept: boolean) => void,
  ): boolean {
    if (this.ownerKey === null || this.target?.group !== group) return false;
    return this.queueSend(this.ownerKey, send, onLeft);
  }

  hasPendingSend(group?: string | null, ownerKey?: string | null): boolean {
    if (this.pendingSend === null) return false;
    return (
      (ownerKey != null && this.pendingSend.ownerKey === ownerKey) ||
      (group != null && this.target?.group === group)
    );
  }

  withdrawGroupSend(group: string): void {
    if (this.pendingSend === null || this.target?.group !== group) return;
    this.pendingSend = null;
    this.publish({ ...this.snapshot, pendingSendOwnerKey: null });
  }

  start(target: VoiceInputTarget): Promise<void> {
    const rawAudio = Boolean(target.recordingHandler);
    if (!this.dependencies.canStart(rawAudio)) return Promise.resolve();
    const busyElsewhere =
      voiceInputBlocksSubmission(this.controller.currentState) &&
      this.target?.ownerKey !== target.ownerKey;
    if (busyElsewhere) {
      return target.group != null &&
        target.group === this.target?.group &&
        this.pendingSend === null
        ? this.startAfterCurrent(target)
        : Promise.resolve();
    }
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    if (
      this.areWordsSetAside &&
      this.target?.ownerKey === target.ownerKey &&
      this.controller.hasRecordingToRetry &&
      this.snapshot.state.phase === "error"
    ) {
      this.settleNext(false);
      this.pendingSend = null;
      this.publish({ ...this.snapshot, waitingRecordingPromptCount: 0 });
      return this.controller.start();
    }
    if (this.target?.ownerKey !== target.ownerKey && this.controller.hasRecordingToRetry) {
      if (!this.revealField()) {
        this.publish({
          ...this.snapshot,
          waitingRecordingPromptCount: this.snapshot.waitingRecordingPromptCount + 1,
        });
      }
      return Promise.resolve();
    }
    this.settleNext(false);
    this.pendingSend = null;
    this.transcript = null;
    this.areWordsSetAside = false;
    this.lastCommitKept = true;
    this.target = target;
    const draft = target.readDraft();
    this.startRevision = target.readResetGeneration?.() ?? draft?.text ?? null;
    this.publish({
      ...this.snapshot,
      ownerKey: target.ownerKey,
      group: target.group ?? null,
      waitingRecordingPromptCount: 0,
      rawAudio,
      draftHadText: (draft?.text.trim().length ?? 0) > 0,
    });
    return this.controller.start();
  }

  private async startAfterCurrent(target: VoiceInputTarget): Promise<void> {
    this.settleNext(false);
    const starts = await new Promise<boolean>((settle) => {
      this.next = { ownerKey: target.ownerKey, settle };
      this.publish({ ...this.snapshot, nextOwnerKey: target.ownerKey });
      const { phase } = this.controller.currentState;
      if (phase === "recording") void this.controller.stop();
      if (phase === "preparing" && !this.controller.hasRecordingToRetry) {
        this.controller.cancel();
      }
    });
    if (starts) await this.start(target);
  }

  private settleNext(starts: boolean): void {
    const next = this.next;
    if (next === null) return;
    this.next = null;
    this.publish({ ...this.snapshot, nextOwnerKey: null });
    next.settle(starts);
  }

  dispose(): void {
    clearTimeout(this.silenceTimer);
    this.settleNext(false);
    this.pendingSend = null;
    this.fieldRevealers.clear();
    this.controller.dispose();
    this.stopRecordingActivity();
    this.listeners.clear();
  }

  private handleStateChange(state: VoiceInputState): void {
    if (this.silenceTimer !== undefined && this.snapshot.state !== state) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
    if (state.phase === "error" && this.areWordsSetAside) {
      const pendingSend = this.pendingSend;
      this.pendingSend = null;
      if (!this.controller.hasRecordingToRetry) {
        if (pendingSend && !pendingSend.left) pendingSend.send();
        else if (pendingSend?.left) pendingSend.onLeft?.(false);
        this.controller.cancel();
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
        hasRecordingToRetry: true,
        pendingSendOwnerKey: null,
      });
      this.settleNext(false);
      if (pendingSend && !pendingSend.left) pendingSend.send();
      else if (pendingSend?.left) pendingSend.onLeft?.(false);
      return;
    }
    const previousPhase = this.snapshot.state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        if (this.audioLevels.some((level) => level !== 0)) this.setAudioLevels(SILENT_LEVELS);
        elapsedSeconds = 0;
      }
    }
    const pendingSend = this.pendingSend;
    const startsNext =
      pendingSend === null && (state.phase === "idle" || state.errorCode === "no-speech");
    const holdsUpOthers = pendingSend !== null || (this.next !== null && !startsNext);
    const sendStep = pendingSend
      ? resolvePendingDictationSend({
          phase: state.phase,
          committed: pendingSend.committed,
          sameOwner: pendingSend.ownerKey === this.ownerKey,
        })
      : null;
    const notifyLeft =
      pendingSend !== null &&
      pendingSend.left &&
      pendingSend.onLeft !== undefined &&
      (state.phase === "idle" || state.phase === "error");
    if (sendStep === "send" || sendStep === "clear" || notifyLeft) this.pendingSend = null;
    if (state.phase === "idle") {
      this.areWordsSetAside = false;
      if (this.target?.recordingHandler) this.target = null;
    }
    this.publish({
      ...this.snapshot,
      state,
      rawAudio: Boolean(this.target?.recordingHandler),
      ownerKey: this.ownerKey,
      group: this.group,
      hasRecordingToRetry: this.controller.hasRecordingToRetry,
      waitingRecordingPromptCount:
        state.phase === "error" && this.controller.hasRecordingToRetry
          ? this.snapshot.waitingRecordingPromptCount
          : 0,
      label: this.label,
      elapsedSeconds,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
    if (!voiceInputBlocksSubmission(state)) this.settleNext(startsNext);
    if (state.phase === "error" && holdsUpOthers) this.revealField();
    if (notifyLeft) pendingSend.onLeft?.(pendingSend.committed);
    else if (sendStep === "send") pendingSend?.send();
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
  }

  private startRecordingActivity(): void {
    this.releaseKeepAwake = this.dependencies.keepAwake();
    this.sampleRecording();
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
  }

  private stopRecordingActivity(): void {
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(): void {
    if (this.controller.currentState.phase !== "recording") return;
    const sample = this.dependencies.sampleRecording();
    if (!sample) return;

    const level = normalizeVoiceInputDecibels(sample.metering);
    if (level !== 0 || this.audioLevels.some((sample) => sample !== 0)) {
      this.setAudioLevels([...this.audioLevels.slice(1), level]);
    }

    const elapsedSeconds = Math.max(0, Math.floor(sample.durationMillis / 1_000));
    if (elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, elapsedSeconds });
    }
  }

  private setAudioLevels(levels: ReadonlyArray<number>): void {
    this.audioLevels = levels;
    this.dependencies.publishAudioLevels(levels);
  }

  private publish(snapshot: VoiceInputSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}
