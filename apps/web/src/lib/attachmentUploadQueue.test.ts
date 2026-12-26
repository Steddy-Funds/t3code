import { sha256Hex } from "@t3tools/shared/signedText";
import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Atom, AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";

import {
  composerFileNeedsReattach,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../composerDraftStore";

const mocks = vi.hoisted(() => ({
  checkHttpOrigin: Symbol("check-http-origin"),
  connectionStateAtom: vi.fn(),
  createAssetUrl: vi.fn(),
  createUploadUrl: Symbol("create-upload-url"),
  executeAtomQuery: vi.fn(),
  removeUpload: Symbol("remove-upload"),
  runAtomCommand: vi.fn(),
  readEnvironmentScope: vi.fn(),
  readPreparedConnection: vi.fn(),
  serverConfigAtom: vi.fn(),
  // Verification and minting run as Effects; tests steer them with the settled results above.
  settledEffect: (
    Effect: typeof import("effect/Effect"),
    settle: () => Promise<{
      readonly _tag: string;
      readonly value?: unknown;
      readonly error?: object;
    }>,
  ) =>
    Effect.promise(settle).pipe(
      Effect.flatMap((result) =>
        result._tag === "Success" ? Effect.succeed(result.value) : Effect.fail(result.error),
      ),
    ),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const Effect = await import("effect/Effect");
  return {
    executeAtomQuery: mocks.executeAtomQuery,
    awaitAtomResult: (...args: ReadonlyArray<unknown>) =>
      mocks.settledEffect(Effect, () => mocks.executeAtomQuery(...args)),
    runAtomCommand: mocks.runAtomCommand,
    squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
  };
});

vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    stateAtom: mocks.connectionStateAtom,
    checkHttpOrigin: mocks.checkHttpOrigin,
  },
}));

vi.mock("../state/assets", () => ({
  assetEnvironment: { createUrl: mocks.createAssetUrl },
}));

vi.mock("../state/server", () => ({
  serverEnvironment: { configValueAtom: mocks.serverConfigAtom },
}));

vi.mock("../state/attachments", async () => {
  const Effect = await import("effect/Effect");
  return {
    attachmentEnvironment: {
      createUploadUrl: {
        run: (registry: unknown, input: unknown) =>
          mocks.settledEffect(Effect, () =>
            mocks.runAtomCommand(registry, mocks.createUploadUrl, input),
          ),
      },
      remove: mocks.removeUpload,
    },
  };
});

vi.mock("../state/session", () => ({
  readEnvironmentScope: mocks.readEnvironmentScope,
  readPreparedConnection: mocks.readPreparedConnection,
}));

import {
  computeComposerAttachmentHashes,
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "./attachmentUploadQueue";

type ProgressListener = (event: {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}) => void;

class TestXmlHttpRequest {
  static requests: TestXmlHttpRequest[] = [];

  status = 0;
  timeout = 0;
  method: string | null = null;
  url: string | null = null;
  readonly headers = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  progressListener: ProgressListener | null = null;

  readonly upload = {
    addEventListener: (_event: string, listener: ProgressListener) => {
      this.progressListener = listener;
    },
  };

  constructor() {
    TestXmlHttpRequest.requests.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  addEventListener(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  send(): void {}

  abort(): void {
    this.listeners.get("abort")?.();
  }

  progress(loaded: number, total: number): void {
    this.progressListener?.({ lengthComputable: true, loaded, total });
  }

  complete(status = 204): void {
    this.status = status;
    this.listeners.get("load")?.();
  }

  fail(): void {
    this.listeners.get("error")?.();
  }
}

const firstEnvironment = EnvironmentId.make("environment-1");
const secondEnvironment = EnvironmentId.make("environment-2");

function makeImage(id: string): ComposerImageAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.pdf`, {
    type: "application/pdf",
  });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

const connectionStates = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(AsyncResult.success({ phase: "connected" })),
);

const serverConfigs = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<{
    readonly environment: { readonly capabilities: { readonly signedMessages?: boolean } };
  } | null>(null).pipe(Atom.keepAlive),
);

function setConnected(environmentId: EnvironmentId, connected: boolean) {
  appAtomRegistry.set(
    connectionStates(environmentId),
    AsyncResult.success({ phase: connected ? "connected" : "backoff" }),
  );
}

function setSignedMessages(environmentId: EnvironmentId, enabled: boolean) {
  appAtomRegistry.set(serverConfigs(environmentId), {
    environment: { capabilities: { signedMessages: enabled } },
  });
}

describe("attachmentUploadQueue", () => {
  beforeEach(() => {
    mocks.connectionStateAtom.mockImplementation(connectionStates);
    mocks.serverConfigAtom.mockImplementation(serverConfigs);
    setConnected(firstEnvironment, true);
    setConnected(secondEnvironment, true);
    setSignedMessages(firstEnvironment, false);
    setSignedMessages(secondEnvironment, false);
    TestXmlHttpRequest.requests = [];
    mocks.createAssetUrl.mockReset();
    mocks.createAssetUrl.mockImplementation((target: unknown) => target);
    mocks.executeAtomQuery.mockReset();
    mocks.executeAtomQuery.mockResolvedValue({ _tag: "Success", value: {} });
    mocks.runAtomCommand.mockReset();
    mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
    mocks.readPreparedConnection.mockReset();
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://environment.test/" });
    mocks.runAtomCommand.mockImplementation(
      async (
        _registry: unknown,
        command: unknown,
        target: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly name?: string };
        },
      ) => {
        if (command === mocks.createUploadUrl) {
          const attachmentId = `pending-${target.environmentId}-${target.input.name}`;
          return {
            _tag: "Success",
            value: {
              attachmentId,
              relativeUrl: `/api/attachments/upload/${attachmentId}`,
              expiresAt: 1,
            },
          };
        }
        return { _tag: "Success", value: undefined };
      },
    );
    vi.stubGlobal("XMLHttpRequest", TestXmlHttpRequest);
  });

  afterEach(() => {
    for (const imageId of Object.keys(useAttachmentUploadStore.getState().uploadsByImageId)) {
      releaseAttachmentUpload(imageId);
    }
    vi.unstubAllGlobals();
  });

  it("uses the upload id for each model, not the draft file id", async () => {
    const source = makeFile("draft");
    const upload = { ...source, id: "upload" };
    const hashes = await computeComposerAttachmentHashes([upload], [source], firstEnvironment);
    expect(hashes).toEqual({ upload: sha256Hex(new Uint8Array([1, 2, 3])) });
  });

  it("refuses restored draft signing when server returns tampered bytes or digest is missing (A5)", async () => {
    const file = makeFile("tampered");
    const originalHash = sha256Hex(new Uint8Array([1, 2, 3]));
    const upload = {
      type: "file" as const,
      id: "uploaded",
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: 3,
    };
    mocks.executeAtomQuery.mockResolvedValue({
      _tag: "Success",
      value: { relativeUrl: "/assets/test" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([9, 9, 9]))),
    );
    expect(
      await computeComposerAttachmentHashes(
        [upload],
        [{ ...file, file: null, uploadedSha256: originalHash }],
        firstEnvironment,
      ),
    ).toEqual({});
    expect(
      await computeComposerAttachmentHashes([upload], [{ ...file, file: null }], firstEnvironment),
    ).toEqual({});
    expect(
      await computeComposerAttachmentHashes([upload], [], firstEnvironment, {
        uploaded: originalHash,
      }),
    ).toEqual({});

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
    expect(
      await computeComposerAttachmentHashes(
        [upload],
        [{ ...file, file: null, uploadedSha256: originalHash }],
        firstEnvironment,
      ),
    ).toEqual({ uploaded: originalHash });
  });

  it.each(["queued edit", "restored draft"])(
    "hashes the visible attachment after restart: %s",
    async (kind) => {
      const file = makeFile("lost");
      const upload = {
        type: "file" as const,
        id: "uploaded",
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: 3,
      };
      const bytes = new Uint8Array([3, 2, 1]);
      const sources =
        kind === "queued edit" ? [] : [{ ...file, file: null, uploadedSha256: sha256Hex(bytes) }];
      mocks.executeAtomQuery.mockResolvedValue({
        _tag: "Success",
        value: { relativeUrl: "/assets/test" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(bytes)),
      );
      expect(await computeComposerAttachmentHashes([upload], sources, firstEnvironment)).toEqual({
        uploaded: sha256Hex(bytes),
      });
      expect(mocks.createAssetUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: firstEnvironment,
          input: { resource: expect.objectContaining({ attachmentId: "uploaded" }) },
        }),
      );
    },
  );

  it("reuploads an expired image while retaining other ready images", async () => {
    const images = [makeImage("first"), makeImage("second")].map((image) => ({
      ...image,
      name: "image.png",
    }));
    let minted = 0;
    mocks.runAtomCommand.mockImplementation(async (_registry, command) => {
      if (command !== mocks.createUploadUrl) return { _tag: "Success", value: undefined };
      const attachmentId = `pending-test-${++minted}`;
      return {
        _tag: "Success",
        value: {
          attachmentId,
          relativeUrl: `/api/attachments/upload/${attachmentId}`,
          expiresAt: 1,
        },
      };
    });
    for (const image of images) startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const initial = awaitAttachmentUploads(images.map((image) => image.id));
    TestXmlHttpRequest.requests.forEach((request) => request.complete());
    await initial;
    mocks.executeAtomQuery.mockImplementation(
      async (_registry, target: { input: { resource: { attachmentId: string } } }) =>
        target.input.resource.attachmentId === "pending-test-1"
          ? { _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } }
          : { _tag: "Success", value: {} },
    );
    const refreshing = refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images });
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    TestXmlHttpRequest.requests[2]!.complete();
    await refreshing;
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images })?.map((image) => image.id),
    ).toEqual(["pending-test-3", "pending-test-2"]);
    expect(TestXmlHttpRequest.requests).toHaveLength(3);
  });

  it("uploads images immediately and sends attachment references", async () => {
    const image = {
      ...makeImage("image-1"),
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-08-24T11:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Tests",
      },
    };
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();

    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "https://environment.test/api/attachments/upload/pending-environment-1-image-1.png",
    );
    request.progress(1, 3);
    expect(readAttachmentUpload(image.id)).toMatchObject({ status: "uploading", progress: 1 / 3 });

    const settled = awaitAttachmentUploads([image.id]);
    request.complete();
    await settled;

    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toEqual([
      {
        type: "image",
        id: "pending-environment-1-image-1.png",
        name: "image-1.png",
        mimeType: "image/png",
        sizeBytes: 3,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-08-24T11:00:00.000Z",
          appName: "Terminal",
          windowTitle: "Tests",
        },
      },
    ]);

    releaseDraftAttachments([image]);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.removeUpload,
      {
        environmentId: firstEnvironment,
        input: { attachmentId: "pending-environment-1-image-1.png" },
      },
      expect.anything(),
    );
  });

  it("persists a background completion's ids to the draft with no composer mounted", async () => {
    const draftId = DraftId.make("draft-background-upload");
    const file = makeFile("background");
    const draftStore = useComposerDraftStore.getState();
    draftStore.addFiles(draftId, [file]);
    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await Promise.resolve();

      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-background.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      expect(
        useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0]?.uploadedSha256,
      ).toBeUndefined();
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("skips hashing without the desktop identity bridge or on servers without signedMessages, and stamps asynchronously without overriding removed or replaced uploads when both are present", async () => {
    const draftId = DraftId.make("draft-gated-upload-hash");
    const store = useComposerDraftStore.getState();

    try {
      setSignedMessages(firstEnvironment, true);
      const noBridgeFile = makeFile("no-bridge");
      const noBridgeSpy = vi.spyOn(noBridgeFile.file!, "arrayBuffer");
      store.addFiles(draftId, [noBridgeFile]);
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: noBridgeFile,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const noBridgeSettled = awaitAttachmentUploads([noBridgeFile.id]);
      TestXmlHttpRequest.requests.at(-1)!.complete();
      await noBridgeSettled;
      expect(readAttachmentUpload(noBridgeFile.id)).toMatchObject({ status: "ready" });
      expect(noBridgeSpy).not.toHaveBeenCalled();
      expect(
        useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0]?.uploadedSha256,
      ).toBeUndefined();
      store.clearComposerContent(draftId);

      vi.stubGlobal("window", { desktopBridge: { identity: {} } });
      setSignedMessages(firstEnvironment, false);
      const legacyFile = makeFile("legacy-server");
      const legacySpy = vi.spyOn(legacyFile.file!, "arrayBuffer");
      store.addFiles(draftId, [legacyFile]);
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: legacyFile,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const legacySettled = awaitAttachmentUploads([legacyFile.id]);
      TestXmlHttpRequest.requests.at(-1)!.complete();
      await legacySettled;
      expect(readAttachmentUpload(legacyFile.id)).toMatchObject({ status: "ready" });
      expect(legacySpy).not.toHaveBeenCalled();
      expect(
        useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0]?.uploadedSha256,
      ).toBeUndefined();
      store.clearComposerContent(draftId);

      setSignedMessages(firstEnvironment, true);
      const signedFile = makeFile("signed-server");
      const bytes = new Uint8Array([1, 2, 3]);
      let resolveHashRead!: (value: ArrayBuffer) => void;
      const hashReadPromise = new Promise<ArrayBuffer>((resolve) => {
        resolveHashRead = resolve;
      });
      vi.spyOn(signedFile.file!, "arrayBuffer").mockReturnValue(hashReadPromise);
      store.addFiles(draftId, [signedFile]);
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: signedFile,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const signedSettled = awaitAttachmentUploads([signedFile.id]);
      TestXmlHttpRequest.requests.at(-1)!.complete();
      await signedSettled;
      expect(readAttachmentUpload(signedFile.id)).toMatchObject({ status: "ready" });
      expect(
        useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0]?.uploadedSha256,
      ).toBeUndefined();

      resolveHashRead(bytes.buffer.slice(0));
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0]?.uploadedSha256,
        ).toBe(sha256Hex(bytes)),
      );
      store.clearComposerContent(draftId);

      const removedFile = makeFile("removed-while-hashing");
      let resolveRemovedRead!: (value: ArrayBuffer) => void;
      vi.spyOn(removedFile.file!, "arrayBuffer").mockReturnValue(
        new Promise<ArrayBuffer>((resolve) => {
          resolveRemovedRead = resolve;
        }),
      );
      store.addFiles(draftId, [removedFile]);
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: removedFile,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const removedSettled = awaitAttachmentUploads([removedFile.id]);
      TestXmlHttpRequest.requests.at(-1)!.complete();
      await removedSettled;

      releaseDraftAttachments([removedFile]);
      store.removeFile(draftId, removedFile.id);
      resolveRemovedRead(bytes.buffer.slice(0));
      await Promise.resolve();
      await Promise.resolve();
      expect(readAttachmentUpload(removedFile.id)).toBeUndefined();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files ?? []).toEqual([]);

      const replacedFile = makeFile("replaced-while-hashing");
      let resolveFirstRead!: (value: ArrayBuffer) => void;
      const replaceSpy = vi.spyOn(replacedFile.file!, "arrayBuffer");
      replaceSpy.mockReturnValueOnce(
        new Promise<ArrayBuffer>((resolve) => {
          resolveFirstRead = resolve;
        }),
      );
      const secondBytes = new Uint8Array([4, 5, 6]);
      replaceSpy.mockResolvedValueOnce(secondBytes.buffer.slice(0));
      let uploadCount = 0;
      mocks.runAtomCommand.mockImplementation(async (_registry, command) => {
        if (command !== mocks.createUploadUrl) return { _tag: "Success", value: undefined };
        const attachmentId = `pending-replaced-${++uploadCount}`;
        return {
          _tag: "Success",
          value: {
            attachmentId,
            relativeUrl: `/api/attachments/upload/${attachmentId}`,
            expiresAt: 1,
          },
        };
      });
      const beforeFirstXhr = TestXmlHttpRequest.requests.length;
      store.addFiles(draftId, [replacedFile]);
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacedFile,
        draftTarget: draftId,
      });
      await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(beforeFirstXhr + 1));
      const firstUploadSettled = awaitAttachmentUploads([replacedFile.id]);
      TestXmlHttpRequest.requests.at(-1)!.complete();
      await firstUploadSettled;

      const beforeSecondXhr = TestXmlHttpRequest.requests.length;
      releaseAttachmentUpload(replacedFile.id);
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacedFile,
        draftTarget: draftId,
        force: true,
      });
      await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(beforeSecondXhr + 1));
      const secondUploadSettled = awaitAttachmentUploads([replacedFile.id]);
      TestXmlHttpRequest.requests.at(-1)!.complete();
      await secondUploadSettled;
      expect(readAttachmentUpload(replacedFile.id)).toEqual({
        status: "ready",
        environmentId: firstEnvironment,
        attachmentId: "pending-replaced-2",
      });
      expect(replaceSpy).toHaveBeenCalledTimes(2);

      await vi.waitFor(() =>
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0]?.uploadedSha256,
        ).toBe(sha256Hex(secondBytes)),
      );
      resolveFirstRead(bytes.buffer.slice(0));
      await Promise.resolve();
      await Promise.resolve();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: replacedFile.id,
          uploadedAttachmentId: "pending-replaced-2",
          uploadedSha256: sha256Hex(secondBytes),
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("turns an expired persisted file into a marker that a re-pick can replace", async () => {
    const draftId = DraftId.make("draft-expired-upload");
    const file: ComposerFileAttachment = {
      ...makeFile("expired"),
      file: null,
      uploadedAttachmentId: "pending-expired-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: { _tag: "AssetAttachmentNotFoundError" },
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      const marker = useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0];
      expect(readAttachmentUpload(file.id)).toBeUndefined();
      expect(marker?.uploadedAttachmentId).toBeUndefined();
      expect(marker?.uploadEnvironmentId).toBeUndefined();
      expect(marker && composerFileNeedsReattach(marker)).toBe(true);

      const replacementBytes = new File([new Uint8Array([1, 2, 3])], file.name, {
        type: file.mimeType,
      });
      const replacement: ComposerFileAttachment = {
        type: "file",
        id: "expired-repicked",
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        file: replacementBytes,
      };
      useComposerDraftStore.getState().addFiles(draftId, [replacement]);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        { id: replacement.id, file: replacementBytes },
      ]);

      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacement,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const settled = awaitAttachmentUploads([replacement.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: replacement.id,
          uploadedAttachmentId: "pending-environment-1-expired.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("keeps the persisted upload when retrying after a transient verification failure", async () => {
    const draftId = DraftId.make("draft-transient-verification");
    const file: ComposerFileAttachment = {
      ...makeFile("flaky"),
      file: null,
      uploadedAttachmentId: "pending-flaky-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: new Error("socket closed"),
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);
      expect(readAttachmentUpload(file.id)).toMatchObject({
        status: "failed",
        reason: "Uploaded file could not be verified. Retry when the server reconnects.",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);

      retryAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      expect(readAttachmentUpload(file.id)).toEqual({
        status: "ready",
        environmentId: firstEnvironment,
        attachmentId: "pending-flaky-pdf",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("does not let stalled uploads block another environment", async () => {
    const images = ["image-a", "image-b", "image-c", "image-d"].map(makeImage);
    for (const image of images) {
      startAttachmentUpload({ environmentId: firstEnvironment, image });
    }
    const otherEnvironmentImage = makeImage("image-other");
    startAttachmentUpload({ environmentId: secondEnvironment, image: otherEnvironmentImage });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(4);
    const otherRequest = TestXmlHttpRequest.requests.find((request) =>
      request.url?.includes("environment-2"),
    );
    expect(otherRequest).toBeDefined();

    for (const request of TestXmlHttpRequest.requests) {
      request.complete();
    }
    await Promise.all([
      ...images.slice(0, 3).map((image) => awaitAttachmentUploads([image.id])),
      awaitAttachmentUploads([otherEnvironmentImage.id]),
    ]);
    await Promise.resolve();
    TestXmlHttpRequest.requests[4]!.complete();
    await awaitAttachmentUploads([images[3]!.id]);
  });

  it("checks the HTTP origin on transport error and auto-retries after route failover, not on HTTP status rejection", async () => {
    const image = makeImage("image-stale-dns");
    const statusImage = makeImage("image-http-500");

    startAttachmentUpload({ environmentId: firstEnvironment, image: statusImage });
    await Promise.resolve();
    const statusSettled = awaitAttachmentUploads([statusImage.id]);
    TestXmlHttpRequest.requests[0]!.complete(500);
    await statusSettled;
    expect(mocks.runAtomCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      expect.anything(),
      expect.anything(),
    );
    releaseAttachmentUpload(statusImage.id);

    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const failedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[1]!.fail();
    await failedSettled;

    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "failed",
      environmentId: firstEnvironment,
    });
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      firstEnvironment,
      { reportFailure: false, reportDefect: false },
    );

    // Simulates supervisor switching to a working route (connected -> connecting -> connected).
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://renamed.test/" });
    setConnected(firstEnvironment, false);
    setConnected(firstEnvironment, true);
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    expect(TestXmlHttpRequest.requests[2]!.url).toContain("https://renamed.test/");
    const retriedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[2]!.complete();
    await retriedSettled;
    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "ready",
      environmentId: firstEnvironment,
    });
  });
});
