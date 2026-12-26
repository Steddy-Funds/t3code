import {
  type DesktopIdentityBridge,
  type DesktopSigningKeyInfo,
  type DesktopSigningKeysState,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as MessageSigner from "./messageSigner.ts";

const KEY_DEFAULT: DesktopSigningKeyInfo = {
  fingerprint: "A".repeat(40),
  keyId: "A".repeat(16),
  person: "Mira",
  github: "mira-personal",
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub1\n-----END PGP PUBLIC KEY BLOCK-----",
  createdAt: "2026-12-25T10:00:00.000Z",
  isDefault: true,
  projectIds: [],
};

const KEY_WORK: DesktopSigningKeyInfo = {
  fingerprint: "B".repeat(40),
  keyId: "B".repeat(16),
  person: "Mira",
  github: "mira-work",
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub2\n-----END PGP PUBLIC KEY BLOCK-----",
  createdAt: "2026-12-25T10:05:00.000Z",
  isDefault: false,
  projectIds: [ProjectId.make("project-work")],
};

function makeStatement(): SignedStatement {
  return {
    version: 1,
    signers: ["github:mira-personal" as Signer],
    to: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("thread-1") },
    id: MessageId.make("msg-1"),
    date: "2026-12-25T19:32:15.747Z",
    kind: "message",
    files: [],
  };
}

function makeBridge(
  state: DesktopSigningKeysState,
  overrides?: Partial<DesktopIdentityBridge>,
): DesktopIdentityBridge {
  return {
    getKeysState: async () => state,
    createKey: async () => KEY_DEFAULT,
    setDefaultKey: async () => state,
    setProjectKey: async () => state,
    deleteKey: async () => state,
    replaceKey: async () => state,
    signMessage: async () => ({
      is: "signed",
      armored: "-----BEGIN PGP SIGNATURE-----\nAAAA\n=AAAA\n-----END PGP SIGNATURE-----",
    }),
    signRosterEntry: async () => ({ is: "unavailable", why: "client" }),
    checkMessage: async () => ({
      checkedAt: "2026-12-25T19:32:16.000Z",
      fingerprint: KEY_DEFAULT.fingerprint,
      verdict: { is: "valid" },
    }),
    syncLocalRoster: async () => ({ keys: [], log: [], hasRecoveryBreak: false, updatedAt: null }),
    getLocalRoster: async () => ({ keys: [], log: [], hasRecoveryBreak: false, updatedAt: null }),
    ...overrides,
  };
}

describe("MessageSigner", () => {
  it.effect("provides unavailableLayer returning client unavailable", () =>
    Effect.gen(function* () {
      const signer = yield* MessageSigner.MessageSigner;
      const key = yield* signer.resolveKey();
      expect(key).toEqual({ is: "unavailable", why: "client" });
      const result = yield* signer.sign(makeStatement(), "hello");
      expect(result).toEqual({ is: "unavailable", why: "client" });
    }).pipe(Effect.provide(MessageSigner.unavailableLayer)),
  );

  it.effect(
    "resolves default, per-project override, explicit fingerprint, and unavailability",
    () =>
      Effect.gen(function* () {
        const unsupported = MessageSigner.makeDesktopMessageSigner(
          makeBridge({
            supported: false,
            keys: [],
            defaultFingerprint: null,
            projectKeyOverrides: {},
          }),
        );
        expect(yield* unsupported.resolveKey()).toEqual({ is: "unavailable", why: "client" });

        const noKeys = MessageSigner.makeDesktopMessageSigner(
          makeBridge({
            supported: true,
            keys: [],
            defaultFingerprint: null,
            projectKeyOverrides: {},
          }),
        );
        expect(yield* noKeys.resolveKey()).toEqual({ is: "unavailable", why: "no_key" });

        const workProjectId = ProjectId.make("project-work");
        const active = MessageSigner.makeDesktopMessageSigner(
          makeBridge({
            supported: true,
            keys: [KEY_DEFAULT, KEY_WORK],
            defaultFingerprint: KEY_DEFAULT.fingerprint,
            projectKeyOverrides: {
              [workProjectId]: KEY_WORK.fingerprint,
            },
          }),
        );
        expect(yield* active.resolveKey()).toEqual({
          is: "available",
          fingerprint: KEY_DEFAULT.fingerprint,
          signers: ["github:mira-personal"],
        });
        expect(yield* active.resolveKey({ projectId: workProjectId })).toEqual({
          is: "available",
          fingerprint: KEY_WORK.fingerprint,
          signers: ["github:mira-work"],
        });
        expect(
          yield* active.resolveKey({ fingerprint: KEY_WORK.fingerprint.toLowerCase() }),
        ).toEqual({
          is: "available",
          fingerprint: KEY_WORK.fingerprint,
          signers: ["github:mira-work"],
        });
        expect(yield* active.resolveKey({ fingerprint: "C".repeat(40) })).toEqual({
          is: "failed",
          message: "The requested signing key was not found on this Mac.",
        });
      }),
  );

  it.effect("returns failed cleanly when the desktop IPC rejects", () =>
    Effect.gen(function* () {
      const broken = MessageSigner.makeDesktopMessageSigner(
        makeBridge(
          {
            supported: true,
            keys: [KEY_DEFAULT],
            defaultFingerprint: KEY_DEFAULT.fingerprint,
            projectKeyOverrides: {},
          },
          {
            signMessage: async () => {
              throw new Error("Keychain locked");
            },
          },
        ),
      );
      const result = yield* broken.sign(makeStatement(), "hello");
      expect(result).toEqual({ is: "failed", message: "Keychain locked" });
    }),
  );
});
