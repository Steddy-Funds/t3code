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
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { mobileSigningKeys } from "../../../identity/signingKeys";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { identityEnvironment } from "../../../state/server";
import * as signingState from "../../../state/signedMessages";
import { threadOutboxManager } from "../../../state/thread-outbox";
import { environmentThreadShells } from "../../../state/threads";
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

async function open(entry: "settings" | "mark", canOperate = true) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  holds(signingState.offersSignedMessagesAtom(environmentId), true);
  holds(signingState.environmentRosterAtom(environmentId), roster);
  vi.spyOn(signingState, "useMobileSigningKeysState").mockReturnValue(state);
  holds(environmentThreadShells.threadWorkspaceAtom({ environmentId, threadId }), {
    projectId,
    worktreePath: null,
  });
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
  vi.spyOn(mobileSigningKeys, "getKeysState").mockResolvedValue(state);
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
        { ...message, messageId: MessageId.make("first"), text: "Recent" },
        { ...message, messageId: queued, text: "Pending" },
        { ...message, messageId: MessageId.make("mail-reply:1"), text: "Mail reply" },
      ],
      nextCursor: "older",
    }),
  );
  const older = Atom.make(() =>
    AsyncResult.success({ items: saved ? [] : [message], nextCursor: null }),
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
            createdAt={message.sentAt}
            backSignTarget={message}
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
  await using screen = await open("mark", false);
  await screen.press("Not signed");
  expect(screen.container.textContent).toContain(message.text);
  expect(screen.container.textContent).not.toContain("Sign this");
  expect(screen.prepare).not.toHaveBeenCalled();
});
