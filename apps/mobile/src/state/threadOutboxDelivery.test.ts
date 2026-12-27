import {
  acknowledgedThreadMessagesAtom,
  pruneCaughtUpAcknowledgedThreadMessages,
} from "./acknowledged-thread-messages";
import * as Effect from "effect/Effect";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { canonicalAnswerSha256 } from "@t3tools/shared/signedText";
import {
  mobileSigningKeys,
  mobileSigningProjectKey,
  type MobileSigningKeysState,
} from "../identity/signingKeys";
import { isComposerAttachmentFileRetained } from "../lib/composerAttachmentFiles";
import { environmentComposerContext } from "../lib/composerContext";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  canOperate: true,
  appState: "active",
  foreground: new Set<(state: string) => void>(),
  config: {
    environment: {
      capabilities: { signedMessages: true, fileAttachments: { maxUploadBytes: 1024 * 1024 } },
    },
    settings: { signedMessagesOnly: false },
    providers: [{ instanceId: "codex", driver: "codex", models: [] }],
  },
  roster: { keys: [] as Array<{ role: string; fingerprint: string; github: string[] }> },
  start:
    vi.fn<
      (target: {
        environmentId: EnvironmentId;
        input: StartThreadTurnInput;
      }) => Effect.Effect<unknown, { readonly _tag: string; readonly message?: string }>
    >(),
  delivery: null as ReturnType<typeof createThreadOutboxDelivery> | null,
  threadLinkMetadata: {} as Record<string, { readonly title: string; readonly projectId: null }>,
  threadState: null as unknown as import("effect/reactivity").Atom.Writable<{
    readonly data: import("effect/Option").Option<{
      readonly messages: ReadonlyArray<{ readonly id: string }>;
    }>;
    readonly sequence: number;
  }>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  removePersistedFile: vi.fn(async () => undefined),
  removeOutboxMessage: vi.fn(async (_message: QueuedThreadMessage) => undefined),
  prepareTurnAttachments: vi.fn<typeof import("../lib/attachmentUpload").prepareTurnAttachments>(),
  draftFile: (() => {
    let document = "";
    let writeError: Error | null = null;
    return {
      setDocument(value: unknown) {
        document = JSON.stringify(value);
      },
      setWriteError(error: Error | null) {
        writeError = error;
      },
      Directory: class {
        create() {}
      },
      File: class {
        exists = true;
        parentDirectory = null;

        create() {}

        moveSync() {}

        async text() {
          return document;
        }

        write(value: string) {
          if (writeError) {
            throw writeError;
          }
          document = value;
        }
      },
    };
  })(),
}));

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    get currentState() {
      return harness.appState;
    },
    addEventListener(_event: string, listener: (state: string) => void) {
      harness.foreground.add(listener);
      return { remove: () => harness.foreground.delete(listener) };
    },
  },
}));

vi.mock("expo-file-system", () => ({
  Directory: harness.draftFile.Directory,
  File: harness.draftFile.File,
  Paths: { document: "/documents" },
}));

vi.mock("../lib/composerImages", () => ({
  removePersistedComposerAttachmentFile: harness.removePersistedFile,
  isFileBackedComposerAttachment: (attachment: { fileUri?: string }) =>
    attachment.fileUri !== undefined,
}));

vi.mock("../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000000",
}));

vi.mock("../lib/attachmentUpload", () => ({
  prepareTurnAttachments: harness.prepareTurnAttachments,
}));
vi.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: vi.fn() }));

vi.mock("../lib/modelOptions", () => ({ isModelSelectionUnavailable: () => false }));
vi.mock("./projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) } };
});

vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([
        { environmentId: "environment-1", connectionState: "connected" },
      ]),
    },
  };
});

vi.mock("./server", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    identityEnvironment: { roster: () => Atom.make(AsyncResult.success(harness.roster)) },
    serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(harness.config)) },
    environmentServerConfigsAtom: Atom.make(new Map([["environment-1", harness.config]])),
  };
});

vi.mock("./git", () => ({ gitEnvironment: {} }));

vi.mock("./orchestration", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    orchestrationEnvironment: {
      threadLinkMetadata: () => Atom.make(() => AsyncResult.success(harness.threadLinkMetadata)),
    },
  };
});

vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  harness.threadState = Atom.make({
    data: Option.none<{ readonly messages: ReadonlyArray<{ readonly id: string }> }>(),
    sequence: 0,
  }).pipe(Atom.keepAlive);
  return {
    threadEnvironment: {
      startTurn: {
        label: "startTurn",
        run: (_registry: unknown, target: Parameters<typeof harness.start>[0]) =>
          harness.start(target),
      },
    },
    environmentThreadShells: {
      threadShellsAtom: Atom.make([
        {
          environmentId: "environment-1",
          id: "thread-1",
          projectId: "project-1",
          runtimeMode: "full-access",
          interactionMode: "default",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          latestRun: null,
        },
      ]),
    },
    environmentThreadDetails: { stateAtom: () => harness.threadState },
  };
});

vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSession: { sessionStateAtom: () => Atom.make(true) },
    readEnvironmentScope: () => harness.canOperate,
    sessionHasScope: () => harness.canOperate,
  };
});

vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editingQueuedMessageIdsAtom: Atom.make<Record<string, boolean>>({}).pipe(Atom.keepAlive),
    dispatchingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    retryingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    threadOutboxShellStatusesAtom: Atom.make(new Map([["environment-1", "live"]])),
  };
});

vi.mock("./thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("./thread-outbox-manager");
  const { appAtomRegistry } = await import("./atom-registry");
  harness.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => undefined,
      remove: (message) => harness.removeOutboxMessage(message),
    },
  });
  const manager = harness.manager;
  return {
    threadOutboxManager: manager,
    flushThreadOutbox: async () => undefined,
    confirmThreadOutboxMessageQueued: (message: never) => manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: never, expectedRevision?: number) =>
      manager.update(message, expectedRevision),
    threadOutboxRevision: (messageId: never) => manager.revisionOf(messageId),
  };
});

import * as Option from "effect/Option";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import {
  type QueuedThreadMessage,
  captureSubmissionSigning,
  encodeQueuedThreadMessage,
  decodeQueuedThreadMessage,
  threadOutboxRetryDelayMs,
} from "./thread-outbox-model";
import * as composerDrafts from "./use-composer-drafts";
import { recoverFailedThreadDraft } from "./recover-failed-thread-draft";
import { editingQueuedMessageIdsAtom, dispatchingQueuedMessageIdsAtom } from "./use-thread-outbox";
import {
  completeQueuedMessageDelivery,
  createThreadOutboxDelivery,
  prepareQueuedMessageAttachments,
  restoreRejectedQueuedMessage,
} from "./threadOutboxDelivery";

function queuedMessage(input: {
  readonly messageId: string;
  readonly text: string;
  readonly fileUri?: string;
}): QueuedThreadMessage {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make(input.messageId),
    commandId: CommandId.make(`command-${input.messageId}`),
    text: input.text,
    attachments: input.fileUri
      ? [
          {
            id: `file-${input.messageId}`,
            type: "file",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
            fileUri: input.fileUri,
          },
        ]
      : [],
    createdAt: "2026-08-24T12:00:00.000Z",
  };
}

function remainingMessages(): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(appAtomRegistry.get(harness.manager.queuedMessagesByThreadKeyAtom)).flat();
}

beforeEach(() => {
  appAtomRegistry.set(acknowledgedThreadMessagesAtom, []);
  appAtomRegistry.set(harness.threadState, { data: Option.none(), sequence: 0 });
  harness.canOperate = true;
  harness.draftFile.setDocument({ schemaVersion: 1, drafts: {} });
});

afterEach(() => {
  harness.delivery?.dispose();
  harness.delivery = null;
  vi.restoreAllMocks();
  appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(composerDrafts.composerDraftsAtom, {});
  appAtomRegistry.set(composerDrafts.composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  harness.draftFile.setWriteError(null);
  harness.removePersistedFile.mockClear();
  harness.removeOutboxMessage.mockClear();
  harness.prepareTurnAttachments.mockReset();
});

describe("thread outbox attachment preparation", () => {
  it.effect("uses the known next revision after persisting uploaded references", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-new-upload-revision",
        text: "upload this file",
        fileUri: "file:///documents/t3-composer-attachments/new.pdf",
      });
      const uploadedAttachments = message.attachments.map((attachment) =>
        attachment.type === "file"
          ? {
              ...attachment,
              uploadedAttachmentId: "pending-new-upload",
              uploadEnvironmentId: message.environmentId,
            }
          : attachment,
      );
      harness.prepareTurnAttachments.mockImplementationOnce((input) =>
        Effect.gen(function* () {
          expect(yield* input.persistUploadedReferences!(uploadedAttachments)).toBe("persisted");
          return {
            status: "ready",
            attachments: [],
            draftAttachments: uploadedAttachments,
            pendingAttachmentIds: ["pending-new-upload"],
            attachmentHashes: async () => ({}),
          } as const;
        }),
      );
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const revision = harness.manager.revisionOf(message.messageId);

      const result = yield* prepareQueuedMessageAttachments(message);

      expect(result).toMatchObject({
        status: "ready",
        persistedMessage: { attachments: uploadedAttachments },
        deliveryRevision: revision + 1,
      });
      expect(harness.manager.revisionOf(message.messageId)).toBe(revision + 1);
    }),
  );

  it.effect("does not prepare a payload that was already replaced", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-stale-before-upload", text: "old" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const edited = { ...message, text: "new" };
      yield* Effect.promise(() => harness.manager.update(edited));

      expect(yield* prepareQueuedMessageAttachments(message)).toEqual({
        status: "abandoned",
      });
      expect(harness.prepareTurnAttachments).not.toHaveBeenCalled();
      expect(remainingMessages()).toEqual([edited]);
    }),
  );
});

describe("thread outbox drain delivery cleanup", () => {
  it.effect(
    "drops an acknowledged row once the open thread catches up, so a reload cannot resurrect it",
    () =>
      Effect.gen(function* () {
        const message = queuedMessage({ messageId: "paged-out-later", text: "Delivered" });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        yield* completeQueuedMessageDelivery(
          message,
          harness.manager.revisionOf(message.messageId),
          7,
        );

        pruneCaughtUpAcknowledgedThreadMessages(
          scopedThreadKey(message.environmentId, message.threadId),
          {
            sequence: 6,
            messages: [],
          },
        );
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([
          { ...message, sequence: 7 },
        ]);

        pruneCaughtUpAcknowledgedThreadMessages(
          scopedThreadKey(message.environmentId, message.threadId),
          {
            sequence: 7,
            messages: [],
          },
        );
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([]);
      }),
  );

  it.effect(
    "keeps an edited message and its files when delivery cleanup loses the revision race",
    () =>
      Effect.gen(function* () {
        const message = queuedMessage({
          messageId: "message-edited",
          text: "original",
          fileUri: "file:///documents/t3-composer-attachments/report.pdf",
        });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const deliveryRevision = harness.manager.revisionOf(message.messageId);
        const edited = { ...message, text: "edited while the turn delivered" };
        yield* Effect.promise(() => harness.manager.update(edited));

        expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
          "edited",
        );

        expect(remainingMessages()).toEqual([edited]);
        expect(harness.removePersistedFile).not.toHaveBeenCalled();
      }),
  );

  it.effect("removes the delivered message when no edit was accepted", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-clean", text: "hello" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const deliveryRevision = harness.manager.revisionOf(message.messageId);

      expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
        "removed",
      );

      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([message]);
    }),
  );
});

describe("thread outbox recovery rollback", () => {
  it("reopens a rejected task with setup edits and every attachment, even above the send cap", async () => {
    const message = queuedMessage({ messageId: "failed-setup", text: "Original prompt" });
    const sourceKey = `${message.environmentId}:${message.threadId}`;
    const targetKey = "new-task:restored-failed-setup";
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        queuedMessage({
          messageId: `attachment-${index}`,
          text: "",
          fileUri: `file:///file-${index}`,
        }).attachments[0]!,
    );
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [targetKey]: { text: message.text, attachments: files.slice(0, 8) },
      [sourceKey]: { text: "Please include tests", attachments: files.slice(8) },
    });
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot(targetKey)).toMatchObject({
      text: "Original prompt\n\nPlease include tests",
      attachments: files,
    });
    expect(composerDrafts.getComposerDraftSnapshot(sourceKey)).toMatchObject({
      text: "",
      attachments: [],
    });
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot(targetKey).text).toBe(
      "Original prompt\n\nPlease include tests",
    );
  });

  it.effect("restores a rejected new task as its own draft for the project", () =>
    Effect.gen(function* () {
      const message: QueuedThreadMessage = {
        ...queuedMessage({ messageId: "message-creation-restore", text: "new task text" }),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        creation: {
          projectId: ProjectId.make("project-1"),
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      };
      yield* Effect.promise(() => harness.manager.enqueue(message));

      expect(yield* restoreRejectedQueuedMessage(message, "rejected by server")).toBe("restored");

      expect(
        composerDrafts.getComposerDraftSnapshot(`new-task:restored-${message.messageId}`),
      ).toMatchObject({
        text: message.text,
        attachments: message.attachments,
        modelSelection: message.modelSelection,
        project: {
          environmentId: message.environmentId,
          projectId: message.creation!.projectId,
          createdAt: message.createdAt,
        },
      });
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)).toEqual({});
      expect(
        appAtomRegistry.get(pendingThreadCreationOutcomesAtom)[
          `${message.environmentId}:${message.threadId}`
        ],
      ).toEqual({ kind: "failed", message, reason: "rejected by server" });
    }),
  );

  it.effect("rolls a failed recovery merge back so the retry cannot duplicate the text", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-restore", text: "queued text" });
      const draftKey = `${message.environmentId}:${message.threadId}`;
      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [draftKey]: { text: "typed offline", attachments: [] },
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));

      harness.draftFile.setWriteError(new Error("disk full"));
      expect(yield* restoreRejectedQueuedMessage(message, "too large")).toBe("retry");

      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe("typed offline");
      expect(remainingMessages()).toEqual([message]);

      harness.draftFile.setWriteError(null);
      expect(yield* restoreRejectedQueuedMessage(message, "too large")).toBe("restored");

      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe(
        "typed offline\n\nqueued text",
      );
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[draftKey]?.message).toBe("too large");
    }),
  );
});

const projectId = ProjectId.make("project-1");
const fingerprint = "A".repeat(40);
const replacement = "B".repeat(40);
const signingKeys = (...fingerprints: string[]): MobileSigningKeysState => ({
  supported: true,
  biometricAvailable: false,
  keys: fingerprints.map((fingerprint) => ({
    fingerprint,
    keyId: fingerprint.slice(-16),
    person: "Ada",
    github: "ada",
    publicKey: "public",
    createdAt: "2026-08-24T12:00:00.000Z",
    requireAuthentication: false,
  })),
  defaultFingerprint: fingerprints[0] ?? null,
  projectKeyOverrides: {},
  pendingProofs: [],
});

const signedMessage = (id: string): QueuedThreadMessage => {
  const message = queuedMessage({ messageId: id, text: "Send this" });
  return {
    ...message,
    ...captureSubmissionSigning(
      { status: "signed", signingFingerprint: fingerprint },
      projectId,
      message,
      [{ id: "earlier", role: "assistant", text: "The original answer" }],
    ),
  };
};

function drainSigningDelivery(trigger?: () => void, afterStart = false) {
  const settled = Promise.withResolvers<void>();
  const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
    if (Object.keys(ids).length === 0 && (!afterStart || harness.start.mock.calls.length > 0)) {
      settled.resolve();
    }
  });
  if (trigger) trigger();
  else harness.delivery = createThreadOutboxDelivery();
  return settled.promise.finally(release);
}

function foreground() {
  harness.appState = "active";
  for (const listener of harness.foreground) listener("active");
}

describe("durable mobile signing", () => {
  beforeEach(() => {
    harness.appState = "active";
    harness.config.environment.capabilities.signedMessages = true;
    harness.config.settings.signedMessagesOnly = false;
    harness.roster.keys = [{ role: "person", github: ["Ada"], fingerprint }];
    vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(signingKeys(fingerprint));
    harness.start.mockReset().mockReturnValue(Effect.succeed({}));
    harness.prepareTurnAttachments.mockImplementation(({ attachments }) =>
      Effect.succeed({
        status: "ready" as const,
        attachments: [],
        draftAttachments: attachments,
        pendingAttachmentIds: [],
        attachmentHashes: async () => ({}),
      }),
    );
  });

  it("keeps the enqueue-time answer, project, signer and destination through compaction, transport loss and relaunch", async () => {
    const original = signedMessage("retry");
    const context = {
      version: 1 as const,
      records: [environmentComposerContext(original.environmentId, "Host")],
    };
    const message = {
      ...original,
      context,
      dispatchMode: "steer" as const,
      compactBeforeSend: true,
    };
    harness.start
      .mockReturnValueOnce(Effect.succeed({}))
      .mockReturnValueOnce(Effect.fail({ _tag: "ConnectionTransientError" }));
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(remainingMessages()).toEqual([message]);
    harness.delivery?.dispose();
    const restored = decodeQueuedThreadMessage(
      JSON.parse(JSON.stringify(encodeQueuedThreadMessage(message))),
    );
    await harness.manager.enqueue(restored);
    await drainSigningDelivery();
    expect(remainingMessages()).toEqual([]);
    const attempts = harness.start.mock.calls.map(([call]) => call);
    expect(attempts).toHaveLength(4);
    for (const attempt of attempts) {
      expect(attempt).toMatchObject({
        environmentId: message.environmentId,
        input: {
          projectId,
          signingFingerprint: fingerprint,
          threadId: message.threadId,
          createdAt: message.createdAt,
        },
      });
      expect(attempt.input.sendUnsigned).toBeUndefined();
    }
    for (const attempt of [attempts[0], attempts[2]]) {
      expect(attempt?.input).toMatchObject({
        message: { messageId: "retry:compact", text: "/compact" },
        dispatchMode: "queue",
      });
      expect(attempt?.input.answers).toBeUndefined();
    }
    for (const attempt of [attempts[1], attempts[3]]) {
      expect(attempt?.input).toMatchObject({
        message: { messageId: message.messageId, text: message.text, context },
        answers: [{ id: "earlier", sha256: canonicalAnswerSha256("The original answer") }],
        commandId: message.commandId,
        dispatchMode: "steer",
      });
      expect(await attempt?.input.attachmentHashes?.()).toEqual({});
    }
  });

  it.each(["Signing was canceled.", "Could not compute file hash for signing."])(
    "restores the draft on %s without an unsigned attempt",
    async (reason) => {
      const message = signedMessage("failed");
      const key = scopedThreadKey(message.environmentId, message.threadId);
      harness.start.mockReturnValueOnce(
        Effect.fail({ _tag: "MessageSigningFailedError", message: reason }),
      );
      await harness.manager.enqueue(message);
      await drainSigningDelivery();
      expect(harness.start).toHaveBeenCalledOnce();
      expect(harness.start.mock.calls[0]?.[0].input.signingFingerprint).toBe(fingerprint);
      expect(remainingMessages()).toEqual([]);
      expect(composerDrafts.getComposerDraftSnapshot(key).text).toBe(message.text);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[key]?.message).toBe(reason);
    },
  );

  it("retries only recovery if persisting the canceled draft fails", async () => {
    const message = signedMessage("cancel-recovery");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      harness.start.mockReturnValueOnce(
        Effect.fail({
          _tag: "MessageSigningFailedError",
          message: "Signing was canceled.",
        }),
      );
      await harness.manager.enqueue(message);
      harness.draftFile.setWriteError(new Error("disk full"));
      await drainSigningDelivery();
      expect(remainingMessages()).toEqual([message]);
      harness.draftFile.setWriteError(null);
      await drainSigningDelivery(() => vi.advanceTimersByTime(threadOutboxRetryDelayMs(1)));
      expect(harness.start).toHaveBeenCalledOnce();
      expect(remainingMessages()).toEqual([]);
      const draftKey = scopedThreadKey(message.environmentId, message.threadId);
      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe(message.text);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the extra signing hold between failed transport attempts", async () => {
    const fileUri = "file:///documents/t3-composer-attachments/retry.pdf";
    const message = {
      ...signedMessage("held"),
      attachments: queuedMessage({ messageId: "held", text: "", fileUri }).attachments,
    };
    harness.start.mockReturnValueOnce(Effect.fail({ _tag: "ConnectionTransientError" }));
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(remainingMessages()).toEqual([message]);
    expect(harness.start).toHaveBeenCalledOnce();
    expect(isComposerAttachmentFileRetained(fileUri)).toBe(false);
  });

  it("restores the draft after an inactive biometric failure without prompting again", async () => {
    const message = signedMessage("biometric-failure");
    harness.start.mockImplementationOnce(() => {
      harness.appState = "inactive";
      return Effect.fail({
        _tag: "MessageSigningFailedError",
        message: "Biometric authentication failed.",
      });
    });
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(harness.foreground.size).toBe(0);
    expect(remainingMessages()).toEqual([]);
    const draftKey = scopedThreadKey(message.environmentId, message.threadId);
    expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe(message.text);
    foreground();
    expect(harness.start).toHaveBeenCalledOnce();
  });

  it("keeps a send pending when the app backgrounds during signing", async () => {
    const message = signedMessage("background-failure");
    harness.start.mockImplementationOnce(() => {
      harness.appState = "background";
      return Effect.fail({
        _tag: "MessageSigningFailedError",
        message: "Could not sign with this key.",
      });
    });
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(remainingMessages()).toEqual([message]);
    await drainSigningDelivery(foreground);
    expect(harness.start).toHaveBeenCalledTimes(2);
    expect(remainingMessages()).toEqual([]);
  });

  it("holds a background send and then a locked Keychain failure until foreground events", async () => {
    harness.appState = "background";
    const message = signedMessage("locked");
    harness.start.mockReturnValueOnce(
      Effect.fail({
        _tag: "MessageSigningFailedError",
        message: "Unlock the device to sign this message.",
      }),
    );
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(harness.start).not.toHaveBeenCalled();
    expect(remainingMessages()).toEqual([message]);
    await drainSigningDelivery(foreground);
    expect(harness.start).toHaveBeenCalledOnce();
    expect(remainingMessages()).toEqual([message]);
    expect(harness.foreground.size).toBe(1);
    await drainSigningDelivery(foreground);
    expect(harness.start.mock.calls.map(([{ input }]) => input.signingFingerprint)).toEqual([
      fingerprint,
      fingerprint,
    ]);
    expect(remainingMessages()).toEqual([]);
    expect(harness.foreground.size).toBe(0);
  });

  it("pins a legacy entry to its project override before sending and never switches to a replacement on retry", async () => {
    const message = queuedMessage({ messageId: "override", text: "Use the project key" });
    const keys = signingKeys(replacement, fingerprint);
    vi.mocked(mobileSigningKeys.getKeysState).mockResolvedValue({
      ...keys,
      projectKeyOverrides: {
        [mobileSigningProjectKey(message.environmentId, projectId)]: fingerprint,
      },
    });
    harness.start.mockReturnValueOnce(Effect.fail({ _tag: "ConnectionTransientError" }));
    await harness.manager.enqueue(message);
    await drainSigningDelivery(undefined, true);
    expect(remainingMessages()).toEqual([
      { ...message, projectId, signingFingerprint: fingerprint },
    ]);
    harness.delivery?.dispose();
    harness.config.settings.signedMessagesOnly = true;
    vi.mocked(mobileSigningKeys.getKeysState).mockResolvedValue(signingKeys(replacement));
    await drainSigningDelivery();
    expect(harness.start).toHaveBeenCalledOnce();
    expect(harness.start.mock.calls[0]?.[0].input.signingFingerprint).toBe(fingerprint);
    expect(remainingMessages()).toEqual([]);
    expect(
      composerDrafts.getComposerDraftSnapshot(
        scopedThreadKey(message.environmentId, message.threadId),
      ).text,
    ).toBe(message.text);
  });

  it("does not treat an unreadable key index as an unsigned account", async () => {
    const message = queuedMessage({ messageId: "storage", text: "Don't send unsigned" });
    vi.mocked(mobileSigningKeys.getKeysState).mockRejectedValue(new Error("storage unavailable"));
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(harness.start).not.toHaveBeenCalled();
    expect(remainingMessages()).toEqual([]);
    const draftKey = scopedThreadKey(message.environmentId, message.threadId);
    expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe(message.text);
  });

  it("queues edited dictation with the trusted project key and the answer visible at submission", async () => {
    harness.config.settings.signedMessagesOnly = true;
    const message = queuedMessage({
      messageId: "dictation",
      text: "Edited after dictation — send this version.",
    });
    const projection = [{ id: "answer", role: "assistant", text: "The answer I saw" }];
    const signing = captureSubmissionSigning(
      { status: "signed", signingFingerprint: fingerprint },
      projectId,
      message,
      projection,
    );
    projection[0]!.text = "Edited on another client";
    await harness.manager.enqueue({ ...message, ...signing, dispatchMode: "queue" });
    await drainSigningDelivery();
    expect(harness.start.mock.calls[0]?.[0].input).toMatchObject({
      projectId,
      signingFingerprint: fingerprint,
      dispatchMode: "queue",
      message: { text: message.text, messageId: message.messageId },
      answers: [{ id: "answer", sha256: canonicalAnswerSha256("The answer I saw") }],
    });
    expect(remainingMessages()).toEqual([]);
  });

  it("stops a keyless send when the host enables strict mode during upload", async () => {
    vi.mocked(mobileSigningKeys.getKeysState).mockResolvedValue(signingKeys());
    harness.prepareTurnAttachments.mockImplementationOnce(({ attachments }) => {
      harness.config.settings.signedMessagesOnly = true;
      return Effect.succeed({
        status: "ready" as const,
        attachments: [],
        draftAttachments: attachments,
        pendingAttachmentIds: [],
        attachmentHashes: async () => ({}),
      });
    });
    await harness.manager.enqueue(queuedMessage({ messageId: "new-policy", text: "No key here" }));
    await drainSigningDelivery();
    expect(harness.start).not.toHaveBeenCalled();
    expect(remainingMessages()).toEqual([]);
  });

  it("rechecks the host roster before sending a queued strict-mode message", async () => {
    harness.config.settings.signedMessagesOnly = true;
    harness.roster.keys = [{ role: "person", github: ["someone-else"], fingerprint }];
    await harness.manager.enqueue(signedMessage("untrusted"));
    await drainSigningDelivery();
    expect(harness.start).not.toHaveBeenCalled();
    expect(remainingMessages()).toEqual([]);
  });

  it("keeps an audio-only bootstrap file until the signing callback finishes", async () => {
    const fileUri = "file:///documents/t3-composer-attachments/recording.wav";
    const audio = {
      id: "uploaded-wav",
      type: "file" as const,
      name: "recording.wav",
      mimeType: "audio/wav",
      sizeBytes: 48,
    };
    const draft = { ...audio, id: "draft", fileUri };
    const message = {
      ...signedMessage("audio"),
      threadId: ThreadId.make("new-thread"),
      text: "",
      attachments: [draft],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId,
        projectCwd: "/repo",
        workspaceMode: "local" as const,
        branch: null,
        worktreePath: null,
      },
    };
    const hash = "a".repeat(64);
    const attachmentHashes = vi.fn(async () => {
      expect(isComposerAttachmentFileRetained(fileUri)).toBe(true);
      return { [audio.id]: hash };
    });
    harness.prepareTurnAttachments.mockReturnValueOnce(
      Effect.succeed({
        status: "ready",
        attachments: [audio],
        draftAttachments: [draft],
        pendingAttachmentIds: [audio.id],
        attachmentHashes,
      }),
    );
    harness.start.mockImplementationOnce(({ input }) =>
      Effect.promise(async () => {
        expect(await input.attachmentHashes?.()).toEqual({ [audio.id]: hash });
        return {};
      }),
    );
    await harness.manager.enqueue(message);
    await drainSigningDelivery();
    expect(harness.start.mock.calls[0]?.[0].input).toMatchObject({
      projectId,
      signingFingerprint: fingerprint,
      createdAt: message.createdAt,
      answers: message.answers,
      message: { messageId: message.messageId, text: "", attachments: [audio] },
      bootstrap: { createThread: { projectId } },
    });
    expect(attachmentHashes).toHaveBeenCalledOnce();
    expect(isComposerAttachmentFileRetained(fileUri)).toBe(false);
    expect(remainingMessages()).toEqual([]);
  });

  it.each([false, true])(
    "permits legacy unsigned delivery without a local key when signing support is %s",
    async (supported) => {
      harness.config.environment.capabilities.signedMessages = supported;
      vi.mocked(mobileSigningKeys.getKeysState).mockResolvedValue(signingKeys());
      await harness.manager.enqueue(queuedMessage({ messageId: "keyless", text: "Plain message" }));
      await drainSigningDelivery();
      expect(harness.start).toHaveBeenCalledOnce();
      expect(harness.start.mock.calls[0]?.[0].input.signingFingerprint).toBeUndefined();
      expect(mobileSigningKeys.getKeysState).toHaveBeenCalledTimes(supported ? 1 : 0);
      expect(remainingMessages()).toEqual([]);
    },
  );

  it("cannot downgrade a signed submission if the host stops advertising signing", async () => {
    harness.config.environment.capabilities.signedMessages = false;
    await harness.manager.enqueue(signedMessage("unsupported"));
    await drainSigningDelivery();
    expect(harness.start).not.toHaveBeenCalled();
    expect(remainingMessages()).toEqual([]);
  });
});
