import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PreparedVoiceTranscription } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../lib/audioSession";

const audio = vi.hoisted(() => ({
  setMode: vi.fn(async (_mode: unknown) => {}),
  setActive: vi.fn(async (_active: boolean) => {}),
}));
vi.mock("expo-audio", () => ({
  AudioModule: {},
  setAudioModeAsync: audio.setMode,
  setIsAudioActiveAsync: audio.setActive,
}));

import {
  createVoiceInputTarget,
  VoiceInputSession,
  voiceStateForOwner,
  type VoiceInputSessionDependencies,
  type VoiceInputTarget,
  type VoiceRecordingSample,
} from "./voiceInputSession";

function createSession(
  overrides?: Partial<
    Pick<
      VoiceInputSessionDependencies,
      | "canStart"
      | "configureRecording"
      | "releaseRecording"
      | "retryFailedRecording"
      | "sampleRecording"
    >
  >,
) {
  const releaseKeepAwake = vi.fn();
  const keepAwake = vi.fn(() => releaseKeepAwake);
  const publishAudioLevels = vi.fn();
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const prepare = vi.fn(async (): Promise<PreparedVoiceTranscription> => ({
    locale: "en-US",
    transcribe: async () => "spoken text",
  }));
  const deleteRecording = vi.fn();
  const session = new VoiceInputSession({
    recorder,
    canStart: () => true,
    getTranscriber: () => ({ prepare }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: vi.fn(async () => {}),
    deleteRecording,
    sampleRecording: () => null,
    publishAudioLevels,
    keepAwake,
    ...overrides,
  });
  return {
    session,
    recorder,
    deleteRecording,
    prepare,
    keepAwake,
    releaseKeepAwake,
    publishAudioLevels,
  };
}

describe("global voice input", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it.each(["complete"])(
    "protects recording from inline playback and releases its session after %s",
    async (outcome) => {
      const pause = vi.fn();
      const playback = acquireAudioSession("playback", pause);
      await activateAudioSession(playback);
      let recording!: ReturnType<typeof acquireAudioSession>;
      const { session, recorder } = createSession({
        configureRecording: async () => {
          recording = acquireAudioSession("recording");
          try {
            await activateAudioSession(recording, { allowBluetoothRecording: false });
          } catch (error) {
            await releaseAudioSession(recording);
            throw error;
          }
        },
        releaseRecording: () => releaseAudioSession(recording),
      });
      if (outcome === "activation failure") {
        audio.setActive.mockRejectedValueOnce(new Error("Audio activation failed"));
      }
      await session.start(createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 }));
      expect(audio.setMode).toHaveBeenCalledWith(
        expect.objectContaining({ allowsRecording: true, allowBluetoothRecording: false }),
      );
      expect(pause).toHaveBeenCalledOnce();
      expect(isAudioSessionOwner(playback)).toBe(false);
      if (outcome === "complete") {
        expect(recorder.record).toHaveBeenCalledOnce();
        expect(session.controller.currentState.phase).toBe("recording");
        audio.setMode.mockClear();
        audio.setActive.mockClear();
        await releaseAudioSession(playback);
        const blockedPlayback = acquireAudioSession("playback");
        expect(await activateAudioSession(blockedPlayback)).toBe(false);
        await releaseAudioSession(blockedPlayback);
        expect(audio.setMode).not.toHaveBeenCalled();
        expect(audio.setActive).not.toHaveBeenCalled();
        expect(isAudioSessionOwner(recording)).toBe(true);
        await session.controller.stop();
      } else {
        expect(recorder.record).not.toHaveBeenCalled();
        expect(session.controller.currentState.phase).toBe("error");
      }
      expect(audio.setActive).toHaveBeenLastCalledWith(false);
      expect(isAudioSessionOwner(recording)).toBe(false);
      const replay = acquireAudioSession("playback");
      expect(await activateAudioSession(replay)).toBe(true);
      expect(audio.setMode).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ allowBluetoothRecording: false }),
      );
      expect(audio.setActive).toHaveBeenLastCalledWith(true);
      await releaseAudioSession(replay);
      vi.clearAllMocks();
    },
  );

  it("refuses a second recording while another recording owns the audio session without deleting either recording", async () => {
    const externalOnCancel = vi.fn();
    const externalRecording = acquireAudioSession("recording", externalOnCancel);
    expect(await activateAudioSession(externalRecording)).toBe(true);

    let dictationToken: ReturnType<typeof acquireAudioSession> | null = null;
    const { session, recorder, deleteRecording } = createSession({
      configureRecording: async () => {
        const token = acquireAudioSession("recording");
        if (!isAudioSessionOwner(token))
          throw new Error("Another recording is already in progress.");
        dictationToken = token;
        const activated = await activateAudioSession(token);
        if (!activated) throw new Error("Another recording is already in progress.");
      },
      releaseRecording: async () => {
        if (dictationToken) await releaseAudioSession(dictationToken);
        dictationToken = null;
      },
    });

    await session.start(createVoiceInputTarget("mail-1", () => "", vi.fn(), { start: 0, end: 0 }));
    expect(externalOnCancel).not.toHaveBeenCalled();
    expect(isAudioSessionOwner(externalRecording)).toBe(true);
    expect(recorder.record).not.toHaveBeenCalled();
    expect(deleteRecording).not.toHaveBeenCalled();
    expect(session.controller.currentState.phase).toBe("error");

    await releaseAudioSession(externalRecording);
    session.cancel("mail-1");

    await session.start(createVoiceInputTarget("mail-1", () => "", vi.fn(), { start: 0, end: 0 }));
    expect(recorder.record).toHaveBeenCalledOnce();
    expect(session.controller.currentState.phase).toBe("recording");
    const activeDictationToken = dictationToken;
    expect(activeDictationToken).not.toBeNull();
    expect(isAudioSessionOwner(activeDictationToken!)).toBe(true);

    const rival = acquireAudioSession("recording");
    expect(isAudioSessionOwner(rival)).toBe(false);
    expect(await activateAudioSession(rival)).toBe(false);
    await releaseAudioSession(rival);
    expect(session.controller.currentState.phase).toBe("recording");
    expect(deleteRecording).not.toHaveBeenCalled();

    await session.controller.stop();
    expect(isAudioSessionOwner(activeDictationToken!)).toBe(false);
  });

  it("enables background recording audio mode only when requested and resets it on release", async () => {
    audio.setMode.mockClear();
    audio.setActive.mockClear();

    const backgroundToken = acquireAudioSession("recording");
    expect(
      await activateAudioSession(backgroundToken, {
        allowBluetoothRecording: true,
        backgroundRecording: true,
        mixWithOthers: true,
      }),
    ).toBe(true);
    expect(audio.setMode).toHaveBeenLastCalledWith(
      expect.objectContaining({
        allowsRecording: true,
        allowsBackgroundRecording: true,
        shouldPlayInBackground: true,
        interruptionMode: "mixWithOthers",
      }),
    );

    await releaseAudioSession(backgroundToken);
    expect(audio.setMode).toHaveBeenLastCalledWith({
      allowsRecording: false,
      allowsBackgroundRecording: false,
    });
    expect(audio.setActive).toHaveBeenLastCalledWith(false);

    const foregroundToken = acquireAudioSession("recording");
    expect(await activateAudioSession(foregroundToken)).toBe(true);
    expect(audio.setMode).toHaveBeenLastCalledWith(
      expect.objectContaining({
        allowsRecording: true,
        allowsBackgroundRecording: false,
        shouldPlayInBackground: false,
      }),
    );
    await releaseAudioSession(foregroundToken);
  });

  it.each([{ selection: { start: 6, end: 6 }, expected: "hello spoken text world", cursor: 18 }])(
    "keeps the starting selection $selection after navigation",
    async ({ selection, expected, cursor }) => {
      const { session } = createSession();
      const commit = vi.fn();
      await session.start(createVoiceInputTarget("first", () => "hello world", commit, selection));
      await session.start(
        createVoiceInputTarget("second", () => "other prompt", vi.fn(), { start: 12, end: 12 }),
      );
      await session.controller.stop();
      expect(commit).toHaveBeenCalledWith(
        expected,
        {
          start: cursor,
          end: cursor,
        },
        expect.any(Function),
      );
    },
  );

  it("appends to the starting draft after its screen leaves and another draft opens", async () => {
    const { session, recorder } = createSession();
    const drafts = new Map([
      ["first", "original prompt"],
      ["second", "other prompt"],
    ]);
    let visibleDraft = "first";
    const targetKey = visibleDraft;
    await session.start(
      createVoiceInputTarget(
        targetKey,
        () => drafts.get(targetKey) ?? null,
        (text) => {
          drafts.set(targetKey, text);
        },
        { start: 15, end: 15 },
      ),
    );
    visibleDraft = "second";
    expect(session.controller.currentState.phase).toBe("recording");
    expect(session.getSnapshot().draftHadText).toBe(true);
    expect(recorder.stop).not.toHaveBeenCalled();
    await session.controller.stop();

    expect(drafts.get("first")).toBe("original prompt spoken text");
    expect(session.getSnapshot().draftHadText).toBe(true);
    expect(drafts.get(visibleDraft)).toBe("other prompt");
    expect(session.controller.currentState.phase).toBe("idle");

    await session.start(createVoiceInputTarget("second", () => " ", vi.fn(), { start: 1, end: 1 }));
    expect(session.getSnapshot().draftHadText).toBe(false);
    session.cancel("second");
  });

  it.each(["changed", "removed"] as const)(
    "does not overwrite a %s starting draft",
    async (change) => {
      const { session } = createSession();
      let text: string | null = "first";
      const commit = vi.fn();
      await session.start(
        createVoiceInputTarget("first", () => text, commit, { start: 5, end: 5 }),
      );
      text = change === "removed" ? null : "edited prompt";
      await session.controller.stop();
      expect(commit).not.toHaveBeenCalled();
      expect(session.controller.currentState.error).toContain("draft changed");
    },
  );

  it.each([false, true])("keeps edits made during dictation (draft reset: %s)", async (reset) => {
    const { session } = createSession();
    let text = "";
    let generation = 0;
    const commit = vi.fn<VoiceInputTarget["commitDraft"]>();
    await session.start({
      ...createVoiceInputTarget(
        "first",
        () => text,
        commit,
        () => ({
          start: text.length,
          end: text.length,
        }),
      ),
      readResetGeneration: () => generation,
    });
    text = "typed";
    if (reset) generation++;
    await session.controller.stop();
    if (reset) expect(commit).not.toHaveBeenCalled();
    else {
      expect(commit).toHaveBeenCalledWith(
        "typed spoken text",
        { start: 17, end: 17 },
        expect.any(Function),
      );
      const rebase = commit.mock.calls[0]![2]!;
      expect(
        rebase({ ownerKey: "first", text: "typed!", selection: { start: 1, end: 6 } }),
      ).toEqual({
        kind: "commit",
        text: "typed! spoken text",
        selection: { start: 1, end: 6 },
      });
    }
  });

  it("reconciles a native edit from the reopened draft until native acknowledges the transcript", async () => {
    const { session } = createSession();
    let text = "";
    session.setOwnerFocused("first", true);
    await session.start({
      ...createVoiceInputTarget(
        "first",
        () => text,
        (next) => {
          text = next;
        },
        { start: 0, end: 0 },
      ),
      readResetGeneration: () => 4,
    });
    session.setOwnerFocused("first", false);
    session.setOwnerFocused("first", true);
    const editor = session.dictationEditFor("first");
    text = "typed";
    await session.controller.stop();
    expect(text).toBe("typed spoken text");
    const id = editor.idFor(text);
    expect(id).toBeDefined();
    const edit = { value: "typed!", selection: { start: 6, end: 6 }, dictationId: 0 };
    expect(session.dictationEditFor("other").rebase(edit)).toBeUndefined();
    const merged = editor.rebase(edit);
    expect(merged?.value).toBe("typed! spoken text");
    text = merged!.value;
    expect(editor.idFor(text)).toBe(id);
    expect(editor.rebase({ ...edit, value: text + "!", dictationId: id! })).toBeUndefined();
    expect(editor.idFor(text)).toBeUndefined();
  });

  it("abandons a prepared recorder when dictation was disabled during startup", async () => {
    let enabled = true;
    const releaseRecording = vi.fn(async () => {});
    const { session, recorder } = createSession({ canStart: () => enabled, releaseRecording });
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    recorder.prepareToRecordAsync.mockImplementationOnce(() => {
      preparing.resolve();
      return prepared.promise;
    });
    const target = createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 });
    const starting = session.start(target);
    await preparing.promise;
    enabled = false;
    prepared.resolve();
    await starting;
    expect(recorder.record).not.toHaveBeenCalled();
    expect(releaseRecording).toHaveBeenCalledOnce();
    expect(session.getSnapshot().state.phase).toBe("idle");

    enabled = true;
    await session.start(target);
    expect(recorder.record).toHaveBeenCalledOnce();
    await session.controller.stop();
  });

  it.each([false, true])(
    "can stop while disabled but only records again after re-enabling dictation (raw audio %s)",
    async (rawAudio) => {
      let enabled = true;
      const { session, recorder, prepare } = createSession({ canStart: () => enabled });
      prepare.mockResolvedValueOnce({
        locale: "en-US",
        transcribe: async () => {
          throw new Error("Transcription failed");
        },
      });
      const target = {
        ...createVoiceInputTarget("first", () => "", vi.fn(), { start: 0, end: 0 }),
        recordingHandler: rawAudio
          ? async () => {
              throw new Error("Recording failed");
            }
          : null,
      };
      await session.start(target);
      enabled = false;
      await session.controller.stop();
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(session.getSnapshot().state.phase).toBe("error");

      await session.retry();
      await session.start(target);
      expect(recorder.record).toHaveBeenCalledOnce();
      expect(session.getSnapshot().state.phase).toBe("error");

      enabled = true;
      await session.retry();
      if (rawAudio) {
        expect(recorder.record).toHaveBeenCalledOnce();
        await session.start(target);
      }
      expect(recorder.record).toHaveBeenCalledTimes(2);
      session.cancel("first");
    },
  );

  it("finishes the original draft at the recording limit while it is off screen", async () => {
    const { session, recorder } = createSession();
    const commit = vi.fn();
    await session.start(
      createVoiceInputTarget("first", () => "first", commit, { start: 5, end: 5 }),
    );
    await session.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: recorder.uri,
    });
    expect(commit).toHaveBeenCalledWith(
      "first spoken text",
      { start: 17, end: 17 },
      expect.any(Function),
    );
    expect(session.controller.currentState.phase).toBe("idle");
  });

  it.each(["spoken", "silent", "cancelled", "left"] as const)(
    "sends a dictated draft only once the transcript lands (%s)",
    async (outcome) => {
      const { session, prepare } = createSession();
      let finishTranscript!: (text: string) => void;
      const transcribing = new Promise<void>((started) =>
        prepare.mockResolvedValueOnce({
          locale: "en-US",
          transcribe: () =>
            new Promise<string>((resolve) => {
              finishTranscript = resolve;
              started();
            }),
        }),
      );
      let draft = "hello";
      const sentDrafts: string[] = [];
      await session.start(
        createVoiceInputTarget(
          "first",
          () => draft,
          (text) => {
            draft = text;
          },
          {
            start: 5,
            end: 5,
          },
        ),
      );
      expect(session.queueSend("other", () => sentDrafts.push(draft))).toBe(false);
      expect(session.queueSend("first", () => sentDrafts.push(draft))).toBe(true);
      expect(session.getSnapshot().pendingSendOwnerKey).toBe("first");
      await transcribing;
      const settled = new Promise<void>((resolve) =>
        session.subscribe(() => {
          if (!["transcribing", "post-processing"].includes(session.getSnapshot().state.phase)) {
            resolve();
          }
        }),
      );
      if (outcome === "cancelled") session.cancel("first");
      // Leaving the draft's screen drops the queued send but keeps the transcript.
      if (outcome === "left") session.setOwnerFocused("first", false);
      finishTranscript(outcome === "silent" ? "" : "spoken text");
      await settled;

      const transcribed = outcome === "spoken" || outcome === "left";
      expect(sentDrafts).toEqual(outcome === "spoken" ? ["hello spoken text"] : []);
      expect(draft).toBe(transcribed ? "hello spoken text" : "hello");
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
    },
  );

  it.each(["attached", "cancelled", "failed", "left"] as const)(
    "sends only the draft that received the recording (%s)",
    async (outcome) => {
      const { session, recorder } = createSession();
      const send = vi.fn();
      const saving = Promise.withResolvers<void>();
      const saved = Promise.withResolvers<void>();
      await session.start({
        ...createVoiceInputTarget("first", () => "caption", vi.fn(), { start: 7, end: 7 }),
        recordingHandler: async () => {
          saving.resolve();
          await saved.promise;
          if (outcome === "failed") throw new Error("Recording failed");
          if (outcome === "cancelled") return "cancelled" as const;
        },
      });
      expect(session.queueSend("first", send)).toBe(true);
      expect(session.queueSend("first", send)).toBe(false);
      await saving.promise;
      expect(send).not.toHaveBeenCalled();
      if (outcome === "left") session.setOwnerFocused("first", false);
      const settled = new Promise<void>((resolve) =>
        session.subscribe(() => {
          if (session.getSnapshot().state.phase !== "transcribing") resolve();
        }),
      );
      saved.resolve();
      await settled;
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(outcome === "attached" ? 1 : 0);
      expect(session.getSnapshot().pendingSendOwnerKey).toBeNull();
    },
  );

  it("holds the screen awake and meters only while recording", async () => {
    vi.useFakeTimers();
    try {
      let sample: VoiceRecordingSample = { durationMillis: 0, metering: -100 };
      const { session, keepAwake, releaseKeepAwake, publishAudioLevels } = createSession({
        sampleRecording: () => sample,
      });
      const snapshots: number[] = [];
      session.subscribe(() => snapshots.push(session.getSnapshot().elapsedSeconds));

      await session.start(
        createVoiceInputTarget("first", () => "first", vi.fn(), { start: 5, end: 5 }),
      );
      expect(session.getSnapshot().state.phase).toBe("recording");
      expect(keepAwake).toHaveBeenCalledTimes(1);
      // Silence on a silent history publishes nothing.
      expect(publishAudioLevels).not.toHaveBeenCalled();

      sample = { durationMillis: 2_400, metering: 0 };
      vi.advanceTimersByTime(80);
      expect(session.getSnapshot().elapsedSeconds).toBe(2);
      expect(publishAudioLevels).toHaveBeenLastCalledWith(expect.arrayContaining([1]));

      await session.controller.stop();
      expect(releaseKeepAwake).toHaveBeenCalledTimes(1);
      const publishedLevels = publishAudioLevels.mock.calls.length;
      const publishedSnapshots = snapshots.length;
      vi.advanceTimersByTime(800);
      expect(publishAudioLevels).toHaveBeenCalledTimes(publishedLevels);
      expect(snapshots).toHaveLength(publishedSnapshots);
      // The finished recording's time stays readable until the next one starts.
      expect(session.getSnapshot().elapsedSeconds).toBe(2);

      sample = { durationMillis: 0, metering: -100 };
      await session.start(
        createVoiceInputTarget("first", () => "first", vi.fn(), { start: 5, end: 5 }),
      );
      expect(session.getSnapshot().elapsedSeconds).toBe(0);
      expect(publishAudioLevels).toHaveBeenLastCalledWith(expect.not.arrayContaining([1]));
      expect(keepAwake).toHaveBeenCalledTimes(2);
      session.dispose();
      expect(releaseKeepAwake).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands off between siblings in the same group and lets a queued sibling cancel cleanly", async () => {
    const { session, prepare } = createSession();
    const firstTranscript = Promise.withResolvers<string>();
    const secondTranscript = Promise.withResolvers<string>();
    prepare
      .mockResolvedValueOnce({
        locale: "en-US",
        transcribe: () => firstTranscript.promise,
      })
      .mockResolvedValueOnce({
        locale: "en-US",
        transcribe: () => secondTranscript.promise,
      });

    let q1 = "";
    let q2 = "";
    const target1: VoiceInputTarget = {
      ...createVoiceInputTarget(
        "q1",
        () => q1,
        (text) => {
          q1 = text;
        },
        { start: 0, end: 0 },
      ),
      group: "mail-1",
    };
    const target2: VoiceInputTarget = {
      ...createVoiceInputTarget(
        "q2",
        () => q2,
        (text) => {
          q2 = text;
        },
        { start: 0, end: 0 },
      ),
      group: "mail-1",
    };

    await session.start(target1);
    const handoff = session.start(target2);
    expect(session.getSnapshot().nextOwnerKey).toBe("q2");
    expect(voiceStateForOwner(session.getSnapshot(), "q2").phase).toBe("preparing");
    expect(session.getSnapshot().state.phase).toBe("transcribing");

    firstTranscript.resolve("first answer");
    await handoff;
    expect(q1).toBe("first answer");
    expect(session.getSnapshot().ownerKey).toBe("q2");
    expect(session.getSnapshot().state.phase).toBe("recording");

    const q3Start = session.start({
      ...createVoiceInputTarget("q3", () => "", vi.fn(), { start: 0, end: 0 }),
      group: "mail-1",
    });
    expect(session.getSnapshot().nextOwnerKey).toBe("q3");
    session.cancel("q3");
    expect(session.getSnapshot().nextOwnerKey).toBeNull();
    expect(session.getSnapshot().ownerKey).toBe("q2");

    secondTranscript.resolve("second answer");
    await q3Start;
    await new Promise<void>((resolve) => {
      session.whenOwnerIdle("q2", resolve);
    });
    expect(q2).toBe("second answer");
  });

  it("holds failed recordings for retry without re-recording and reveals the failed field", async () => {
    const { session, recorder, prepare } = createSession({ retryFailedRecording: true });
    const transcribe = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("recovered words");
    prepare.mockResolvedValueOnce({
      locale: "en-US",
      transcribe,
    });

    let q1 = "";
    const revealQ1 = vi.fn();
    session.registerFieldRevealer("q1", revealQ1);
    const target1: VoiceInputTarget = {
      ...createVoiceInputTarget(
        "q1",
        () => q1,
        (text) => {
          q1 = text;
        },
        { start: 0, end: 0 },
      ),
      group: "mail-1",
    };
    const target2: VoiceInputTarget = {
      ...createVoiceInputTarget("q2", () => "", vi.fn(), { start: 0, end: 0 }),
      group: "mail-1",
    };

    await session.start(target1);
    await session.controller.stop();
    expect(session.getSnapshot().state.phase).toBe("error");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(recorder.record).toHaveBeenCalledTimes(1);

    await session.start(target2);
    expect(revealQ1).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().ownerKey).toBe("q1");
    expect(recorder.record).toHaveBeenCalledTimes(1);

    expect(session.revealRecordingToRetry("mail-1")).toBe(true);
    expect(revealQ1).toHaveBeenCalledTimes(2);

    await session.start(target1);
    expect(recorder.record).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(q1).toBe("recovered words");
    expect(session.getSnapshot().state.phase).toBe("idle");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(false);
  });

  it("keeps a failed recording in another group until retried or discarded", async () => {
    const { session, recorder, deleteRecording, prepare } = createSession({
      retryFailedRecording: true,
    });
    const transcribeA = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("offline"));
    const transcribeB = vi.fn<() => Promise<string>>().mockResolvedValueOnce("mail B words");
    prepare
      .mockResolvedValueOnce({ locale: "en-US", transcribe: transcribeA })
      .mockResolvedValueOnce({ locale: "en-US", transcribe: transcribeB });

    let mailB = "";
    const targetA: VoiceInputTarget = {
      ...createVoiceInputTarget("mail-a:q1", () => "", vi.fn(), { start: 0, end: 0 }),
      group: "mail-a",
      label: "Mail A",
    };
    const targetB: VoiceInputTarget = {
      ...createVoiceInputTarget(
        "mail-b:reply",
        () => mailB,
        (text) => {
          mailB = text;
        },
        { start: 0, end: 0 },
      ),
      group: "mail-b",
      label: "Mail B",
    };

    await session.start(targetA);
    await session.controller.stop();
    expect(session.getSnapshot().state.phase).toBe("error");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(session.getSnapshot().waitingRecordingPromptCount).toBe(0);

    await session.start(targetB);
    expect(recorder.record).toHaveBeenCalledTimes(1);
    expect(deleteRecording).not.toHaveBeenCalled();
    expect(session.getSnapshot().ownerKey).toBe("mail-a:q1");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(session.getSnapshot().waitingRecordingPromptCount).toBe(1);

    session.cancel("mail-a:q1");
    expect(deleteRecording).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().state.phase).toBe("idle");
    expect(session.getSnapshot().waitingRecordingPromptCount).toBe(0);

    await session.start(targetB);
    await session.controller.stop();
    expect(recorder.record).toHaveBeenCalledTimes(2);
    expect(mailB).toBe("mail B words");
  });

  it.each(["transcript", "error"] as const)(
    "diverts spoken words and still lets a queued send proceed on %s",
    async (outcome) => {
      const { session, prepare, recorder } = createSession({ retryFailedRecording: true });
      const firstTranscript = Promise.withResolvers<string>();
      const retryTranscript = Promise.withResolvers<string>();
      let attempt = 0;
      prepare.mockResolvedValueOnce({
        locale: "en-US",
        transcribe: () => {
          attempt += 1;
          return attempt === 1 ? firstTranscript.promise : retryTranscript.promise;
        },
      });

      const draftCommit = vi.fn();
      const diverted = vi.fn();
      const sent = vi.fn();
      await session.start({
        ...createVoiceInputTarget("q1", () => "", draftCommit, { start: 0, end: 0 }),
        group: "mail-1",
      });

      session.divertWords("q1", diverted);
      expect(session.queueGroupSend("mail-1", sent)).toBe(true);

      if (outcome === "transcript") {
        const idle = new Promise<void>((resolve) => session.whenOwnerIdle("q1", resolve));
        firstTranscript.resolve("unused answer");
        await idle;
        expect(draftCommit).not.toHaveBeenCalled();
        expect(diverted).toHaveBeenCalledTimes(1);
        expect(diverted).toHaveBeenCalledWith("unused answer");
        expect(sent).toHaveBeenCalledTimes(1);
        expect(session.getSnapshot().state.phase).toBe("idle");
        return;
      }

      const failed = new Promise<void>((resolve) => {
        const unsubscribe = session.subscribe(() => {
          if (session.getSnapshot().state.phase === "error") {
            unsubscribe();
            resolve();
          }
        });
      });
      firstTranscript.reject(new Error("transcribe failed"));
      await failed;

      expect(draftCommit).not.toHaveBeenCalled();
      expect(diverted).not.toHaveBeenCalled();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot().state.phase).toBe("error");
      expect(session.getSnapshot().hasRecordingToRetry).toBe(true);

      const retried = session.retry();
      retryTranscript.resolve("recovered diverted words");
      await retried;

      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(draftCommit).not.toHaveBeenCalled();
      expect(diverted).toHaveBeenCalledTimes(1);
      expect(diverted).toHaveBeenCalledWith("recovered diverted words");
      expect(session.getSnapshot().state.phase).toBe("idle");
    },
  );

  it.each(["kept", "not-kept"] as const)(
    "stops on leave when endsOnLeave is set and reports queued send left (%s)",
    async (outcome) => {
      const { session, prepare } = createSession();
      const transcript = Promise.withResolvers<string>();
      prepare.mockResolvedValueOnce({
        locale: "en-US",
        transcribe: () => transcript.promise,
      });

      let draft = "";
      const sent = vi.fn();
      const onLeft = vi.fn();
      session.setOwnerFocused("reply", true);
      await session.start({
        ...createVoiceInputTarget(
          "reply",
          () => draft,
          (text) => {
            if (outcome === "not-kept") return false;
            draft = text;
            return true;
          },
          { start: 0, end: 0 },
        ),
        group: "mail-1",
        endsOnLeave: true,
      });

      expect(session.queueGroupSend("mail-1", sent, onLeft)).toBe(true);
      session.setOwnerFocused("reply", false);

      const idle = new Promise<void>((resolve) => session.whenOwnerIdle("reply", resolve));
      transcript.resolve("kept on leave");
      await idle;

      expect(sent).not.toHaveBeenCalled();
      expect(onLeft).toHaveBeenCalledWith(outcome === "kept");
      expect(draft).toBe(outcome === "kept" ? "kept on leave" : "");
    },
  );

  it("preserves a retained live recording when leaving or diverting during retry preparation", async () => {
    const { session, recorder, deleteRecording, prepare } = createSession({
      retryFailedRecording: true,
    });
    const retryPrepare = Promise.withResolvers<PreparedVoiceTranscription>();
    const thirdPrepare = Promise.withResolvers<PreparedVoiceTranscription>();
    prepare
      .mockResolvedValueOnce({
        locale: "en-US",
        start: async () => {
          throw new Error("live speech dropped");
        },
        transcribe: async () => "unused",
      })
      .mockReturnValueOnce(retryPrepare.promise)
      .mockReturnValueOnce(thirdPrepare.promise);

    let draft = "";
    const target: VoiceInputTarget = {
      ...createVoiceInputTarget(
        "mail-1:q1",
        () => draft,
        (text) => {
          draft = text;
        },
        { start: 0, end: 0 },
      ),
      group: "mail-1",
      endsOnLeave: true,
    };

    session.setOwnerFocused("mail-1:q1", true);
    await session.start(target);
    await Promise.resolve();
    await Promise.resolve();
    expect(session.getSnapshot().state.phase).toBe("error");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(deleteRecording).not.toHaveBeenCalled();

    const retrying = session.retry();
    expect(session.getSnapshot().state.phase).toBe("preparing");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);

    session.setOwnerFocused("mail-1:q1", false);
    expect(session.getSnapshot().state.phase).toBe("preparing");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(deleteRecording).not.toHaveBeenCalled();

    retryPrepare.reject(new Error("offline"));
    await retrying;
    expect(session.getSnapshot().state.phase).toBe("error");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(deleteRecording).not.toHaveBeenCalled();

    const diverted = vi.fn();
    const retryingAgain = session.retry();
    session.divertWords("mail-1:q1", diverted);
    expect(session.getSnapshot().state.phase).toBe("preparing");
    expect(session.getSnapshot().hasRecordingToRetry).toBe(true);
    expect(deleteRecording).not.toHaveBeenCalled();

    thirdPrepare.resolve({
      locale: "en-US",
      transcribe: async () => "kept across retry prep",
    });
    await retryingAgain;

    expect(recorder.record).toHaveBeenCalledTimes(1);
    expect(diverted).toHaveBeenCalledWith("kept across retry prep");
    expect(session.getSnapshot().state.phase).toBe("idle");
    expect(deleteRecording).toHaveBeenCalledTimes(1);
  });
});
