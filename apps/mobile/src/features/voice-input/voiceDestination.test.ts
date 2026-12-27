import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import {
  VoiceInputController,
  resetVoiceInputGlobalsForTests,
} from "../../../../../packages/client-runtime/src/voice-input/controller";
import { appAtomRegistry } from "../../state/atom-registry";
import { transcribeFireAudio } from "../fire-and-forget/fireTranscriber";
import { chooseVoiceDestination, voiceGrantAtom, voiceRouteAtom } from "./voiceDestination";
import { readVoiceGrant } from "./voiceGrantStorage";

type MockPresentation = {
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly environment: {
      readonly capabilities: {
        readonly voiceTranscription: boolean;
        readonly cloudVoiceTranscription: boolean;
      };
    };
  };
};
type MockPrepared = Option.Option<{
  readonly environmentId: string;
  readonly httpBaseUrl: string;
  readonly httpAuthorization: { readonly _tag: "Bearer"; readonly token: string };
}>;

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(async () => null),
  write: vi.fn(),
  markerRead: vi.fn<() => string>(),
  markerWrite: vi.fn<(id: string) => void>(),
  probe: vi.fn(),
  decode: vi.fn<(uri: string) => Promise<Uint8Array>>(async () => new Uint8Array([0, 0])),
  fetch: vi.fn<typeof fetch>(),
  presentationAtoms: new Map<string, Atom.Writable<MockPresentation>>(),
  preparedAtoms: new Map<string, Atom.Writable<MockPrepared>>(),
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ decodeRecording: (uri: string) => mocks.decode(uri) }),
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-file-system", () => ({
  Paths: { document: "file:///app/" },
  File: class {
    textSync = mocks.markerRead;
    writeSync = mocks.markerWrite;
    write(id: string) {
      return Promise.resolve().then(() => mocks.markerWrite(id));
    }
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: mocks.read,
  setItem: mocks.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("../../lib/uuid", () => {
  let nextGrant = 0;
  return { uuidv4: () => `test-grant-${++nextGrant}` };
});
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));
vi.mock("../../connection/runtime", async () => ({
  connectionAtomRuntime: Atom.runtime((await import("effect/http")).FetchHttpClient.layer),
}));
vi.mock("../../state/workspace", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make([{ environmentId: "fallback", connectionState: "connected" }]),
  },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: Atom.family((id: string) => {
      mocks.probe(id);
      const existing = mocks.presentationAtoms.get(id);
      if (existing) return existing;
      const created = Atom.make<MockPresentation>({
        connection: { phase: id === "offline" ? "offline" : "connected" },
        serverConfig: {
          environment: {
            capabilities: { voiceTranscription: true, cloudVoiceTranscription: true },
          },
        },
      });
      mocks.presentationAtoms.set(id, created);
      return created;
    }),
  },
}));
vi.mock("../../state/session", async () => {
  const OptionMod = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family((environmentId: string) => {
        const existing = mocks.preparedAtoms.get(environmentId);
        if (existing) return existing;
        const created = Atom.make<MockPrepared>(
          OptionMod.some({
            environmentId,
            httpBaseUrl: `https://${environmentId}.test`,
            httpAuthorization: { _tag: "Bearer" as const, token: "fixture" },
          }),
        );
        mocks.preparedAtoms.set(environmentId, created);
        return created;
      }),
      sessionStateAtom: Atom.family((_id: string) => Atom.make(true)),
    },
    sessionHasScope: () => true,
  };
});

it.each(["secure store", "marker"])(
  "revokes across restarts when writing the %s fails",
  async (failedStore) => {
    let saved: string | null = null;
    let marker = "";
    mocks.read.mockImplementation(async () => saved);
    mocks.write.mockImplementation((_key: string, value: string) => {
      saved = value;
    });
    mocks.markerRead.mockImplementation(() => marker);
    mocks.markerWrite.mockImplementation((id) => {
      marker = id;
    });
    const host = EnvironmentId.make("my-server");
    try {
      chooseVoiceDestination(host);
      expect(marker).toBe(appAtomRegistry.get(voiceGrantAtom)?.id);
      expect((await readVoiceGrant())?.destination.environmentId).toBe(host);
      mocks.markerRead.mockReturnValueOnce("");
      expect(await readVoiceGrant()).toBeNull();
      const old = { saved, marker };
      const failedWrite = failedStore === "secure store" ? mocks.write : mocks.markerWrite;
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      chooseVoiceDestination(null);
      expect(failedStore === "secure store" ? saved : marker).toBe(
        failedStore === "secure store" ? old.saved : old.marker,
      );
      expect(await readVoiceGrant()).toBeNull();
      chooseVoiceDestination(host);
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      expect(() => chooseVoiceDestination(EnvironmentId.make("other-host"))).toThrow();
      expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
      expect(await readVoiceGrant()).toBeNull();
    } finally {
      mocks.read.mockReset();
      mocks.write.mockReset();
      mocks.markerRead.mockReset();
      mocks.markerWrite.mockReset();
      appAtomRegistry.reset();
    }
  },
);

it("keeps local as the default and never reuses consent for an offline or reselected host", async () => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  try {
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    expect(mocks.probe).not.toHaveBeenCalled();
    chooseVoiceDestination(EnvironmentId.make("offline"));
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    const host = EnvironmentId.make("my-server");
    chooseVoiceDestination(host);
    const first = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    expect(first).toBeTruthy();
    chooseVoiceDestination(null);
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host);
    const current = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    await expect(first!.prepare({ signal: new AbortController().signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.fetch
      .mockResolvedValueOnce(
        Response.json({
          supported: true,
          state: "ready",
          modelId: "fixture",
          model: "Fixture",
          size: 1,
          supportsStreaming: false,
          supportsTranslation: false,
          acceleration: "cpu",
          modelUnloadTimeout: "never",
          gpuDevices: [],
          benchmarkTier: "cpu",
        }),
      )
      .mockResolvedValueOnce(Response.json({ text: "hello" }));
    const options = { signal: new AbortController().signal };
    const recording = await current!.prepare(options);
    await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("hello");
    expect(mocks.fetch.mock.calls.map(([url, init]) => [String(url), init?.redirect])).toEqual([
      ["https://my-server.test/api/voice/status", "error"],
      ["https://my-server.test/api/voice/transcribe", "error"],
    ]);
    chooseVoiceDestination(host, "openai");
    const cloud = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: false, xai: true }));
    const missingKey = await cloud.prepare(options);
    await expect(missingKey.start?.("file:///voice.m4a", options)).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Add your OpenAI API key"),
    });
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: true, xai: true }));
    const recorded = await cloud.prepare(options);
    chooseVoiceDestination(host, "xai");
    await expect(recorded.transcribe("file:///voice.m4a", options)).rejects.toThrow(
      "Your transcription choice changed.",
    );
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true }))
      .mockResolvedValueOnce(Response.json({ text: "cloud" }));
    const next = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(next.transcribe("file:///voice.m4a", options)).resolves.toBe("cloud");
    mocks.fetch.mockResolvedValueOnce(
      Response.json(
        {
          _tag: "CloudSpeechError",
          provider: "xai",
          reason: "rejected-key",
        },
        { status: 422 },
      ),
    );
    await expect(next.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
      _tag: "VoiceTranscriptionError",
      code: "transcription-failed",
      message: expect.stringContaining("rejected this API key"),
    });
    expect(mocks.fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/xai/transcribe",
      "/api/voice/cloud/xai/transcribe",
    ]);
    // OpenRouter without a model is no destination; with one, the exact id travels with the audio.
    chooseVoiceDestination(host, "openrouter");
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host, "openrouter", "acme/transcribe-1");
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true, openrouter: true }))
      .mockResolvedValueOnce(Response.json({ text: "routed" }));
    const routed = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(routed.transcribe("file:///voice.m4a", options)).resolves.toBe("routed");
    const upload = new URL(String(mocks.fetch.mock.lastCall![0]));
    expect(upload.pathname).toBe("/api/voice/cloud/openrouter/transcribe");
    expect(upload.searchParams.get("model")).toBe("acme/transcribe-1");
    const failWrite = () => {
      throw new Error("Device storage is unavailable");
    };
    mocks.markerWrite.mockImplementationOnce(failWrite);
    mocks.write.mockImplementationOnce(failWrite);
    expect(() => chooseVoiceDestination(null)).toThrow("Device storage is unavailable");
    expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
    await expect(current!.prepare(options)).rejects.toThrow("Your transcription choice changed.");
  } finally {
    unmount();
    appAtomRegistry.reset();
  }
});

it.each([
  ["saved", "chosen.test"],
  ["unreadable", "fallback.test"],
])(
  "waits for the Voice choice on launch before transcribing a queued note (%s)",
  async (choice, host) => {
    const started = Promise.withResolvers<void>();
    const stored = Promise.withResolvers<string | null>();
    mocks.read.mockImplementationOnce(() => {
      started.resolve();
      return stored.promise;
    });
    mocks.markerRead.mockReturnValueOnce("choice");
    mocks.fetch
      .mockReset()
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true }))
      .mockResolvedValueOnce(Response.json({ text: "Note" }));
    const transcription = transcribeFireAudio("file:///note.m4a", EnvironmentId.make("fallback"));
    try {
      await started.promise;
      expect(mocks.fetch).not.toHaveBeenCalled();
      if (choice === "saved") {
        stored.resolve(
          JSON.stringify({
            id: "choice",
            destination: { kind: "cloud", environmentId: "chosen", provider: "openai" },
          }),
        );
      } else {
        stored.reject(new Error("Storage unavailable"));
      }
      await expect(transcription).resolves.toEqual({ text: "Note", modelLabel: "cloud:openai" });
      expect(mocks.fetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
        host,
        host,
      ]);
    } finally {
      stored.resolve(null);
      await transcription.catch(() => {});
      mocks.read.mockReset();
      mocks.markerRead.mockReset();
      mocks.fetch.mockReset();
      mocks.probe.mockClear();
      appAtomRegistry.reset();
    }
  },
);

it.each(["missing key", "rejected upload"])(
  "tries another machine for a queued note without uploading twice to one provider (%s)",
  async (failure) => {
    chooseVoiceDestination(EnvironmentId.make("chosen"), "openai");
    const uploaded = failure === "rejected upload";
    mocks.fetch.mockReset().mockResolvedValueOnce(Response.json({ openai: uploaded, xai: false }));
    if (uploaded) {
      mocks.fetch.mockResolvedValueOnce(
        Response.json(
          { _tag: "CloudSpeechError", provider: "openai", reason: "rejected-key" },
          { status: 422 },
        ),
      );
    }
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true }))
      .mockResolvedValueOnce(Response.json({ text: "Note" }));
    try {
      const provider = uploaded ? "xai" : "openai";
      await expect(
        transcribeFireAudio("file:///note.m4a", EnvironmentId.make("fallback")),
      ).resolves.toEqual({ text: "Note", modelLabel: `cloud:${provider}` });
      expect(
        mocks.fetch.mock.calls.flatMap(([url, options]) =>
          options?.method === "POST" ? [String(url)] : [],
        ),
      ).toEqual([
        ...(uploaded ? ["https://chosen.test/api/voice/cloud/openai/transcribe"] : []),
        `https://fallback.test/api/voice/cloud/${provider}/transcribe`,
      ]);
    } finally {
      mocks.fetch.mockReset();
      mocks.probe.mockClear();
      appAtomRegistry.reset();
    }
  },
);

it("cancels a queued transcription when the Voice choice changes instead of uploading elsewhere", async () => {
  chooseVoiceDestination(EnvironmentId.make("chosen"), "openai");
  mocks.fetch.mockReset().mockImplementationOnce(async () => {
    chooseVoiceDestination(null);
    return Response.json({ openai: true, xai: true });
  });
  try {
    await expect(
      transcribeFireAudio("file:///note.m4a", EnvironmentId.make("fallback")),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0]?.[1]?.method).toBe("GET");
  } finally {
    mocks.fetch.mockReset();
    mocks.probe.mockClear();
    appAtomRegistry.reset();
  }
});

it("keeps a recording waiting on disconnect and retries on its own machine once reconnected", async () => {
  resetVoiceInputGlobalsForTests();
  const host = EnvironmentId.make("reconnect-host");
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  const grantChanges = vi.fn();
  const unsubGrant = appAtomRegistry.subscribe(voiceGrantAtom, grantChanges);
  try {
    chooseVoiceDestination(host);
    grantChanges.mockClear();

    mocks.fetch
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({
          supported: true,
          state: "ready",
          modelId: "fixture",
          model: "Fixture",
          size: 1,
          supportsStreaming: false,
          supportsTranslation: false,
          acceleration: "cpu",
          modelUnloadTimeout: "never",
          gpuDevices: [],
          benchmarkTier: "cpu",
        }),
      )
      .mockResolvedValueOnce(Response.json({ text: "reconnected words" }));

    const commits: string[] = [];
    const deleted: string[] = [];
    const record = vi.fn();
    const controller = new VoiceInputController({
      recorder: {
        uri: "file:///disconnect-retry.m4a",
        prepareToRecordAsync: async () => {},
        record,
        stop: async () => {},
      },
      retryFailedRecording: true,
      getTranscriber: () => appAtomRegistry.get(voiceRouteAtom)?.transcriber ?? null,
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => {},
      releaseRecording: async () => {},
      deleteRecording: (uri) => deleted.push(uri),
      readDraft: () => ({ ownerKey: "mail:reconnect", text: "", selection: { start: 0, end: 0 } }),
      commitDraft: (text) => commits.push(text),
      onStateChange: () => {},
    });

    await controller.start();
    const presentationAtom = mocks.presentationAtoms.get(host)!;
    const preparedAtom = mocks.preparedAtoms.get(host)!;
    appAtomRegistry.set(presentationAtom, {
      connection: { phase: "offline" },
      serverConfig: {
        environment: { capabilities: { voiceTranscription: true, cloudVoiceTranscription: true } },
      },
    });
    expect(grantChanges).not.toHaveBeenCalled();
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });

    await controller.stop();
    expect(controller.currentState).toMatchObject({
      phase: "error",
      errorCode: "transcription-failed",
      error: "Lost the connection to the transcription machine. Retry when it reconnects.",
    });
    expect(controller.hasRecordingToRetry).toBe(true);
    expect(deleted).toEqual([]);

    appAtomRegistry.set(
      preparedAtom,
      Option.some({
        environmentId: host,
        httpBaseUrl: "https://reconnect-host.test",
        httpAuthorization: { _tag: "Bearer", token: "fresh-token" },
      }),
    );
    appAtomRegistry.set(presentationAtom, {
      connection: { phase: "connected" },
      serverConfig: {
        environment: { capabilities: { voiceTranscription: true, cloudVoiceTranscription: true } },
      },
    });
    expect(grantChanges).not.toHaveBeenCalled();

    await controller.start();
    expect(record).toHaveBeenCalledOnce();
    expect(commits).toEqual(["reconnected words"]);
    expect(deleted).toEqual(["file:///disconnect-retry.m4a"]);
    expect(mocks.fetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
      "reconnect-host.test",
      "reconnect-host.test",
    ]);
  } finally {
    unsubGrant();
    unmount();
    mocks.fetch.mockReset();
    mocks.probe.mockClear();
    mocks.presentationAtoms.clear();
    mocks.preparedAtoms.clear();
    appAtomRegistry.reset();
  }
});

it("turns a native audio decode failure into a readable error and stops trying remote machines", async () => {
  mocks.decode.mockRejectedValueOnce(
    new Error("The operation couldn’t be completed. (OSStatus error 1685348671.)"),
  );
  mocks.fetch.mockReset().mockResolvedValue(Response.json({ openai: true, xai: true }));
  try {
    await expect(
      transcribeFireAudio("file:///corrupt.m4a", EnvironmentId.make("fallback")),
    ).rejects.toMatchObject({
      code: "transcription-failed",
      message: "This recording couldn’t be read. Try recording again.",
    });
    expect(mocks.decode).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  } finally {
    mocks.decode.mockReset().mockImplementation(async () => new Uint8Array([0, 0]));
    mocks.fetch.mockReset();
    mocks.probe.mockClear();
    appAtomRegistry.reset();
  }
});
