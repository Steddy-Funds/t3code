import type { SpeechPcm } from "@t3tools/shared/speech";
import { expect, it, vi } from "vite-plus/test";
import {
  VoiceInputController,
  resetVoiceInputGlobalsForTests,
} from "../../../../../packages/client-runtime/src/voice-input/controller";
import { createEnvironmentTranscriber } from "./environmentTranscriber";

it("never uploads a recording whose grant changed while the phone decoded it", async () => {
  let grant = 1;
  const decoding = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<Uint8Array>();
  const upload = vi.fn(async () => "hello");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => grant === 1,
    prepare: async () => "en",
    decode: () => {
      decoding.resolve();
      return decoded.promise;
    },
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const transcription = recording.transcribe("file:///draft.m4a", options);
  await decoding.promise;
  grant++;
  decoded.resolve(new Uint8Array([0, 128, 0, 64]));
  await expect(transcription).rejects.toMatchObject({ code: "cancelled" });
  expect(upload).not.toHaveBeenCalled();
});

it("uploads the decoded 16-bit samples only after the recording is finished", async () => {
  const upload = vi.fn(async (pcm: SpeechPcm) => {
    expect(pcm).toEqual({ s16le: new Uint8Array([0, 128, 0, 64]) });
    return "hello";
  });
  const ready = Promise.withResolvers<string>();
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: () => ready.promise,
    decode: async () => new Uint8Array([255, 0, 128, 0, 64, 255]).subarray(1, 5),
    upload,
  });
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const starting = recording.start?.("file:///draft.m4a", options);
  expect(upload).not.toHaveBeenCalled();
  ready.resolve("en");
  await starting;
  expect(recording.locale).toBe("en");
  expect(upload).not.toHaveBeenCalled();
  await expect(recording.transcribe("file:///draft.m4a", options)).resolves.toBe("hello");
});

it("keeps audio on disk when environment upload fails and retries without re-recording", async () => {
  resetVoiceInputGlobalsForTests();
  const upload = vi
    .fn<(pcm: SpeechPcm, signal: AbortSignal) => Promise<string>>()
    .mockRejectedValueOnce(new Error("temporary outage"))
    .mockResolvedValueOnce("recovered transcript");
  const transcriber = createEnvironmentTranscriber({
    canSend: () => true,
    prepare: async () => "en",
    decode: async () => new Uint8Array([0, 128, 0, 64]),
    upload,
  });
  const recorder = {
    uri: "file:///env-draft.m4a",
    prepareToRecordAsync: async () => {},
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const commits: string[] = [];
  const deleted: string[] = [];
  const controller = new VoiceInputController({
    recorder,
    retryFailedRecording: true,
    getTranscriber: () => transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => ({ ownerKey: "mail:1", text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => commits.push(text),
    onStateChange: () => {},
  });

  await controller.start();
  await controller.stop();
  expect(controller.currentState.phase).toBe("error");
  expect(controller.hasRecordingToRetry).toBe(true);
  expect(deleted).toEqual([]);

  await controller.start();
  expect(recorder.record).toHaveBeenCalledOnce();
  expect(upload).toHaveBeenCalledTimes(2);
  expect(commits).toEqual(["recovered transcript"]);
  expect(deleted).toEqual(["file:///env-draft.m4a"]);
});
