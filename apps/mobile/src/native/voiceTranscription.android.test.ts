import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  checkAvailability: vi.fn<() => Promise<boolean>>(),
  prepare: vi.fn<(id: number) => Promise<{ locale: string; mode: number }>>(),
  transcribe: vi.fn<(id: number, uri: string, locale: string, mode: number) => Promise<string>>(),
  cancel: vi.fn<(id: number) => Promise<void>>(),
  startLive: undefined as
    | ((id: number, uri: string, locale: string, mode: number) => Promise<string>)
    | undefined,
  LiveVoiceRecorder: class {
    readonly uri = "file:///live.pcm";
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get Version() {
      return 31;
    },
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    isAvailable: () => true,
    ...mocks,
    get startLive() {
      return mocks.startLive;
    },
  }),
}));

import {
  VoiceInputController,
  resetVoiceInputGlobalsForTests,
} from "../../../../packages/client-runtime/src/voice-input/controller";

import { getLocalVoiceTranscriber } from "./voiceTranscription.android";

it.each([false, true])(
  "waits for device support before offering a transcriber (%s)",
  async (supported) => {
    vi.resetAllMocks();
    const probe = Promise.withResolvers<boolean>();
    mocks.checkAvailability.mockReturnValue(probe.promise);
    let settled = false;
    const result = Promise.resolve(getLocalVoiceTranscriber()).then((transcriber) => {
      settled = true;
      return transcriber;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    probe.resolve(supported);
    expect((await result) !== null).toBe(supported);
  },
);

it.each([
  ["preparation", "storage", /disk|storage|space/i],
  ["transcription", "storage", /disk|storage|space/i],
] as const)("preserves an actionable %s error: %s", async (phase, code, expected) => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  mocks.checkAvailability.mockResolvedValue(true);
  mocks.prepare.mockResolvedValue({ locale: "en-US", mode: 0 });
  mocks.transcribe.mockResolvedValue("Complete transcript.");
  mocks.cancel.mockResolvedValue(undefined);
  const rejection = Object.assign(new Error("Native SDK failure"), { code });
  (phase === "preparation" ? mocks.prepare : mocks.transcribe).mockRejectedValue(rejection);
  const transcriber = await getLocalVoiceTranscriber();
  const commit = vi.fn();
  const draft = {
    ownerKey: "acceptance:dictation",
    text: "Preserved draft.",
    selection: { start: 16, end: 16 },
    revision: 1,
  };
  const prepareToRecordAsync = vi.fn(async () => {});
  const controller = new VoiceInputController({
    recorder: {
      uri: "file:///acceptance.m4a",
      prepareToRecordAsync,
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    readDraft: () => draft,
    commitDraft: commit,
    onStateChange: () => {},
  });
  await controller.start();
  if (phase === "transcription") await controller.stop();

  expect(controller.currentState).toMatchObject({ phase: "error", errorAction: "retry" });
  expect(commit).not.toHaveBeenCalled();
  expect(draft.text).toBe("Preserved draft.");
  expect(controller.currentState.error).toMatch(expected);
  expect(prepareToRecordAsync).toHaveBeenCalledTimes(phase === "preparation" ? 0 : 1);
});

it("keeps audio on disk when Android live transcription fails and retries with transcribe()", async () => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  const startLive =
    vi.fn<(id: number, uri: string, locale: string, mode: number) => Promise<string>>();
  mocks.startLive = startLive;
  try {
    mocks.checkAvailability.mockResolvedValue(true);
    mocks.prepare.mockResolvedValue({ locale: "en-US", mode: 0 });
    mocks.cancel.mockResolvedValue(undefined);
    const live = Promise.withResolvers<string>();
    startLive.mockReturnValueOnce(live.promise);
    mocks.transcribe.mockResolvedValueOnce("Recovered on Android.");
    const transcriber = await getLocalVoiceTranscriber();
    const commits: string[] = [];
    const deleted: string[] = [];
    const record = vi.fn();
    const controller = new VoiceInputController({
      recorder: {
        uri: "file:///live.pcm",
        prepareToRecordAsync: async () => {},
        record,
        stop: async () => {},
      },
      retryFailedRecording: true,
      getTranscriber: () => transcriber,
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => {},
      releaseRecording: async () => {},
      deleteRecording: (uri) => deleted.push(uri),
      readDraft: () => ({
        ownerKey: "mail:android",
        text: "",
        selection: { start: 0, end: 0 },
      }),
      commitDraft: (text) => commits.push(text),
      onStateChange: () => {},
    });

    await controller.start();
    const stopping = controller.stop();
    live.reject(Object.assign(new Error("Quota reached"), { code: "quota" }));
    await stopping;

    expect(controller.currentState.phase).toBe("error");
    expect(controller.hasRecordingToRetry).toBe(true);
    expect(deleted).toEqual([]);

    await controller.start();
    expect(record).toHaveBeenCalledOnce();
    expect(mocks.transcribe).toHaveBeenCalledWith(
      expect.any(Number),
      "file:///live.pcm",
      "en-US",
      0,
    );
    expect(commits).toEqual(["Recovered on Android."]);
    expect(deleted).toEqual(["file:///live.pcm"]);
  } finally {
    mocks.startLive = undefined;
  }
});
