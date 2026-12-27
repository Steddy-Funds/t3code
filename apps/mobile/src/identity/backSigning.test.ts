import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  type RosterKey,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { confirmMobileMessage } from "./backSigning";
import { mobileSigningProjectKey, type MobileSigningKeys } from "./signingKeys";

const environmentId = EnvironmentId.make("mac");
const projectId = ProjectId.make("app");
const preview = {
  environmentId,
  threadId: ThreadId.make("chat"),
  messageId: MessageId.make("prompt"),
  text: "raw text ",
  sentAt: "2025-01-01T00:00:00.000Z",
  files: [{ name: "voice.wav", sha256: "a".repeat(64) }],
  contextSha256: "b".repeat(64),
};
const key = {
  person: "Alice",
  github: "Alice",
  fingerprint: "A".repeat(40),
  keyId: "A".repeat(16),
  publicKey: "public",
  createdAt: preview.sentAt,
  requireAuthentication: false,
};

function setup(changes: Partial<RosterKey> = {}) {
  const otherKey = { ...key, github: "other", fingerprint: "B".repeat(40) };
  const state = {
    supported: true,
    biometricAvailable: false,
    keys: [otherKey, key],
    defaultFingerprint: otherKey.fingerprint,
    projectKeyOverrides: { [mobileSigningProjectKey(environmentId, projectId)]: key.fingerprint },
    pendingProofs: [],
  };
  const rosterKey: RosterKey = {
    ...key,
    role: "person",
    github: ["alice"],
    manuallyPinned: true,
    pinnedAt: key.createdAt,
    ...changes,
  };
  const keys = {
    getKeysState: vi.fn(async () => state),
    signMessage: vi.fn<MobileSigningKeys["signMessage"]>(async () => ({
      is: "signed",
      armored: "signature",
    })),
  };
  const input = {
    ...preview,
    projectId,
    fingerprint: key.fingerprint,
    attachmentCount: 1,
    preview,
    readRoster: vi.fn(() => ({ ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, keys: [rosterKey] })),
    getConfirmPayload: vi.fn(async () => AsyncResult.success(preview)),
    confirmMessage: vi.fn(async () => AsyncResult.success({})),
  };
  return { input, keys, state };
}

describe("confirmMobileMessage", () => {
  it("signs the reviewed files with the trusted project key on the right machine", async () => {
    const { input, keys } = setup();
    expect(await confirmMobileMessage(input, undefined, keys)).toEqual({ ok: true });
    expect(input.readRoster).toHaveBeenCalledWith(environmentId);
    expect(keys.signMessage).toHaveBeenCalledWith({
      environmentId,
      projectId,
      fingerprint: key.fingerprint,
      text: preview.text,
      statement: {
        version: 1,
        kind: "confirm",
        to: { environmentId, threadId: preview.threadId },
        id: preview.messageId,
        signers: ["github:Alice"],
        sent: preview.sentAt,
        date: expect.any(String),
        files: preview.files,
        contextSha256: preview.contextSha256,
      },
    });
    expect(input.confirmMessage).toHaveBeenCalledOnce();
  });
  it.each<Partial<RosterKey>>([
    { removedAt: preview.sentAt },
    { role: "agent" },
    { github: ["other"] },
    { fingerprint: key.keyId },
  ])(
    "requires an active person with the full fingerprint and matching GitHub account %o",
    async (changes) => {
      const { input, keys } = setup(changes);
      expect(await confirmMobileMessage(input, undefined, keys)).toMatchObject({
        ok: false,
        reason: "sign",
      });
      expect(keys.signMessage).not.toHaveBeenCalled();
      expect(input.confirmMessage).not.toHaveBeenCalled();
    },
  );
  it("rejects a key switch or a changed file after review", async () => {
    const { input, keys } = setup();
    expect(
      await confirmMobileMessage({ ...input, fingerprint: "B".repeat(40) }, undefined, keys),
    ).toMatchObject({ ok: false });
    expect(
      await confirmMobileMessage(
        {
          ...input,
          preview: { ...preview, files: [{ ...preview.files[0]!, sha256: "f".repeat(64) }] },
        },
        undefined,
        keys,
      ),
    ).toMatchObject({ reason: "stale" });
    expect(keys.signMessage).not.toHaveBeenCalled();
  });
  it.each([
    {
      scope: "this machine",
      override: mobileSigningProjectKey(environmentId, projectId),
      allowed: false,
    },
    {
      scope: "all machines",
      override: mobileSigningProjectKey(undefined, projectId),
      allowed: false,
    },
    {
      scope: "another machine",
      override: mobileSigningProjectKey(EnvironmentId.make("remote"), projectId),
      allowed: true,
    },
  ])(
    "uses the default without a project only for unrelated overrides ($scope)",
    async ({ override, allowed }) => {
      const { input, keys, state } = setup();
      keys.getKeysState.mockResolvedValue({
        ...state,
        defaultFingerprint: key.fingerprint,
        projectKeyOverrides: { [override]: key.fingerprint },
      });
      const result = await confirmMobileMessage(
        { ...input, projectId: undefined },
        undefined,
        keys,
      );
      expect(result.ok).toBe(allowed);
      expect(keys.signMessage).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );
  it("stops before device signing when the sheet closes during key lookup", async () => {
    const { input, keys, state } = setup();
    const controller = new AbortController();
    keys.getKeysState.mockImplementationOnce(async () => {
      controller.abort();
      return state;
    });
    await confirmMobileMessage({ ...input, signal: controller.signal }, undefined, keys);
    expect(keys.signMessage).not.toHaveBeenCalled();
    expect(input.confirmMessage).not.toHaveBeenCalled();
  });
  it("does not submit a cancelled signature", async () => {
    const { input, keys } = setup();
    keys.signMessage.mockResolvedValueOnce({ is: "failed", message: "Cancelled" });
    expect(await confirmMobileMessage(input, undefined, keys)).toMatchObject({
      ok: false,
      message: "Cancelled",
    });
    expect(input.confirmMessage).not.toHaveBeenCalled();
  });
});
