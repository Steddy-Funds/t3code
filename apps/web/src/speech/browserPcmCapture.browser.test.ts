import { expect, it, vi } from "vite-plus/test";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";

it("records from the chosen microphone, cancels an unanswered prompt, and stops a late stream", async () => {
  let grantPermission!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grantPermission = resolve;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(permission);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const rejected = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync(abort.signal).catch(rejected);
  await vi.waitFor(() =>
    expect(microphone).toHaveBeenCalledExactlyOnceWith({
      audio: { deviceId: { exact: "blue-yeti" } },
    }),
  );
  abort.abort();
  const stop = vi.fn();
  try {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(abort.signal.reason));
  } finally {
    grantPermission({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await preparing;
  }
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("falls back to the system default when the saved microphone is gone, and reports other failures", async () => {
  const media = {} as MediaStream;
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"))
    .mockResolvedValueOnce(media);
  await expect(requestMicrophone("blue-yeti")).resolves.toBe(media);
  expect(microphone).toHaveBeenLastCalledWith({ audio: true });

  const denied = new DOMException("denied", "NotAllowedError");
  microphone.mockRejectedValueOnce(denied);
  await expect(requestMicrophone("blue-yeti")).rejects.toBe(denied);
  expect(microphone).toHaveBeenCalledTimes(3);
});

it("uses the last prepared destination when retrying after initial preparation and batch transcription both fail", async () => {
  let prepareCalls = 0;
  let transcribeCalls = 0;
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "default",
      keepAudioForRetry: () => true,
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => {
      prepareCalls += 1;
      if (prepareCalls === 1) throw new Error("initial status offline");
      return {
        locale: "en",
        transcribe: async () => {
          transcribeCalls += 1;
          if (transcribeCalls === 1) throw new Error("batch upload failed");
          return "Recovered on second retry";
        },
      };
    },
  );
  const abort = new AbortController();
  const prepared = await capture.transcriber.prepare({ signal: abort.signal });
  await Promise.resolve();

  await expect(
    prepared.transcribe("blob:recording", { signal: new AbortController().signal }),
  ).rejects.toThrow("batch upload failed");

  await expect(
    prepared.transcribe("blob:recording", { signal: new AbortController().signal }),
  ).resolves.toBe("Recovered on second retry");
  expect(prepareCalls).toBe(2);
  expect(transcribeCalls).toBe(2);
});
