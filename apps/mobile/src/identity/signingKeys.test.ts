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
        !json.includes('"pendingSecretDeletion"')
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
  it.effect(
    "publishes only verified public metadata and observes key changes without reading private keys",
    () =>
      Effect.gen(function* () {
        const { keys, disk, calls, writes, secrets, secretId, restart } = device();
        const registry = AtomRegistry.make();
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
          unmount();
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
        expect(activeMobileSigningKey(state, { environmentId: remote, projectId })).toEqual(first);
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
          keys.setProjectKeyOverride({ environmentId: home, projectId, fingerprint: null }),
        );
        expect(
          activeMobileSigningKey(yield* Effect.promise(() => keys.getKeysState()), {
            environmentId: home,
            projectId,
          }),
        ).toEqual(first);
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
    expect(disk.index).toContain("pendingSecretDeletion");
    disk.failActivation = false;
    disk.deleteError = false;
    expect((await restart().getKeysState()).keys).toEqual([]);
    expect(secrets.size).toBe(0);
    expect(disk.index).not.toContain("pendingSecretDeletion");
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
        expect(result.is).toBe("failed");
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
      expect((yield* sign()).is).toBe("failed");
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
    expect(pending.keys).toEqual([{ ...old, replacedByFingerprint: replacement.fingerprint }]);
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
    const { keys, restart, secrets, secretId, writes } = device();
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
    await keys.removePendingProof(pending[0]!, home);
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
  });
});
