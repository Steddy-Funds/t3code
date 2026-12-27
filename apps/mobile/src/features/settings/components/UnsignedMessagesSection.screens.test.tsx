import { RegistryContext } from "@effect/atom-react";
import {
  CommandId,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type UnsignedMessageSummary,
} from "@t3tools/contracts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { v2Projection } from "../../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import {
  mobileSigningKeys,
  mobileSigningProjectKey,
  type MobileSigningKeysState,
} from "../../../identity/signingKeys";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { identityEnvironment } from "../../../state/server";
import * as signingState from "../../../state/signedMessages";
import { threadOutboxManager } from "../../../state/thread-outbox";
import {
  environmentThreads,
  environmentThreadShells,
  threadFamilies,
} from "../../../state/threads";
import { MessageStandingMark } from "../../threads/MessageStandingMark";
import { UnsignedMessagesSection } from "./UnsignedMessagesSection";

const environmentId = EnvironmentId.make("computer");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const message: UnsignedMessageSummary = {
  environmentId,
  threadId,
  threadTitle: "Release",
  messageId: MessageId.make("message"),
  text: "Review the recording",
  sentAt: "2026-01-01T00:00:00.000Z",
  creationSource: "mobile",
  attachmentCount: 1,
};
const file = { name: "sample.wav", sha256: "5".repeat(64) };
const key = {
  person: "Alex",
  github: "alex",
  fingerprint: "A".repeat(40),
  keyId: "A".repeat(16),
  publicKey: "public",
  createdAt: message.sentAt,
  requireAuthentication: false,
};
const state = {
  supported: true,
  biometricAvailable: false,
  keys: [key],
  defaultFingerprint: key.fingerprint,
  projectKeyOverrides: {},
  pendingProofs: [],
};
const roster = {
  ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  keys: [
    {
      ...key,
      github: ["alex"],
      role: "person" as const,
      pinnedAt: message.sentAt,
      manuallyPinned: true,
    },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(
  entry: "settings" | "mark",
  {
    canOperate = true,
    keyState = state,
    archived = false,
    projection = false,
    feedTime = message.sentAt,
    filtered = false,
  }: {
    canOperate?: boolean;
    keyState?: MobileSigningKeysState;
    archived?: boolean;
    projection?: boolean;
    feedTime?: string;
    filtered?: boolean;
  } = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  holds(signingState.offersSignedMessagesAtom(environmentId), true);
  holds(signingState.environmentRosterAtom(environmentId), roster);
  vi.spyOn(signingState, "useMobileSigningKeysLoadState").mockReturnValue({
    status: "ready",
    state: keyState,
  });
  const createdAt = DateTime.makeUnsafe(message.sentAt);
  const source = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      id: threadId,
      projectId,
      archivedAt: archived ? createdAt : null,
    },
    messages: [
      {
        threadId,
        id: message.messageId,
        createdAt,
        updatedAt: createdAt,
        role: "user" as const,
        createdBy: "user" as const,
        creationSource: "mobile" as const,
        text: message.text,
        attachments: [],
        streaming: false,
        nodeId: null,
        runId: null,
      },
    ],
  };
  const detail = Atom.make(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: projection ? Option.some(source) : Option.none(),
    }),
  );
  vi.spyOn(environmentThreads, "stateAtom").mockImplementation((env, id) => {
    expect([env, id]).toEqual([environmentId, threadId]);
    return detail;
  });
  const family = Atom.make(AsyncResult.success({ snapshotSequence: 1, threads: [] }));
  vi.spyOn(threadFamilies, "familyAtom").mockReturnValue(family);
  const refreshFamily = vi.spyOn(threadFamilies, "refresh").mockImplementation(() => {});
  holds(
    environmentThreadShells.threadWorkspaceAtom({ environmentId, threadId }),
    archived
      ? null
      : {
          projectId,
          worktreePath: null,
        },
  );
  const queued = MessageId.make("queued");
  holds(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
    [scopedThreadKey(environmentId, threadId)]: [
      {
        environmentId,
        threadId,
        messageId: queued,
        commandId: CommandId.make("send"),
        text: "Pending",
        attachments: [],
        createdAt: message.sentAt,
      },
    ],
  });
  vi.spyOn(identityEnvironment.getConfirmPayload, "permissionAtom").mockReturnValue(
    Atom.make(true),
  );
  vi.spyOn(identityEnvironment.confirmMessage, "permissionAtom").mockReturnValue(
    Atom.make(canOperate),
  );
  const payload = { ...message, files: [file] };
  const prepare = vi
    .spyOn(identityEnvironment.getConfirmPayload, "run")
    .mockImplementation(() => Effect.succeed(payload));
  vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(keyState);
  const sign = vi
    .spyOn(mobileSigningKeys, "signMessage")
    .mockResolvedValue({ is: "signed", armored: "proof" });
  let saved = false;
  const confirm = vi
    .spyOn(identityEnvironment.confirmMessage, "run")
    .mockImplementation((_, { input }) => {
      saved = true;
      return Effect.succeed({
        signature: {
          ...input,
          checkedAt: message.sentAt,
          fingerprint: key.fingerprint,
          verdict: { is: "valid" as const },
        },
      });
    });
  const first = Atom.make(
    AsyncResult.success({
      items: [
        ...(filtered ? [] : [{ ...message, messageId: MessageId.make("first"), text: "Recent" }]),
        { ...message, messageId: queued, text: "Pending" },
        { ...message, messageId: MessageId.make("mail-reply:1"), text: "Mail reply" },
      ],
      nextCursor: "older",
    }),
  );
  const older = Atom.make(() =>
    AsyncResult.success({ items: saved || filtered ? [] : [message], nextCursor: null }),
  );
  vi.spyOn(identityEnvironment, "unsignedMessages").mockImplementation(({ input }) =>
    input.cursor === "older" ? older : first,
  );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const press = async (label: string) => {
    const button = Array.from(container.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (node) => node.getAttribute("aria-label") === label || node.textContent?.includes(label),
    );
    expect(button, container.textContent ?? "").toBeDefined();
    await act(async () => button!.click());
  };
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        {entry === "settings" ? (
          <UnsignedMessagesSection environmentId={environmentId} />
        ) : (
          <MessageStandingMark
            environmentId={environmentId}
            roster={roster}
            createdBy="user"
            creationSource="mobile"
            createdAt={feedTime}
            backSignTarget={{ ...message, sentAt: feedTime }}
          />
        )}
      </RegistryContext>,
    ),
  );
  return {
    press,
    container,
    sign,
    confirm,
    prepare,
    refreshFamily,
    dismiss: async () => act(async () => root.render(null)),
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
    },
  };
}

it("loads older eligible messages, previews their files, and removes the confirmed row", async () => {
  await using screen = await open("settings");
  expect(screen.container.textContent).toContain("Recent");
  expect(screen.container.textContent).not.toMatch(/Pending|Mail reply|Review the recording/);
  await screen.press("Load more");
  await screen.press(message.text);
  expect(screen.container.textContent).toContain(file.name);
  expect(screen.container.textContent).toContain(file.sha256);
  expect(screen.sign).not.toHaveBeenCalled();
  await screen.press("Sign this");
  expect(screen.confirm).toHaveBeenCalledOnce();
  expect(screen.container.textContent).not.toContain(message.text);
  expect(screen.container.textContent).toContain("Recent");
});

it("signs the reviewed message from its standing mark and closes the sheet", async () => {
  await using screen = await open("mark");
  await screen.press("Not signed");
  expect(screen.container.textContent).toContain(message.text);
  expect(screen.container.textContent).toContain(file.sha256);
  await screen.press("Sign this");
  expect(screen.sign).toHaveBeenCalledOnce();
  expect(screen.confirm).toHaveBeenCalledOnce();
  expect(screen.container.textContent).not.toContain("Sign this");
});

it("requires refresh if an attachment changes after opening the proof sheet", async () => {
  await using screen = await open("mark");
  await screen.press("Not signed");
  screen.prepare.mockImplementation(() =>
    Effect.succeed({ ...message, files: [{ ...file, sha256: "6".repeat(64) }] }),
  );
  await screen.press("Sign this");
  expect(screen.container.textContent).toContain("Refresh");
  expect(screen.sign).not.toHaveBeenCalled();
  expect(screen.confirm).not.toHaveBeenCalled();
});

it("keeps the proof readable without offering signing to a read-only session", async () => {
  await using screen = await open("mark", { canOperate: false, keyState: { ...state, keys: [] } });
  await screen.press("Not signed");
  expect(screen.container.textContent).toContain(message.text);
  expect(screen.container.textContent).not.toContain("Sign this");
  expect(screen.container.textContent).not.toContain("Settings");
  expect(screen.prepare).not.toHaveBeenCalled();
});

it("uses the source message creation time for a queued message that ran later", async () => {
  await using screen = await open("mark", {
    projection: true,
    feedTime: "2026-01-01T01:15:00.000Z",
  });
  await screen.press("Not signed");
  await screen.press("Sign this");
  expect(screen.sign.mock.calls[0]?.[0].statement.sent).toBe(message.sentAt);
  expect(screen.confirm).toHaveBeenCalledOnce();
});

it.each(["settings", "mark"] as const)(
  "explains missing trust in %s without a project error",
  async (entry) => {
    const keyState =
      entry === "mark" ? { ...state, keys: [] } : { ...state, keys: [{ ...key, github: "other" }] };
    await using screen = await open(entry, { archived: true, keyState });
    if (entry === "settings") await screen.press("Load more");
    await screen.press(entry === "settings" ? message.text : "Not signed");
    expect(screen.container.textContent).toContain("Settings → Identity");
    expect(screen.container.textContent).not.toContain("Could not find");
    expect(screen.prepare).not.toHaveBeenCalled();
  },
);

const withOverride = {
  ...state,
  projectKeyOverrides: { [mobileSigningProjectKey(environmentId, projectId)]: key.fingerprint },
};

it.each([false, true])(
  "signs archived messages with a trusted default or a loaded project override (%s)",
  async (projection) => {
    await using screen = await open("settings", {
      archived: true,
      projection,
      keyState: projection ? withOverride : state,
    });
    await screen.press("Load more");
    await screen.press(message.text);
    await screen.press("Sign this");
    expect(screen.confirm).toHaveBeenCalledOnce();
    expect(screen.sign.mock.calls[0]?.[0].projectId).toBe(projection ? projectId : undefined);
  },
);

it("refreshes the source family when an override needs a missing project", async () => {
  await using screen = await open("settings", { archived: true, keyState: withOverride });
  await screen.press("Load more");
  await screen.press(message.text);
  expect(screen.container.textContent).not.toContain("Sign this");
  await screen.press("Refresh");
  expect(screen.refreshFamily).toHaveBeenCalledWith(expect.anything(), environmentId, threadId);
});

it("retries a cancelled signature from the same preview", async () => {
  await using screen = await open("mark");
  await screen.press("Not signed");
  screen.sign.mockResolvedValueOnce({ is: "failed", message: "Cancelled" });
  await screen.press("Sign this");
  expect(screen.container.textContent).toContain("Cancelled");
  expect(screen.confirm).not.toHaveBeenCalled();
  await screen.press("Sign this");
  expect(screen.confirm).toHaveBeenCalledOnce();
});

it("does not submit when the sheet unmounts during the device prompt", async () => {
  await using screen = await open("mark");
  await screen.press("Not signed");
  const prompt = Promise.withResolvers<{ is: "signed"; armored: string }>();
  screen.sign.mockReturnValueOnce(prompt.promise);
  await screen.press("Sign this");
  expect(screen.sign).toHaveBeenCalledOnce();
  await screen.dismiss();
  await act(async () => prompt.resolve({ is: "signed", armored: "proof" }));
  expect(screen.confirm).not.toHaveBeenCalled();
});

it("shows the empty state after a filtered first page and an empty last page", async () => {
  await using screen = await open("settings", { filtered: true });
  expect(screen.container.textContent).toContain("No unsigned messages");
});
