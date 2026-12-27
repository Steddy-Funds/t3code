import * as NodeCrypto from "node:crypto";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  type IdentityRosterSnapshot,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { computeRosterFromLog, validateRosterAdmission } from "@t3tools/shared/signatureVerify";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeMobileOpenPgp, makeMobileOpenPgpCrypto } from "./openPgp";
import { createMobileRosterHostsAtom, makeMobileRoster, type MobileRosterHost } from "./roster";
import {
  makeMobileSigningKeys,
  type MobileSigningKeyInfo,
  type MobileSigningKeyStorage,
} from "./signingKeys";

const mac = EnvironmentId.make("mac");
const linux = EnvironmentId.make("linux");
const first = { person: "Sam", github: "sam-first" };
const second = { person: "Maya", github: "maya-dev" };

function person(key: MobileSigningKeyInfo) {
  return {
    person: key.person,
    github: [key.github],
    publicKey: key.publicKey,
    fingerprint: key.fingerprint,
  };
}

type Commands = Parameters<typeof makeMobileRoster>[0]["rpc"];

function device() {
  let index: string | null = null;
  const secrets = new Map<string, string>();
  const storage: MobileSigningKeyStorage = {
    secureStore: {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
      isAvailableAsync: async () => true,
      canUseBiometricAuthentication: () => false,
    },
    secureStorage: {
      getItem: (id) => Effect.succeed(secrets.get(id) ?? null),
      setItem: (id, value) =>
        Effect.sync(() => {
          secrets.set(id, value);
        }),
      removeItem: (id) =>
        Effect.sync(() => {
          secrets.delete(id);
        }),
    },
    readIndex: async () => index,
    writeIndex: async (json) => {
      index = json;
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
      digest: (name: string, bytes) => NodeCrypto.webcrypto.subtle.digest(name, bytes),
    }),
  );
  const keys = makeMobileSigningKeys({ storage, openPgp });
  async function saveAdd(
    signer: MobileSigningKeyInfo,
    target: MobileSigningKeyInfo,
    createdAt: string,
    targetEnvironmentIds: readonly EnvironmentId[] = [mac],
  ) {
    const signed = await keys.signRosterEntry({
      kind: "key-add",
      role: "person",
      signingFingerprint: signer.fingerprint,
      person: target.person,
      publicKey: target.publicKey,
      github: [target.github],
      createdAt,
    });
    if (signed.is !== "signed") throw new Error("Expected a signed addition");
    const proof = { entry: signed.entry, targetEnvironmentIds };
    await keys.addPendingProof(proof);
    return proof;
  }
  const byId = new Map<EnvironmentId, MobileRosterHost>();
  function host(environmentId: EnvironmentId, patch: Partial<MobileRosterHost> = {}) {
    const result: MobileRosterHost = {
      label: environmentId,
      environmentId,
      status: "ready",
      snapshot: EMPTY_IDENTITY_ROSTER_SNAPSHOT,
      canPin: true,
      canOperate: true,
      ...byId.get(environmentId),
      ...patch,
    };
    byId.set(environmentId, result);
    return result;
  }
  host(mac);
  host(linux);
  const snapshot = (id: EnvironmentId) => byId.get(id)!.snapshot!;
  const commit = (id: EnvironmentId, roster: IdentityRosterSnapshot) => {
    host(id, { snapshot: roster });
    return roster;
  };
  const rpc = {
    pinFirst: vi.fn<Commands["pinFirst"]>(async ({ environmentId, input }) => {
      const { snapshot: updated } = await computeRosterFromLog([
        ...snapshot(environmentId).log,
        {
          kind: "key-add",
          pinned: true,
          person: input.person,
          github: input.github,
          publicKey: input.publicKey,
          role: "person",
          signedBy: null,
          armored: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ]);
      return commit(environmentId, updated);
    }),
    appendRosterEntry: vi.fn<Commands["appendRosterEntry"]>(async ({ environmentId, input }) => {
      const result = await validateRosterAdmission(snapshot(environmentId).log, [input.entry]);
      if (result.added.length !== 1) throw new Error(result.rejected[0]?.reason ?? "duplicate");
      return commit(environmentId, result.snapshot);
    }),
    syncRoster: vi.fn<Commands["syncRoster"]>(async ({ environmentId, input }) => {
      const result = await validateRosterAdmission(snapshot(environmentId).log, input.entries);
      return {
        added: result.added.length,
        rejected: result.rejected.length,
        roster: commit(environmentId, result.snapshot),
      };
    }),
    fetchGitHubKeys: vi.fn<Commands["fetchGitHubKeys"]>(),
    checkGitHubKey: vi.fn<Commands["checkGitHubKey"]>(),
  };
  const restart = () =>
    makeMobileRoster({
      hosts: () => [...byId.values()],
      inspect: openPgp.inspectMobilePublicKey,
      keys: makeMobileSigningKeys({ storage, openPgp }),
      rpc,
    });
  return { keys, host, snapshot, rpc, roster: restart(), restart, secrets, saveAdd };
}

describe("mobile identity enrollment", () => {
  it("uses the latest successful roster while the live subscription waits for its next event", () => {
    const environment = {
      entry: { target: { label: "Mac" } },
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { signedMessages: true } } },
    } as unknown as EnvironmentPresentation;
    const result = Atom.make<AsyncResult.AsyncResult<IdentityRosterSnapshot>>(
      AsyncResult.success(EMPTY_IDENTITY_ROSTER_SNAPSHOT, { waiting: true }),
    );
    const hosts = createMobileRosterHostsAtom({
      presentationsAtom: Atom.make(new Map([[mac, environment]])),
      sessionStateAtom: () => Atom.make(AsyncResult.initial()),
      sessionHasScope: () => true,
      roster: () => result,
    });
    const registry = AtomRegistry.make();
    try {
      expect(registry.get(hosts)).toMatchObject([
        { environmentId: mac, status: "ready", snapshot: EMPTY_IDENTITY_ROSTER_SNAPSHOT },
      ]);
      registry.set(result, AsyncResult.failure(Cause.die("offline")));
      expect(registry.get(hosts)[0]?.status).toBe("failed");
      registry.set(result, AsyncResult.failure(Cause.die("retrying"), { waiting: true }));
      expect(registry.get(hosts)[0]?.status).toBe("loading");
    } finally {
      registry.dispose();
    }
  });

  it("requires an empty log and access:write for the first pin and never self-endorses onto another roster", async () => {
    const { keys, host, roster, rpc } = device();
    const phone = await keys.createKey(first);
    const other = await device().keys.createKey(second);
    host(mac, { canPin: false });
    await expect(roster.pinFirst(mac, person(phone))).rejects.toThrow(/permission/);
    expect(rpc.pinFirst).not.toHaveBeenCalled();
    host(mac, { canPin: true });
    await roster.pinFirst(mac, person(other));
    expect(rpc.pinFirst.mock.calls[0]?.[0].input).not.toHaveProperty("allowRecovery");
    await expect(roster.pinFirst(mac, person(phone))).rejects.toThrow(/trusted device/);
    await expect(
      roster.changePerson(mac, "key-add", person(phone), phone.fingerprint),
    ).rejects.toThrow(/trusted/);
    expect(rpc.appendRosterEntry).not.toHaveBeenCalled();
    expect(await keys.listPendingProofs()).toEqual([]);
    host(mac, { canPin: false });
    await expect(roster.recover(mac, person(phone))).rejects.toThrow(/permission/);
    host(mac, { canPin: true });
    const recovered = await roster.recover(mac, person(phone));
    expect(recovered.hasRecoveryBreak).toBe(true);
    expect(recovered.log).toHaveLength(2);
    expect(rpc.pinFirst.mock.lastCall?.[0].input.allowRecovery).toBe(true);
    await expect(roster.recover(mac, person(phone))).rejects.toThrow(/Recovery/);
  });

  it("only offers matching signing-capable GitHub keys and keeps lookup errors distinct from unpublished", async () => {
    const { roster, rpc, keys } = device();
    const key = await keys.createKey(second);
    const published = { ...key, emails: [], canSign: true };
    rpc.fetchGitHubKeys.mockResolvedValue({
      username: second.github,
      keys: [
        { ...published, publicKey: "invalid" },
        { ...published, fingerprint: "F".repeat(40) },
        { ...published, canSign: false },
      ],
    });
    expect(await roster.fetchGitHubKeys(mac, second.github)).toEqual([]);
    rpc.fetchGitHubKeys.mockResolvedValue({ username: second.github, keys: [published] });
    expect(await roster.fetchGitHubKeys(mac, " @maya-dev ")).toMatchObject([
      { fingerprint: key.fingerprint },
    ]);
    await expect(roster.fetchGitHubKeys(mac, "bad--name")).rejects.toThrow(/valid/);
    rpc.checkGitHubKey.mockRejectedValueOnce(new Error("lookup unavailable"));
    await expect(roster.checkGitHubKey(mac, key)).rejects.toThrow("lookup unavailable");
    rpc.checkGitHubKey.mockResolvedValue({
      username: first.github,
      fingerprint: key.fingerprint,
      published: true,
    });
    await expect(roster.checkGitHubKey(mac, key)).rejects.toThrow(/different account/);
    rpc.checkGitHubKey.mockResolvedValue({
      username: second.github,
      fingerprint: key.fingerprint,
      published: false,
    });
    expect(await roster.checkGitHubKey(mac, key)).toBe(false);
  });

  it("saves signed adds before dispatch, retries the same proof after restart and revokes without deleting secrets", async () => {
    const { roster, keys, host, rpc, restart, secrets } = device();
    const one = await keys.createKey(first);
    const two = await keys.createKey(second);
    await roster.pinFirst(mac, person(one));
    host(mac, { canOperate: false });
    await expect(roster.changePerson(mac, "key-add", person(two), one.fingerprint)).rejects.toThrow(
      /permission/,
    );
    expect(await keys.listPendingProofs()).toHaveLength(0);
    host(mac, { canOperate: true, canPin: false });
    rpc.appendRosterEntry.mockImplementationOnce(async ({ input }) => {
      expect((await keys.listPendingProofs(mac))[0]?.entry).toEqual(input.entry);
      throw new Error("offline");
    });
    await expect(roster.changePerson(mac, "key-add", person(two), one.fingerprint)).rejects.toThrow(
      "offline",
    );
    expect(await keys.listPendingProofs(linux)).toHaveLength(0);
    const updated = await restart().retryPending(mac);
    expect(updated.keys).toHaveLength(2);
    expect(rpc.appendRosterEntry.mock.calls[0]).toEqual(rpc.appendRosterEntry.mock.calls[1]);
    expect(await keys.listPendingProofs()).toEqual([]);
    const removed = await roster.changePerson(mac, "key-remove", person(two), one.fingerprint);
    expect(
      removed.keys.find((key) => key.fingerprint === two.fingerprint)?.removedAt,
    ).toBeDefined();
    expect(secrets.size).toBe(2);
    await expect(
      roster.changePerson(mac, "key-remove", person(one), two.fingerprint),
    ).rejects.toThrow(/trusted/);
    await roster.changePerson(mac, "key-remove", person(one), one.fingerprint);
    host(mac, { canPin: true });
    await expect(roster.pinFirst(mac, person(two))).rejects.toThrow(/trusted device/);
    expect(rpc.pinFirst).toHaveBeenCalledOnce();
  });

  it("skips stale and already-applied changes without blocking a later proof or clearing another host", async () => {
    const { keys, roster, rpc, saveAdd, restart } = device();
    const signer = await keys.createKey(first);
    const existing = await keys.createKey(second);
    const next = await device().keys.createKey({ person: "Lee", github: "lee" });
    await roster.pinFirst(mac, person(signer));
    await roster.changePerson(mac, "key-add", person(existing), signer.fingerprint);
    await saveAdd(signer, next, "2026-11-30T00:00:00.000Z");
    const applied = await saveAdd(signer, existing, "2026-12-03T00:00:00.000Z", [mac, linux]);
    const valid = await saveAdd(signer, next, DateTime.formatIso(DateTime.nowUnsafe()));
    rpc.appendRosterEntry.mockClear();
    const result = await restart().retryPending(mac);
    expect(result.keys).toHaveLength(3);
    expect(rpc.appendRosterEntry).toHaveBeenCalledExactlyOnceWith({
      environmentId: mac,
      input: { entry: valid.entry },
    });
    expect(await keys.listPendingProofs(mac)).toEqual([]);
    expect(await keys.listPendingProofs(linux)).toEqual([
      { ...applied, targetEnvironmentIds: [linux] },
    ]);
  });

  it("recognizes an applied addition by fingerprint when a host pinned a different public export", async () => {
    const { keys, host, roster, saveAdd, rpc } = device();
    const signer = await keys.createKey(first);
    const target = await keys.createKey(second);
    const initial = await roster.pinFirst(mac, person(signer));
    const { snapshot } = await computeRosterFromLog([
      ...initial.log,
      {
        ...initial.log[0]!,
        ...person(target),
        publicKey: target.publicKey.replace("\n", "\nComment: another export\n"),
        createdAt: "2026-12-02T00:00:00.000Z",
      },
    ]);
    expect(snapshot.keys).toHaveLength(2);
    host(mac, { snapshot });
    await saveAdd(signer, target, DateTime.formatIso(DateTime.nowUnsafe()));
    await roster.retryPending(mac);
    expect(rpc.appendRosterEntry).not.toHaveBeenCalled();
    expect(await keys.listPendingProofs(mac)).toEqual([]);
    await roster.changePerson(mac, "key-remove", person(target), signer.fingerprint);
    expect(rpc.appendRosterEntry).toHaveBeenCalledOnce();
  });

  it("retires only the superseded proof for the same host and key after a fresh change succeeds", async () => {
    const { keys, roster, saveAdd, rpc } = device();
    const signer = await keys.createKey(first);
    const target = await keys.createKey(second);
    const different = await device().keys.createKey({ person: "Lee", github: "lee" });
    await roster.pinFirst(mac, person(signer));
    const older = await saveAdd(signer, target, "2026-12-02T00:00:00.000Z", [mac, linux]);
    const unrelated = await saveAdd(signer, different, "2026-12-03T00:00:00.000Z");
    rpc.appendRosterEntry.mockRejectedValueOnce(new Error("offline"));
    await expect(
      roster.changePerson(mac, "key-add", person(target), signer.fingerprint),
    ).rejects.toThrow("offline");
    expect(await keys.listPendingProofs(mac)).toContainEqual(older);
    await roster.changePerson(mac, "key-add", person(target), signer.fingerprint);
    expect(await keys.listPendingProofs(mac)).toEqual([unrelated]);
    expect(await keys.listPendingProofs(linux)).toEqual([
      { ...older, targetEnvironmentIds: [linux] },
    ]);
  });

  it("discards an ordinary change for one host offline and protects saved rotation proofs", async () => {
    const { keys, roster, saveAdd, host } = device();
    const signer = await keys.createKey(first);
    const target = await keys.createKey(second);
    const initial = await roster.pinFirst(mac, person(signer));
    const ordinary = await saveAdd(signer, target, "2026-12-02T00:00:00.000Z", [mac, linux]);
    const { proofs } = await keys.startKeyRotation({
      fingerprint: signer.fingerprint,
      targetEnvironmentIds: [mac],
      roster: initial,
    });
    host(mac, { status: "offline", snapshot: null });
    await roster.discardPendingProof(mac, ordinary);
    expect(await keys.listPendingProofs(linux)).toEqual([
      { ...ordinary, targetEnvironmentIds: [linux] },
    ]);
    await expect(roster.discardPendingProof(mac, proofs[0]!)).rejects.toThrow(/rotation/i);
    await expect(
      roster.discardPendingProof(mac, { entry: proofs[1]!.entry, targetEnvironmentIds: [mac] }),
    ).rejects.toThrow(/rotation/i);
    expect(await keys.listPendingProofs(mac)).toEqual(proofs);
  });

  it("dates a fresh endorsement after the signer pin even when the device clock trails the host", async () => {
    const { keys, roster, host, rpc } = device();
    const signer = await keys.createKey(first);
    const target = await keys.createKey(second);
    const initial = await roster.pinFirst(mac, person(signer));
    const future = DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { seconds: 10 }));
    const { snapshot } = await computeRosterFromLog(
      initial.log.map((entry) => ({ ...entry, createdAt: future })),
    );
    host(mac, { snapshot });
    await roster.changePerson(mac, "key-add", person(target), signer.fingerprint);
    expect(Date.parse(rpc.appendRosterEntry.mock.calls[0]![0].input.entry.createdAt)).toBe(
      Date.parse(future) + 1,
    );
  });

  it("completes a device-only rotation with an unselected offline host and no enrollment", async () => {
    const { keys, roster, rpc, secrets, host } = device();
    const old = await keys.createKey(first);
    host(linux, { status: "offline", snapshot: null });
    expect(await roster.rotateKey(old.fingerprint, [])).toEqual([]);
    const state = await keys.getKeysState();
    expect(state.keys).toHaveLength(1);
    expect(state.keys[0]?.fingerprint).not.toBe(old.fingerprint);
    expect(state.defaultFingerprint).toBe(state.keys[0]?.fingerprint);
    expect(state.pendingProofs).toHaveLength(0);
    expect(secrets.size).toBe(1);
    expect(rpc.pinFirst).not.toHaveBeenCalled();
    expect(rpc.appendRosterEntry).not.toHaveBeenCalled();
  });

  it("keeps both proofs after a lost add response, retires only after confirmation and retries the offline host", async () => {
    const { roster, keys, host, rpc, restart, secrets, snapshot } = device();
    const old = await keys.createKey(first);
    const initial = await roster.pinFirst(mac, person(old));
    host(linux, { snapshot: null, status: "offline" });
    const append = rpc.appendRosterEntry.getMockImplementation()!;
    rpc.appendRosterEntry.mockImplementationOnce(async (request) => {
      expect((await keys.listPendingProofs()).map((proof) => proof.entry.kind)).toEqual([
        "key-add",
        "key-remove",
      ]);
      await append(request);
      throw new Error("lost response");
    });
    expect(await roster.rotateKey(old.fingerprint, [mac, linux])).toMatchObject([
      { environmentId: mac, status: "pending" },
      { environmentId: linux, status: "pending" },
    ]);
    expect(secrets.size).toBe(2);
    expect(snapshot(mac).log).toHaveLength(2);
    expect((await keys.getKeysState()).defaultFingerprint).toBe(old.fingerprint);
    const recovered = await restart().retryPending(mac);
    expect(recovered.log.map((entry) => entry.kind)).toEqual(["key-add", "key-add", "key-remove"]);
    expect(rpc.appendRosterEntry).toHaveBeenCalledTimes(2);
    expect(secrets.size).toBe(1);
    expect((await keys.getKeysState()).defaultFingerprint).not.toBe(old.fingerprint);
    expect(await keys.listPendingProofs(mac)).toHaveLength(0);
    expect(await keys.listPendingProofs(linux)).toHaveLength(2);
    host(linux, { status: "ready", snapshot: initial });
    expect((await restart().retryPending(linux)).log).toEqual(recovered.log);
    expect(await keys.listPendingProofs()).toHaveLength(0);
  });

  it("lets a diverged host discard both retired-key proofs without losing unrelated retries", async () => {
    const { keys, host, roster, saveAdd, restart, snapshot } = device();
    const old = await keys.createKey(first);
    const signer = await keys.createKey(second);
    const target = await device().keys.createKey({ person: "Lee", github: "lee" });
    await roster.pinFirst(mac, person(old));
    const diverged = await roster.pinFirst(linux, person(signer));
    host(linux, { status: "offline", snapshot: null });
    await roster.rotateKey(old.fingerprint, [mac, linux]);
    const rotation = await keys.listPendingProofs(linux);
    expect(rotation).toHaveLength(2);
    expect(
      (await keys.getKeysState()).keys.some((item) => item.fingerprint === old.fingerprint),
    ).toBe(false);
    await saveAdd(signer, target, DateTime.formatIso(DateTime.nowUnsafe()), [linux]);
    host(linux, { status: "ready", snapshot: diverged });
    await expect(restart().retryPending(linux)).rejects.toThrow(/trusted device/);
    expect(snapshot(linux).keys.some((item) => item.fingerprint === target.fingerprint)).toBe(true);
    expect(await keys.listPendingProofs(linux)).toEqual(rotation);
    await restart().discardPendingProof(linux, rotation[0]!);
    expect(await keys.listPendingProofs(linux)).toEqual([]);
  });

  it("preserves the accepted replacement after a lost removal response and resumes only saved destinations", async () => {
    const { roster, keys, host, rpc, restart, secrets, snapshot } = device();
    const old = await keys.createKey(first);
    await roster.pinFirst(mac, person(old));
    host(linux, { status: "offline", snapshot: null });
    const append = rpc.appendRosterEntry.getMockImplementation()!;
    rpc.appendRosterEntry.mockImplementationOnce(append).mockImplementationOnce(async (request) => {
      await append(request);
      throw new Error("lost removal response");
    });
    await roster.rotateKey(old.fingerprint, [mac, linux]);
    expect(
      snapshot(mac).keys.find((item) => item.fingerprint === old.fingerprint)?.removedAt,
    ).toBeDefined();
    await expect(restart().recover(mac, person(old))).rejects.toThrow(/retry rotation/i);
    expect(rpc.pinFirst).toHaveBeenCalledOnce();
    await expect(restart().abandonKeyRotation(old.fingerprint)).rejects.toThrow(/already replaced/);
    expect(secrets.size).toBe(2);
    expect(await restart().rotateKey(old.fingerprint, [])).toMatchObject([
      { environmentId: mac, status: "delivered" },
      { environmentId: linux, status: "pending" },
    ]);
    expect(rpc.appendRosterEntry).toHaveBeenCalledTimes(2);
    expect(secrets.size).toBe(1);
    expect(await keys.listPendingProofs(mac)).toHaveLength(0);
    const proofs = await keys.listPendingProofs(linux);
    expect(proofs).toHaveLength(2);
    host(linux, { status: "ready", snapshot: snapshot(mac) });
    await keys.removePendingProof(
      proofs.find((proof) => proof.entry.kind === "key-remove")!,
      linux,
    );
    await restart().retryPending(linux);
    expect(await keys.listPendingProofs()).toHaveLength(0);
    expect(rpc.appendRosterEntry).toHaveBeenCalledTimes(2);
  });

  it("doesn't confuse an unlinked account or an unloaded roster with an untrusted local key", async () => {
    const { roster, keys, host, secrets } = device();
    const old = await keys.createKey(first);
    const firstPin = await roster.pinFirst(mac, { ...person(old), github: [] });
    expect(firstPin.keys[0]?.github).toEqual([]);
    await expect(roster.recover(mac, person(old))).rejects.toThrow(/Recovery/);
    await expect(roster.rotateKey(old.fingerprint, [])).rejects.toThrow(/environments changed/);
    host(mac, { status: "loading", snapshot: null });
    await expect(roster.rotateKey(old.fingerprint, [])).rejects.toThrow(/Connect/);
    expect(secrets.size).toBe(1);
    host(mac, { status: "ready", snapshot: firstPin });
    expect(await roster.rotateKey(old.fingerprint, [mac])).toMatchObject([{ status: "delivered" }]);
    expect((await keys.getKeysState()).defaultFingerprint).not.toBe(old.fingerprint);
  });

  it("never sends a rotation removal when the destination has not accepted the add, and can abandon safely", async () => {
    const { keys, roster, rpc, secrets } = device();
    const old = await keys.createKey(first);
    const initial = await roster.pinFirst(mac, person(old));
    rpc.appendRosterEntry.mockResolvedValueOnce(initial);
    expect(await roster.rotateKey(old.fingerprint, [mac])).toMatchObject([{ status: "pending" }]);
    expect(rpc.appendRosterEntry).toHaveBeenCalledOnce();
    expect(secrets.size).toBe(2);
    await roster.abandonKeyRotation(old.fingerprint);
    expect((await keys.getKeysState()).keys).toEqual([old]);
    expect(await keys.listPendingProofs()).toHaveLength(0);
    expect(secrets.size).toBe(1);
  });

  it("keeps the replacement secret until every targeted host can be checked before abandonment", async () => {
    const { keys, roster, host, secrets, restart } = device();
    const old = await keys.createKey(first);
    const initial = await roster.pinFirst(mac, person(old));
    await keys.startKeyRotation({
      fingerprint: old.fingerprint,
      targetEnvironmentIds: [mac, linux],
      roster: initial,
    });
    for (const status of ["offline", "denied", "loading", "failed"] as const) {
      host(linux, { status, snapshot: null });
      await expect(restart().abandonKeyRotation(old.fingerprint)).rejects.toThrow(
        /reconnect|load.*roster/i,
      );
      expect(secrets.size).toBe(2);
      expect(await keys.listPendingProofs(linux)).toHaveLength(2);
    }
    host(linux, { status: "ready", snapshot: initial });
    await roster.abandonKeyRotation(old.fingerprint);
    expect(secrets.size).toBe(1);
    expect((await keys.getKeysState()).keys).toEqual([old]);
  });

  it("syncs only missing signed history, re-plans a newly authorized chain and checks the destination grant", async () => {
    const { keys, host, roster, rpc, snapshot } = device();
    const one = await keys.createKey(first);
    const two = await keys.createKey(second);
    const three = await device().keys.createKey({ person: "Lee", github: "lee" });
    const initial = await roster.pinFirst(mac, person(one));
    host(linux, { snapshot: initial, canOperate: false });
    await roster.changePerson(mac, "key-add", person(two), one.fingerprint);
    await roster.changePerson(mac, "key-add", person(three), two.fingerprint);
    await expect(roster.syncRoster(linux)).rejects.toThrow(/permission/);
    expect(rpc.syncRoster).not.toHaveBeenCalled();
    host(linux, { canOperate: true });
    expect((await roster.syncRoster(linux)).keys).toEqual(snapshot(mac).keys);
    expect(rpc.syncRoster.mock.calls.map(([call]) => call.input.entries.length)).toEqual([1, 1]);
    await roster.syncRoster(linux);
    expect(rpc.syncRoster).toHaveBeenCalledTimes(2);
  });

  it("asks again before applying a newly eligible endorsement that was absent from the first review", async () => {
    const { keys, host, roster, rpc, snapshot } = device();
    const signer = await keys.createKey(first);
    const next = await keys.createKey(second);
    const third = await device().keys.createKey({ person: "Lee", github: "lee" });
    const anchor = await roster.pinFirst(mac, person(signer));
    host(linux, { snapshot: anchor });
    await roster.changePerson(mac, "key-add", person(next), signer.fingerprint);
    await roster.changePerson(mac, "key-add", person(third), next.fingerprint);
    const review = vi.fn(
      async (entries: readonly SignedRosterEntry[]) => entries[0]?.person === next.person,
    );
    await roster.syncRoster(linux, review);
    expect(review.mock.calls.map(([entries]) => entries.map((entry) => entry.person))).toEqual([
      [next.person],
      [third.person],
    ]);
    expect(rpc.syncRoster).toHaveBeenCalledOnce();
    expect(snapshot(linux).keys).toHaveLength(2);
  });

  it.each(["duplicate revocation", "revoked signer"] as const)(
    "replans after a revocation before submitting a %s from another host",
    async (conflict) => {
      const { keys, host, roster, rpc } = device();
      const signer = await keys.createKey(first);
      const target = await keys.createKey(second);
      const peer = EnvironmentId.make("peer");
      await roster.pinFirst(mac, person(signer));
      const active = await roster.changePerson(mac, "key-add", person(target), signer.fingerprint);
      host(linux, { snapshot: active });
      host(peer, { snapshot: active });
      await roster.changePerson(mac, "key-remove", person(target), signer.fingerprint);
      await roster.changePerson(
        peer,
        "key-remove",
        person(conflict === "duplicate revocation" ? target : signer),
        target.fingerprint,
      );
      const synced = await roster.syncRoster(linux);
      expect(synced.keys.filter((item) => item.removedAt)).toHaveLength(1);
      expect(rpc.syncRoster.mock.calls.map(([request]) => request.input.entries.length)).toEqual([
        1,
      ]);
    },
  );

  it("syncs add, remove, and re-add of the same key in three successive batches", async () => {
    const { keys, host, roster, rpc, snapshot } = device();
    const signer = await keys.createKey(first);
    const target = await keys.createKey(second);
    const initial = await roster.pinFirst(mac, person(signer));
    host(linux, { snapshot: initial });
    for (const kind of ["key-add", "key-remove", "key-add"] as const) {
      await roster.changePerson(mac, kind, person(target), signer.fingerprint);
    }
    const synced = await roster.syncRoster(linux);
    expect(
      rpc.syncRoster.mock.calls.map(([request]) =>
        request.input.entries.map((entry) => entry.kind),
      ),
    ).toEqual([["key-add"], ["key-remove"], ["key-add"]]);
    expect(synced.log).toEqual(snapshot(mac).log);
  });

  it("lets an earlier endorsement become eligible before batching a later addition of the same key", async () => {
    const { keys, host, roster, rpc } = device();
    const signer = await keys.createKey(first);
    const next = await keys.createKey(second);
    const third = await device().keys.createKey({ person: "Lee", github: "lee" });
    const peer = EnvironmentId.make("peer");
    const initial = await roster.pinFirst(mac, person(signer));
    host(linux, { snapshot: initial });
    host(peer, { snapshot: initial });
    await roster.changePerson(mac, "key-add", person(next), signer.fingerprint);
    await roster.changePerson(mac, "key-add", person(third), next.fingerprint);
    await roster.changePerson(peer, "key-add", person(third), signer.fingerprint);
    const synced = await roster.syncRoster(linux);
    expect(synced.keys.find((item) => item.fingerprint === third.fingerprint)?.signedBy).toBe(
      next.fingerprint,
    );
    expect(rpc.syncRoster.mock.calls.map(([request]) => request.input.entries.length)).toEqual([
      1, 1,
    ]);
  });

  it("orders batches of at most 500, stops on rejection and verifies every returned log entry", async () => {
    const { keys, host, roster, rpc } = device();
    const key = await keys.createKey(first);
    const initial = await roster.pinFirst(mac, person(key));
    const entries = Array.from({ length: 1001 }, (_, i): SignedRosterEntry => ({
      kind: "key-add",
      publicKey: String(i),
      role: "person",
      person: "Test",
      github: ["test"],
      signedBy: key.fingerprint,
      armored: String(i),
      createdAt: new Date(Date.UTC(2026, 11, 2, 0, 0, 0, i)).toISOString(),
    }));
    host(mac, { snapshot: { ...initial, log: [...initial.log, ...[...entries].reverse()] } });
    host(linux, { snapshot: initial });
    rpc.syncRoster.mockResolvedValueOnce({ roster: initial, rejected: 0, added: 500 });
    await expect(roster.syncRoster(linux)).rejects.toThrow(/did not record/);
    rpc.syncRoster.mockResolvedValueOnce({ roster: initial, rejected: 1, added: 499 });
    await expect(roster.syncRoster(linux)).rejects.toThrow(/rejected/);
    rpc.syncRoster.mockClear();
    let dest = initial;
    rpc.syncRoster.mockImplementation(async ({ input }) => {
      dest = { ...dest, log: [...dest.log, ...input.entries] };
      return { roster: dest, rejected: 0, added: input.entries.length };
    });
    await roster.syncRoster(linux);
    expect(rpc.syncRoster.mock.calls.map(([request]) => request.input.entries.length)).toEqual([
      500, 500, 1,
    ]);
    expect(dest.log).toEqual([...initial.log, ...entries]);
  });
});
