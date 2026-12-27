import * as NodeCrypto from "node:crypto";
import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type PinnedRosterEntry,
  type SignedStatement,
} from "@t3tools/contracts";
import {
  computeRosterFromLog,
  validateRosterAdmission,
  verifyMessageSignature,
} from "@t3tools/shared/signatureVerify";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import type { SecureStoreOptions } from "expo-secure-store";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { makeMobileMessageSigner } from "./messageSigner";
import { makeMobileOpenPgp, makeMobileOpenPgpCrypto } from "./openPgp";
import {
  activeMobileSigningKey,
  makeMobileSigningKeys,
  MOBILE_SIGNING_CANCELLED_MESSAGE,
  MOBILE_SIGNING_LOCKED_MESSAGE,
  MobileSigningKeyError,
  mobileSigningFailure,
  mobileSigningProjectKey,
  resolveMobileSigningKey,
  type MobileSigningKeyInfo,
  type MobileSigningKeyStorage,
} from "./signingKeys";

const home = EnvironmentId.make("env:home");
const remote = EnvironmentId.make("env:remote");
const projectId = ProjectId.make("project:one");
const identity = { person: "Mobile Person", github: "tester" };
const other = { person: "Second Person", github: "second" };

function pin(key: MobileSigningKeyInfo): PinnedRosterEntry {
  return {
    kind: "key-add",
    pinned: true,
    person: key.person,
    role: "person",
    github: [key.github],
    publicKey: key.publicKey,
    createdAt: key.createdAt,
    signedBy: null,
    armored: null,
  };
}

function statement(key: MobileSigningKeyInfo): SignedStatement {
  return {
    version: 1,
    signers: [`github:${key.github}`],
    id: MessageId.make("message"),
    to: { environmentId: home, threadId: ThreadId.make("thread") },
    date: key.createdAt,
    kind: "message",
    files: [],
  };
}

function device() {
  const secrets = new Map<string, string>();
  const writes: string[] = [];
  const calls: Array<{ operation: string; key: string; options?: SecureStoreOptions }> = [];
  const disk = {
    index: null as string | null,
    available: true,
    biometric: true,
    returnNull: false,
    readError: null as Error | null,
    secretError: null as Error | null,
    deleteError: false,
    failActivation: false,
    failSigning: false,
  };
  const storage: MobileSigningKeyStorage = {
    secureStore: {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 42,
      isAvailableAsync: () => Promise.resolve(disk.available),
      canUseBiometricAuthentication: () => disk.biometric,
    },
    secureStorage: {
      getItem: (key, options) =>
        Effect.sync(() => {
          calls.push({ operation: "read", key, options });
          if (disk.secretError) throw disk.secretError;
          return disk.returnNull ? null : (secrets.get(key) ?? null);
        }),
      setItem: (key, value, options) =>
        Effect.sync(() => {
          calls.push({ operation: "write", key, options });
          if (disk.secretError) throw disk.secretError;
          secrets.set(key, value);
        }),
      removeItem: (key, options) =>
        Effect.sync(() => {
          calls.push({ operation: "delete", key, options });
          if (disk.deleteError) throw new Error("device locked");
          secrets.delete(key);
        }),
    },
    readIndex: async () => {
      if (disk.readError) throw disk.readError;
      return disk.index;
    },
    writeIndex: async (json) => {
      if (
        disk.failActivation &&
        json.includes('"publicKey"') &&
        !json.includes('"pendingSecretDeletions"')
      ) {
        throw new Error("disk full");
      }
      writes.push(json);
      disk.index = json;
    },
  };
  const openPgp = makeMobileOpenPgp(
    makeMobileOpenPgpCrypto({
      CryptoDigestAlgorithm: {
        SHA1: "SHA-1",
        SHA256: "SHA-256",
        SHA384: "SHA-384",
        SHA512: "SHA-512",
      },
      getRandomValues: (bytes) => NodeCrypto.randomFillSync(bytes),
      digest: (name: string, bytes) => {
        if (disk.failSigning) throw new Error("native digest failed");
        return NodeCrypto.webcrypto.subtle.digest(name, bytes);
      },
    }),
  );
  const restart = () => makeMobileSigningKeys({ storage, openPgp });
  const keys = restart();
  const signer = makeMobileMessageSigner(keys);
  const secretId = (key: MobileSigningKeyInfo) =>
    [...secrets.keys()].find((id) => id.endsWith(key.fingerprint))!;
  return { keys, signer, restart, disk, calls, secrets, secretId, writes };
}

describe("mobile signing keys", () => {
  it("identifies locked devices and background prompts without exposing native messages", () => {
    expect(MOBILE_SIGNING_LOCKED_MESSAGE).toBe("Unlock the device to sign this message.");
    for (const error of [
      new Error("Keychain: User interaction is not allowed."),
      { code: "errSecInteractionNotAllowed" },
      { code: -25308 },
      { code: "-25308" },
      new Error("Cannot display biometric prompt when the app is not in the foreground"),
      { name: "android.security.keystore.UserNotAuthenticatedException" },
      new Error("The device is locked"),
      new Error("Could not decrypt value: keystore is locked"),
    ]) {
      expect(mobileSigningFailure(error)).toEqual({
        is: "failed",
        message: MOBILE_SIGNING_LOCKED_MESSAGE,
      });
    }
  });

  it("distinguishes user cancellation from a locked device on iOS and Android", () => {
    expect(MOBILE_SIGNING_CANCELLED_MESSAGE).toBe("Signing was canceled.");
    for (const error of [
      new Error("User canceled the operation."),
      { code: "errSecUserCanceled" },
      { code: -128 },
      { code: "-128" },
      new Error("Could not authenticate the user: User canceled the authentication"),
    ]) {
      expect(mobileSigningFailure(error)).toEqual({
        is: "failed",
        message: MOBILE_SIGNING_CANCELLED_MESSAGE,
      });
    }
  });

  it.effect(
    "classifies nested SecureStore causes through the signer and keeps unknown errors private",
    () =>
      Effect.gen(function* () {
        const { keys, disk, signer } = device();
        const key = yield* Effect.promise(() => keys.createKey(identity));
        const sign = () => signer.sign(statement(key), "send", { fingerprint: key.fingerprint });
        const secureFailure = (cause: unknown) =>
          new Error("Mobile secure storage operation read failed for key private-device-key.", {
            cause: new Error("Native details must stay private", { cause }),
          });
        disk.secretError = secureFailure({ code: -25308 });
        expect(yield* sign()).toEqual({ is: "failed", message: MOBILE_SIGNING_LOCKED_MESSAGE });
        disk.secretError = secureFailure({ message: "User canceled the authentication" });
        expect(yield* sign()).toEqual({ is: "failed", message: MOBILE_SIGNING_CANCELLED_MESSAGE });
        const cycle = new Error("private-device-key");
        cycle.cause = cycle;
        disk.secretError = secureFailure(cycle);
        expect(yield* sign()).toEqual({
          is: "failed",
          message: "Could not sign with this key. Unlock the device and try again.",
        });
        const typed = new MobileSigningKeyError({ code: "missing" });
        expect(mobileSigningFailure(Object.assign(typed, { cause: { code: -128 } }))).toEqual({
          is: "failed",
          message: typed.message,
        });
      }),
  );

  it.each([
    [-25308, "locked"],
    [-128, "cancelled"],
  ] as const)("keeps a %s keychain failure distinct during rotation", async (code, expected) => {
    const { keys, disk, secrets } = device();
    const key = await keys.createKey(identity);
    disk.secretError = new Error("Secure storage read failed", { cause: { code } });
    await expect(
      keys.startKeyRotation({
        fingerprint: key.fingerprint,
        targetEnvironmentIds: [home],
      }),
    ).rejects.toMatchObject({ code: expected });
    expect(secrets.size).toBe(1);
    expect((await keys.getKeysState()).keys).toEqual([key]);
  });

  it.effect(
    "publishes only verified public metadata and observes key changes without reading private keys",
    () =>
      Effect.gen(function* () {
        const { keys, disk, calls, writes, secrets, secretId, restart } = device();
        const tasks = new Set<() => void>();
        const registry = AtomRegistry.make({
          scheduleTask(task) {
            tasks.add(task);
            return () => tasks.delete(task);
          },
        });
        const unmount = registry.mount(keys.stateAtom);
        const read = () =>
          AtomRegistry.getResult(registry, keys.stateAtom, { suspendOnWaiting: true });
        try {
          expect((yield* read()).keys).toEqual([]);
          const key = yield* Effect.promise(() =>
            keys.createKey({ ...identity, requireAuthentication: true }),
          );
          const stored = secretId(key);
          expect(secrets.get(stored)?.startsWith("-----BEGIN PGP PRIVATE KEY BLOCK-----")).toBe(
            true,
          );
          const state = yield* read();
          expect(state.keys).toEqual([key]);
          unmount();
          for (const task of tasks) {
            tasks.delete(task);
            task();
          }
          registry.mount(keys.stateAtom);
          registry.refresh(keys.stateAtom);
          expect(registry.get(keys.stateAtom)).toMatchObject({
            _tag: "Success",
            waiting: true,
            value: state,
          });
          expect(yield* read()).toEqual(state);
          expect(state.defaultFingerprint).toBe(key.fingerprint);
          expect(state.biometricAvailable).toBe(true);
          expect((yield* Effect.promise(() => restart().getKeysState())).keys).toEqual([key]);
          expect(calls.map((call) => call.operation)).toEqual(["write", "read"]);
          expect(JSON.stringify({ state, key, writes }).includes("PRIVATE KEY")).toBe(false);
          expect(disk.index).not.toContain("privateKey");
          yield* Effect.promise(() =>
            expect(keys.createKey({ ...identity, github: "TESTER" })).rejects.toMatchObject({
              code: "duplicate",
            }),
          );
          yield* Effect.promise(() => keys.deleteLocalKey(key.fingerprint));
          expect((yield* read()).keys).toEqual([]);
          expect(secrets.size).toBe(0);
          for (const call of calls) {
            expect(call.key).toBe(stored);
            expect(call.options).toEqual({ keychainAccessible: 42, requireAuthentication: true });
          }
          disk.biometric = false;
          yield* Effect.promise(() =>
            expect(
              keys.createKey({ ...identity, requireAuthentication: true }),
            ).rejects.toMatchObject({ code: "authentication" }),
          );
          expect(secrets.size).toBe(0);
        } finally {
          registry.dispose();
        }
      }),
  );

  it.effect(
    "serializes mutations and resolves explicit, scoped, bare, default and first visible keys",
    () =>
      Effect.gen(function* () {
        const { keys, signer, restart, calls } = device();
        const [first, second, third] = yield* Effect.promise(() =>
          Promise.all([
            keys.createKey(identity),
            keys.createKey(other),
            keys.createKey({ person: "Third", github: "third" }),
          ]),
        );
        expect(
          calls.every(
            (call) =>
              call.options?.keychainAccessible === 42 && !call.options.requireAuthentication,
          ),
        ).toBe(true);
        yield* Effect.promise(() =>
          Promise.all([
            keys.setDefaultKey(second.fingerprint),
            keys.setProjectKeyOverride({ projectId, fingerprint: first.fingerprint }),
            keys.setProjectKeyOverride({
              environmentId: home,
              projectId,
              fingerprint: third.fingerprint,
            }),
          ]),
        );
        const state = yield* Effect.promise(() => restart().getKeysState());
        expect(state.projectKeyOverrides[mobileSigningProjectKey(home, projectId)]).toBe(
          third.fingerprint,
        );
        expect(
          activeMobileSigningKey(state, {
            environmentId: home,
            projectId,
            fingerprint: first.fingerprint.toLowerCase(),
          }),
        ).toEqual(first);
        expect(activeMobileSigningKey(state, { environmentId: home, projectId })).toEqual(third);
        expect(state.projectKeyOverrides[projectId]).toBeUndefined();
        expect(activeMobileSigningKey(state, { environmentId: remote, projectId })).toEqual(second);
        expect(activeMobileSigningKey(state)).toEqual(second);
        expect(activeMobileSigningKey({ ...state, defaultFingerprint: null })).toEqual(first);
        const selected = yield* signer.resolveKey({ environmentId: home, projectId });
        expect(selected).toEqual({
          is: "available",
          fingerprint: third.fingerprint,
          signers: ["github:third"],
        });
        const payload = statement(third);
        const signed = yield* signer.sign(payload, "mobile", { projectId, environmentId: home });
        if (signed.is !== "signed") throw new Error("Expected a signed message");
        const { snapshot } = yield* Effect.promise(() => computeRosterFromLog([pin(third)]));
        const verified = yield* Effect.promise(() =>
          verifyMessageSignature(
            { statement: payload, armored: signed.armored },
            "mobile",
            snapshot,
          ),
        );
        expect(verified.verdict).toEqual({ is: "valid" });
        yield* Effect.promise(() =>
          keys.setProjectKeyOverride({ projectId, fingerprint: first.fingerprint }),
        );
        expect(yield* signer.resolveKey({ environmentId: remote, projectId })).toMatchObject({
          fingerprint: first.fingerprint,
        });
        yield* Effect.promise(() =>
          keys.setProjectKeyOverride({ environmentId: home, projectId, fingerprint: null }),
        );
        const cleared = yield* Effect.promise(() => restart().getKeysState());
        expect(cleared.projectKeyOverrides).toEqual({});
        expect(activeMobileSigningKey(cleared, { environmentId: home, projectId })).toEqual(second);
        yield* Effect.promise(() => keys.deleteLocalKey(first.fingerprint));
        yield* Effect.promise(() => keys.deleteLocalKey(second.fingerprint));
        expect(yield* Effect.promise(() => keys.getKeysState())).toMatchObject({
          defaultFingerprint: third.fingerprint,
          projectKeyOverrides: {},
        });
      }),
  );

  it("does not activate an unreadable secret or leave a new secret behind after an index error", async () => {
    const { keys, disk, secrets, restart } = device();
    disk.returnNull = true;
    await expect(keys.createKey(identity)).rejects.toMatchObject({ code: "storage" });
    expect(secrets.size).toBe(0);
    expect((await keys.getKeysState()).keys).toEqual([]);
    disk.returnNull = false;
    disk.failActivation = true;
    disk.deleteError = true;
    await expect(keys.createKey(identity)).rejects.toMatchObject({ code: "storage" });
    expect(secrets.size).toBe(1);
    const { pendingSecretDeletions, ...previous } = JSON.parse(disk.index!);
    expect(pendingSecretDeletions).toHaveLength(1);
    disk.index = JSON.stringify({ ...previous, pendingSecretDeletion: pendingSecretDeletions[0] });
    disk.failActivation = false;
    disk.deleteError = false;
    expect((await restart().getKeysState()).keys).toEqual([]);
    expect(secrets.size).toBe(0);
    expect(disk.index).not.toContain("pendingSecretDeletion");
  });

  it("keeps unsigned sending on unsupported devices only when no key is configured or requested", async () => {
    const { keys, disk } = device();
    disk.available = false;
    const empty = await keys.getKeysState();
    expect(resolveMobileSigningKey(empty)).toEqual({ is: "unavailable", why: "client" });
    const fingerprint = "A".repeat(40);
    expect(resolveMobileSigningKey(empty, { fingerprint }).is).toBe("failed");
    expect(resolveMobileSigningKey({ ...empty, defaultFingerprint: fingerprint }).is).toBe(
      "failed",
    );
    expect(
      resolveMobileSigningKey({ ...empty, projectKeyOverrides: { [projectId]: fingerprint } }).is,
    ).toBe("failed");
    disk.available = true;
    await keys.createKey(identity);
    disk.available = false;
    expect(resolveMobileSigningKey(await keys.getKeysState()).is).toBe("failed");
  });

  it.effect("reserves no_key for an empty index and fails closed after key selection", () =>
    Effect.gen(function* () {
      const { keys, signer, disk, secrets, secretId } = device();
      const resolve = (fingerprint?: string) => signer.resolveKey({ fingerprint });
      expect(yield* resolve()).toEqual({ is: "unavailable", why: "no_key" });
      expect((yield* resolve("A".repeat(40))).is).toBe("failed");
      yield* Effect.promise(() =>
        keys.reconcileRotationWithRoster(home, EMPTY_IDENTITY_ROSTER_SNAPSHOT),
      );
      expect(yield* resolve()).toEqual({ is: "unavailable", why: "no_key" });
      const key = yield* Effect.promise(() => keys.createKey(identity));
      const backup = yield* Effect.promise(() => keys.createKey(other));
      const payload = statement(key);
      const sign = () => signer.sign(payload, "hello", { fingerprint: key.fingerprint });
      const secret = secrets.get(secretId(key))!;
      const stored = secretId(key);
      expect((yield* resolve(key.fingerprint)).is).toBe("available");
      using errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      using logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
      using warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      for (const reason of ["cancelled", "locked", secret]) {
        disk.secretError = new Error(reason);
        const result = yield* sign();
        expect(result).toMatchObject({ is: "failed", message: expect.stringContaining("Unlock") });
        expect(JSON.stringify(result).includes("PRIVATE KEY")).toBe(false);
      }
      disk.secretError = null;
      disk.returnNull = true;
      expect((yield* sign()).is).toBe("failed");
      disk.returnNull = false;
      secrets.set(stored, secrets.get(secretId(backup))!);
      expect((yield* sign()).is).toBe("failed");
      secrets.set(stored, secret);
      disk.failSigning = true;
      expect(yield* sign()).toMatchObject({
        is: "failed",
        message: expect.stringContaining("Unlock"),
      });
      disk.failSigning = false;
      expect(
        (yield* signer.sign({ ...payload, signers: ["github:tester", "github:other"] }, "hello"))
          .is,
      ).toBe("failed");
      expect((yield* signer.sign(payload, "hello", { environmentId: remote })).is).toBe("failed");
      disk.readError = new Error(secret);
      expect((yield* resolve()).is).toBe("failed");
      expect((yield* sign()).is).toBe("failed");
      disk.readError = null;
      expect((yield* sign()).is).toBe("signed");
      yield* Effect.promise(() => keys.deleteLocalKey(key.fingerprint));
      expect((yield* sign()).is).toBe("failed");
      expect((yield* resolve(key.fingerprint)).is).toBe("failed");
      expect(
        JSON.stringify([...errors.mock.calls, ...logs.mock.calls, ...warnings.mock.calls]).includes(
          "PRIVATE KEY",
        ),
      ).toBe(false);
      disk.index = JSON.stringify({
        ...JSON.parse(disk.index!),
        defaultFingerprint: null,
        keys: [{ ...backup, replacedByFingerprint: backup.fingerprint }],
      });
      expect((yield* resolve()).is).toBe("failed");
      disk.index = "{";
      expect((yield* resolve()).is).toBe("failed");
      disk.index = null;
      expect((yield* resolve()).is).toBe("failed");
    }),
  );

  it("deletes both secrets and pending proofs without promoting a rotating key", async () => {
    const { keys, secrets, calls, restart } = device();
    const old = await keys.createKey(identity);
    await keys.setProjectKeyOverride({
      environmentId: home,
      projectId,
      fingerprint: old.fingerprint,
    });
    await keys.startKeyRotation({ fingerprint: old.fingerprint, targetEnvironmentIds: [home] });
    calls.length = 0;
    await keys.deleteLocalKey(old.fingerprint);
    expect(await restart().getKeysState()).toMatchObject({
      keys: [],
      projectKeyOverrides: {},
      defaultFingerprint: null,
      pendingProofs: [],
    });
    expect(calls.map((call) => call.operation)).toEqual(["delete", "delete"]);
    expect(secrets.size).toBe(0);
  });

  it("allows a fresh key for the same account after removing two invalidated rotation secrets", async () => {
    const { keys, disk, secrets, calls } = device();
    const old = await keys.createKey(identity);
    await keys.startKeyRotation({ fingerprint: old.fingerprint, targetEnvironmentIds: [home] });
    disk.returnNull = true;
    calls.length = 0;
    await keys.deleteLocalKey(old.fingerprint);
    expect(calls.some((call) => call.operation === "read")).toBe(false);
    expect(secrets.size).toBe(0);
    disk.returnNull = false;
    expect((await keys.createKey(identity)).fingerprint).not.toBe(old.fingerprint);
  });

  it("abandons rotation without unlocking either key and keeps the old key and its settings", async () => {
    const { keys, disk, calls, secrets, secretId, restart } = device();
    const old = await keys.createKey(identity);
    const oldId = secretId(old);
    await keys.setProjectKeyOverride({ projectId, fingerprint: old.fingerprint });
    const { replacement } = await keys.startKeyRotation({
      fingerprint: old.fingerprint,
      targetEnvironmentIds: [home, remote],
    });
    const newId = secretId(replacement);
    disk.returnNull = true;
    calls.length = 0;
    await restart().abandonKeyRotation(old.fingerprint);
    expect(calls).toEqual([expect.objectContaining({ operation: "delete", key: newId })]);
    expect([...secrets.keys()]).toEqual([oldId]);
    expect(await keys.getKeysState()).toMatchObject({
      defaultFingerprint: old.fingerprint,
      projectKeyOverrides: { [projectId]: old.fingerprint },
      pendingProofs: [],
    });
    expect((await keys.getKeysState()).keys).toEqual([old]);
  });

  it("recovers both pending deletions after an interrupted local removal", async () => {
    const { keys, disk, secrets, restart } = device();
    const old = await keys.createKey(identity);
    await keys.startKeyRotation({ fingerprint: old.fingerprint, targetEnvironmentIds: [home] });
    disk.deleteError = true;
    await expect(keys.deleteLocalKey(old.fingerprint)).rejects.toMatchObject({ code: "storage" });
    expect(JSON.parse(disk.index!).pendingSecretDeletions).toHaveLength(2);
    disk.deleteError = false;
    expect((await restart().getKeysState()).keys).toEqual([]);
    expect(secrets.size).toBe(0);
    expect(disk.index).not.toContain("pendingSecretDeletion");
  });

  it("reconciles an acknowledged rotation after both delivery proofs have been cleared", async () => {
    const { keys, restart } = device();
    const old = await keys.createKey(identity);
    const { replacement, proofs } = await keys.startKeyRotation({
      fingerprint: old.fingerprint,
      targetEnvironmentIds: [home],
    });
    const { snapshot } = await validateRosterAdmission(
      [pin(old)],
      proofs.map((proof) => proof.entry),
    );
    for (const proof of proofs) await keys.removePendingProof(proof, home);
    expect(await keys.listPendingProofs()).toEqual([]);
    expect(await restart().reconcileRotationWithRoster(home, snapshot)).toEqual([old.fingerprint]);
    expect((await keys.getKeysState()).keys).toEqual([replacement]);
  });

  it("merges new rotation targets into both proofs and retains acknowledged hosts across restarts", async () => {
    const { keys, restart } = device();
    const old = await keys.createKey(identity);
    const input = { fingerprint: old.fingerprint, targetEnvironmentIds: [home] };
    const first = await keys.startKeyRotation(input);
    const resumed = await restart().startKeyRotation({
      ...input,
      targetEnvironmentIds: [remote, home],
    });
    expect(resumed.replacement).toEqual(first.replacement);
    expect(resumed.proofs).toEqual(
      first.proofs.map((proof) => ({ ...proof, targetEnvironmentIds: [home, remote] })),
    );
    expect(await keys.listPendingProofs(remote)).toEqual(resumed.proofs);
    expect((await keys.getKeysState()).keys[0]?.rotationTargetEnvironmentIds).toEqual([
      home,
      remote,
    ]);
    for (const proof of resumed.proofs) await keys.removePendingProof(proof, home);
    const { snapshot } = await validateRosterAdmission(
      [pin(old)],
      resumed.proofs.map((proof) => proof.entry),
    );
    expect(await restart().reconcileRotationWithRoster(home, snapshot)).toEqual([old.fingerprint]);
    expect(await keys.listPendingProofs(remote)).toHaveLength(2);
  });

  it("reuses already delivered authorizations for a new host without requiring another unlock", async () => {
    const { keys, disk, restart } = device();
    const old = await keys.createKey(identity);
    const input = { fingerprint: old.fingerprint, targetEnvironmentIds: [home] };
    const { proofs } = await keys.startKeyRotation(input);
    for (const proof of proofs) await keys.removePendingProof(proof, home);
    expect((await keys.getKeysState()).pendingProofs).toEqual([]);
    disk.returnNull = true;
    const resumed = await restart().startKeyRotation({
      ...input,
      targetEnvironmentIds: [home, remote],
    });
    expect(resumed.proofs).toEqual(
      proofs.map((proof) => ({ ...proof, targetEnvironmentIds: [remote] })),
    );
    expect(await keys.listPendingProofs(home)).toEqual([]);
    expect(await keys.listPendingProofs(remote)).toEqual(resumed.proofs);
  });

  it("keeps legacy rotation targets when acknowledging the last pending delivery", async () => {
    const { keys, disk, restart } = device();
    const old = await keys.createKey(identity);
    const { proofs } = await keys.startKeyRotation({
      fingerprint: old.fingerprint,
      targetEnvironmentIds: [home],
    });
    const legacy = JSON.parse(disk.index!);
    delete legacy.keys[0].rotationTargetEnvironmentIds;
    disk.index = JSON.stringify(legacy);
    const recovered = restart();
    for (const proof of proofs) await recovered.removePendingProof(proof, home);
    const { snapshot } = await validateRosterAdmission(
      [pin(old)],
      proofs.map((proof) => proof.entry),
    );
    expect(await restart().reconcileRotationWithRoster(home, snapshot)).toEqual([old.fingerprint]);
  });

  it("includes the local handle alongside a host's other aliases on rotation", async () => {
    const { keys } = device();
    const old = await keys.createKey(identity);
    const { snapshot: roster } = await computeRosterFromLog([{ ...pin(old), github: ["alias"] }]);
    const { proofs } = await keys.startKeyRotation({
      fingerprint: old.fingerprint,
      roster,
      targetEnvironmentIds: [home],
    });
    expect(proofs.map((proof) => proof.entry.github)).toEqual([
      ["alias", old.github],
      ["alias", old.github],
    ]);
  });

  it("persists old-key authorizations before switching, resumes without generating another key and retries offline targets", async () => {
    const { keys, secrets, secretId, writes, restart, disk } = device();
    const old = await keys.createKey(identity);
    const oldId = secretId(old);
    await keys.setProjectKeyOverride({
      environmentId: home,
      projectId,
      fingerprint: old.fingerprint,
    });
    const log = [{ ...pin(old), person: "Roster Name", github: [] }];
    const { snapshot: roster } = await computeRosterFromLog(log);
    const rotation = { fingerprint: old.fingerprint, targetEnvironmentIds: [home, remote], roster };
    const { replacement, proofs } = await keys.startKeyRotation(rotation);
    expect(proofs.map((proof) => proof.entry.kind)).toEqual(["key-add", "key-remove"]);
    expect(proofs.map((proof) => proof.entry.signedBy)).toEqual([old.fingerprint, old.fingerprint]);
    expect(proofs[0]?.entry.person).toBe("Roster Name");
    expect(proofs[0]?.entry.github).toEqual([old.github]);
    expect(secrets.size).toBe(2);
    const recovered = restart();
    expect(await recovered.startKeyRotation(rotation)).toEqual({ replacement, proofs });
    const pending = await recovered.getKeysState();
    expect(pending.keys).toEqual([
      {
        ...old,
        replacedByFingerprint: replacement.fingerprint,
        rotationTargetEnvironmentIds: [home, remote],
      },
    ]);
    expect(pending.pendingProofs).toEqual(proofs);
    expect(resolveMobileSigningKey(pending, { fingerprint: replacement.fingerprint }).is).toBe(
      "failed",
    );
    expect(activeMobileSigningKey(pending)?.fingerprint).toBe(old.fingerprint);
    const addOnly = await validateRosterAdmission(log, [proofs[0]!.entry]);
    expect(addOnly.rejected).toEqual([]);
    expect(await recovered.reconcileRotationWithRoster(home, addOnly.snapshot)).toEqual([]);
    expect(secrets.has(oldId)).toBe(true);
    const complete = await validateRosterAdmission(
      log,
      proofs.map((proof) => proof.entry),
    );
    expect(complete.rejected).toEqual([]);
    expect(complete.added).toHaveLength(2);
    expect(
      await recovered.reconcileRotationWithRoster(
        EnvironmentId.make("unselected"),
        complete.snapshot,
      ),
    ).toEqual([]);
    expect(secrets.has(oldId)).toBe(true);
    disk.returnNull = true;
    await expect(
      recovered.reconcileRotationWithRoster(home, complete.snapshot),
    ).rejects.toMatchObject({ code: "signing" });
    expect(secrets.has(oldId)).toBe(true);
    expect(await recovered.listPendingProofs(home)).toEqual(proofs);
    disk.returnNull = false;
    expect(await recovered.reconcileRotationWithRoster(home, complete.snapshot)).toEqual([
      old.fingerprint,
    ]);
    const promoted = restart();
    const current = await promoted.getKeysState();
    expect(current.keys).toEqual([replacement]);
    expect(current.defaultFingerprint).toBe(replacement.fingerprint);
    expect(current.projectKeyOverrides[mobileSigningProjectKey(home, projectId)]).toBe(
      replacement.fingerprint,
    );
    expect(secrets.size).toBe(1);
    expect(secrets.has(oldId)).toBe(false);
    expect(await promoted.listPendingProofs(home)).toEqual([]);
    const remaining = await promoted.listPendingProofs(remote);
    expect(remaining.map((item) => item.entry)).toEqual(proofs.map((item) => item.entry));
    const offline = await validateRosterAdmission(
      log,
      remaining.map((item) => item.entry),
    );
    expect(offline.rejected).toEqual([]);
    expect(offline.added).toHaveLength(2);
    for (const proof of remaining) await promoted.removePendingProof(proof, remote);
    expect(await promoted.listPendingProofs()).toEqual([]);
    expect(writes.every((json) => !json.includes("PRIVATE KEY"))).toBe(true);
    const stale = await promoted.signMessage({
      statement: statement(old),
      text: "queued",
      fingerprint: old.fingerprint,
    });
    expect(stale.is).toBe("failed");
    const signed = await promoted.signMessage({ statement: statement(replacement), text: "new" });
    if (signed.is !== "signed") throw new Error("Expected a signed message");
    expect(
      (
        await verifyMessageSignature(
          { statement: statement(replacement), armored: signed.armored },
          "new",
          complete.snapshot,
        )
      ).verdict,
    ).toEqual({ is: "valid" });
  });

  it("finishes interrupted retirement with the new default and durable proofs still intact", async () => {
    const { keys, disk, restart, secretId, secrets } = device();
    const old = await keys.createKey(identity);
    const oldId = secretId(old);
    const { replacement, proofs } = await keys.startKeyRotation({
      fingerprint: old.fingerprint,
      targetEnvironmentIds: [home, remote],
    });
    disk.deleteError = true;
    await expect(keys.completeKeyRotation(old.fingerprint, home)).rejects.toMatchObject({
      code: "storage",
    });
    expect(disk.index).toContain("pendingSecretDeletion");
    disk.deleteError = false;
    const state = await restart().getKeysState();
    expect(state.defaultFingerprint).toBe(replacement.fingerprint);
    expect(state.keys).toEqual([replacement]);
    expect(state.pendingProofs.map((proof) => proof.entry)).toEqual(
      proofs.map((proof) => proof.entry),
    );
    expect(
      state.pendingProofs.every(
        (proof) =>
          proof.targetEnvironmentIds.length === 1 && proof.targetEnvironmentIds[0] === remote,
      ),
    ).toBe(true);
    expect(secrets.has(oldId)).toBe(false);
    expect(disk.index).not.toContain("pendingSecretDeletion");
  });

  it("queues only public signed roster entries and acknowledges each destination independently", async () => {
    const { keys, restart, secrets, secretId, writes, disk } = device();
    const one = await keys.createKey(identity);
    const two = await keys.createKey(other);
    const input = {
      kind: "key-add" as const,
      role: "person" as const,
      person: two.person,
      github: [two.github],
      publicKey: two.publicKey,
      signingFingerprint: one.fingerprint,
    };
    const result = await keys.signRosterEntry(input);
    if (result.is !== "signed") throw new Error("Expected a signed entry");
    const { entry } = result;
    expect((await validateRosterAdmission([pin(one)], [entry])).added).toEqual([entry]);
    await keys.addPendingProof({ entry, targetEnvironmentIds: [home] });
    await keys.addPendingProof({ entry, targetEnvironmentIds: [home, remote] });
    const pending = await restart().listPendingProofs();
    expect(pending).toEqual([{ entry, targetEnvironmentIds: [home, remote] }]);
    await keys.removePendingProof(
      { ...pending[0]!, entry: { ...entry, armored: entry.armored.replaceAll("\n", "\r\n") } },
      home,
    );
    expect(await restart().listPendingProofs()).toEqual([
      { entry, targetEnvironmentIds: [remote] },
    ]);
    const privateKey = secrets.get(secretId(one))!;
    expect((await keys.signRosterEntry({ ...input, publicKey: privateKey })).is).toBe("failed");
    await expect(
      keys.addPendingProof({
        entry: { ...entry, publicKey: privateKey },
        targetEnvironmentIds: [remote],
      }),
    ).rejects.toMatchObject({ code: "storage" });
    expect(writes.some((value) => value.includes("PRIVATE KEY"))).toBe(false);
    disk.secretError = new Error("cancelled");
    expect(await keys.signRosterEntry(input)).toMatchObject({
      is: "failed",
      message: expect.stringContaining("Unlock"),
    });
  });
});
