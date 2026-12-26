import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type DesktopSigningKeyInfo,
  type DesktopSignRosterEntryInput,
  type RosterEntry,
  type IdentityRosterSnapshot,
  type ManagedPolicySummary,
  type SignedRosterEntry,
  type UnsignedMessageSummary,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  aggregateRosterPeople,
  removeSigningKey,
  addSigningKey,
  pendingLocalPin,
  confirmationKey,
  savePersonChange,
  savedRemovals,
  missingSignedEntriesForRoster,
  trustsKey,
  signerForRoster,
  classifyMachinePinState,
  classifySignedOnlyLock,
  collectAllSignedEntries,
  formatFingerprintFull,
  formatFingerprintLines,
  formatFingerprintShort,
  groupUnsignedMessagesByDay,
  isLostKeyState,
  isValidGitHubUsername,
  normalizeGitHubUsername,
  sortUnsignedMessagesNewestFirst,
} from "./IdentitySettings.logic";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_SERVER = EnvironmentId.make("env-server");
const ENV_OTHER = EnvironmentId.make("env-other");

const FP_MAYA = "D83E16B94C70A2F55E0BC7199C417E02B6D358AF";
const FP_SAM = "4A1C90F72E85D3B60C9F71B4E6031A9D7C24B85F";
const FP_OTHER = "61AD08F3B2C7954E7A103FD627B8D05C91EA4F36";

function makeRoster(overrides: Partial<IdentityRosterSnapshot> = {}): IdentityRosterSnapshot {
  return {
    keys: [],
    log: [],
    hasRecoveryBreak: false,
    updatedAt: null,
    ...overrides,
  };
}

function makeSignedEntry(overrides: Partial<SignedRosterEntry> = {}): SignedRosterEntry {
  return {
    kind: "key-add",
    person: "Sam Rivera",
    github: ["sam-rivera-dev"],
    role: "person",
    publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nsam\n-----END PGP PUBLIC KEY BLOCK-----",
    createdAt: "2026-12-20T12:00:00.000Z",
    signedBy: FP_MAYA,
    armored: "-----BEGIN PGP SIGNATURE-----\nsig-1\n-----END PGP SIGNATURE-----",
    ...overrides,
  };
}

function makeLocalKey(overrides: Partial<DesktopSigningKeyInfo> = {}): DesktopSigningKeyInfo {
  return {
    fingerprint: FP_MAYA,
    keyId: "9C417E02B6D358AF",
    person: "Maya Chen",
    github: "maya-chen-dev",
    publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\nmaya\n-----END PGP PUBLIC KEY BLOCK-----",
    createdAt: "2026-12-01T10:00:00.000Z",
    isDefault: true,
    projectIds: [ProjectId.make("proj-1")],
    ...overrides,
  };
}

describe("fingerprint and GitHub username formatting", () => {
  it("formats full, split-line, and short fingerprints cleanly", () => {
    expect(formatFingerprintFull(FP_MAYA.toLowerCase())).toBe(
      "D83E 16B9 4C70 A2F5 5E0B C719 9C41 7E02 B6D3 58AF",
    );
    expect(formatFingerprintLines(FP_MAYA)).toEqual([
      "D83E 16B9 4C70 A2F5 5E0B",
      "C719 9C41 7E02 B6D3 58AF",
    ]);
    expect(formatFingerprintShort(FP_MAYA)).toBe("9C41 7E02 B6D3 58AF");
  });

  it("normalizes and validates GitHub usernames", () => {
    expect(normalizeGitHubUsername(" @maya-chen-dev ")).toBe("maya-chen-dev");
    expect(isValidGitHubUsername("maya-chen-dev")).toBe(true);
    expect(isValidGitHubUsername("@a")).toBe(true);
    expect(isValidGitHubUsername("")).toBe(false);
    expect(isValidGitHubUsername("-bad")).toBe(false);
    expect(isValidGitHubUsername("has space")).toBe(false);
  });
});

describe("classifyMachinePinState", () => {
  const base = {
    environmentId: ENV_SERVER,
    label: "build-box",
    connected: true,
    supportsSignedMessages: true,
    canPin: true,
    canWriteSettings: true,
    signedMessagesOnly: false,
    managedPolicy: undefined,
    roster: makeRoster(),
    rosterLoading: false,
    localKeyFingerprints: new Set([FP_MAYA]),
    allSignedEntries: [] as ReadonlyArray<SignedRosterEntry>,
    pinError: null,
  };

  it("distinguishes offline, too old, missing access:write, and unpinned states", () => {
    expect(classifyMachinePinState({ ...base, connected: false })).toEqual({ kind: "offline" });
    expect(classifyMachinePinState({ ...base, supportsSignedMessages: false })).toEqual({
      kind: "too_old",
    });
    expect(classifyMachinePinState({ ...base, canPin: false })).toEqual({ kind: "no_permission" });
    expect(classifyMachinePinState(base)).toEqual({ kind: "not_pinned" });
  });

  it("reports already pinned to another key when local keys do not match active roster keys", () => {
    const roster = makeRoster({
      keys: [
        {
          fingerprint: FP_OTHER,
          person: "Other Key",
          github: ["other-dev"],
          role: "person",
          publicKey: "pub",
          pinnedAt: "2026-12-01T00:00:00.000Z",
          manuallyPinned: true,
        },
      ],
    });
    expect(classifyMachinePinState({ ...base, roster })).toEqual({
      kind: "different_key",
      pinnedFingerprints: [FP_OTHER],
    });
  });

  it("counts missing signed entries and surfaces recovery breaks", () => {
    const entry = makeSignedEntry();
    const pinnedRoster = makeRoster({
      keys: [
        {
          fingerprint: FP_MAYA,
          person: "Maya Chen",
          github: ["maya-chen-dev"],
          role: "person",
          publicKey: "pub",
          pinnedAt: "2026-12-01T00:00:00.000Z",
          manuallyPinned: true,
        },
      ],
      hasRecoveryBreak: true,
    });
    expect(
      classifyMachinePinState({
        ...base,
        roster: pinnedRoster,
        allSignedEntries: collectAllSignedEntries([makeRoster({ log: [entry] })]),
      }),
    ).toEqual({ kind: "behind", behindCount: 1, hasRecoveryBreak: true });

    expect(
      classifyMachinePinState({
        ...base,
        roster: { ...pinnedRoster, log: [entry] },
        allSignedEntries: [entry],
      }),
    ).toEqual({ kind: "pinned", hasRecoveryBreak: true });
  });
});

describe("classifySignedOnlyLock", () => {
  const lockedPolicy: ManagedPolicySummary = {
    organization: "Acme Corp",
    lockedSettings: ["signedMessagesOnly"],
  };

  const nonEmptyRoster = makeRoster({
    keys: [
      {
        fingerprint: FP_MAYA,
        person: "Maya Chen",
        github: ["maya-chen-dev"],
        role: "person",
        publicKey: "pub",
        pinnedAt: "2026-12-01T00:00:00.000Z",
        manuallyPinned: true,
      },
    ],
  });

  it("locks by managed policy, offline, capability, settings:write, and empty roster in priority order", () => {
    expect(
      classifySignedOnlyLock({
        connected: false,
        supportsSignedMessages: false,
        canWriteSettings: false,
        managedPolicy: lockedPolicy,
        roster: makeRoster(),
      }),
    ).toEqual({ kind: "managed", organization: "Acme Corp" });

    expect(
      classifySignedOnlyLock({
        connected: true,
        supportsSignedMessages: true,
        canWriteSettings: false,
        managedPolicy: undefined,
        roster: nonEmptyRoster,
      }),
    ).toEqual({ kind: "no_permission" });

    expect(
      classifySignedOnlyLock({
        connected: true,
        supportsSignedMessages: true,
        canWriteSettings: true,
        managedPolicy: undefined,
        roster: makeRoster(),
      }),
    ).toEqual({ kind: "roster_empty" });

    expect(
      classifySignedOnlyLock({
        connected: true,
        supportsSignedMessages: true,
        canWriteSettings: true,
        managedPolicy: undefined,
        roster: nonEmptyRoster,
      }),
    ).toBeNull();
  });
});

describe("lost key detection and roster aggregation", () => {
  it("flags lost-key state on Mac when machines are pinned but none match local keys", () => {
    const pinnedRoster = makeRoster({
      keys: [
        {
          fingerprint: FP_OTHER,
          person: "Maya Chen",
          github: ["maya-chen-dev"],
          role: "person",
          publicKey: "pub",
          pinnedAt: "2026-12-01T00:00:00.000Z",
          manuallyPinned: true,
        },
      ],
    });
    expect(
      isLostKeyState({
        canManageKeysLocally: true,
        localKeys: [makeLocalKey()],
        rosters: [pinnedRoster],
      }),
    ).toBe(true);
    expect(
      isLostKeyState({
        canManageKeysLocally: false,
        localKeys: [],
        rosters: [pinnedRoster],
      }),
    ).toBe(false);
    expect(
      isLostKeyState({
        canManageKeysLocally: true,
        localKeys: [makeLocalKey({ fingerprint: FP_OTHER })],
        rosters: [pinnedRoster],
      }),
    ).toBe(false);
  });

  it("aggregates active people, removed keys, and recovery breaks across environments", () => {
    const rosterA = makeRoster({
      keys: [
        {
          fingerprint: FP_MAYA,
          person: "Maya Chen",
          github: ["maya-chen-dev"],
          role: "person",
          publicKey: "pub-maya",
          pinnedAt: "2026-12-01T00:00:00.000Z",
          manuallyPinned: true,
        },
        {
          fingerprint: FP_SAM,
          person: "Sam Rivera",
          github: ["sam-rivera-dev"],
          role: "person",
          publicKey: "pub-sam",
          pinnedAt: "2026-12-05T00:00:00.000Z",
          manuallyPinned: false,
          signedBy: FP_MAYA,
        },
        {
          fingerprint: FP_OTHER,
          person: "Jo Lindqvist",
          github: ["jo-lindqvist"],
          role: "person",
          publicKey: "pub-jo",
          pinnedAt: "2026-12-02T00:00:00.000Z",
          removedAt: "2026-12-11T09:00:00.000Z",
          manuallyPinned: false,
          signedBy: FP_MAYA,
        },
      ],
      log: [
        {
          kind: "key-add",
          person: "Maya Chen",
          github: ["maya-chen-dev"],
          role: "person",
          publicKey: "pub-old",
          createdAt: "2026-12-01T00:00:00.000Z",
          pinned: true,
          signedBy: null,
          armored: null,
        },
        {
          kind: "key-add",
          person: "Maya Chen",
          github: ["maya-chen-dev"],
          role: "person",
          publicKey: "pub-maya",
          createdAt: "2026-12-18T14:00:00.000Z",
          pinned: true,
          signedBy: null,
          armored: null,
        },
      ],
      hasRecoveryBreak: true,
    });

    const result = aggregateRosterPeople({
      machineRosters: [
        { environmentId: ENV_MAC, label: "Maya’s MacBook", snapshot: rosterA },
        {
          environmentId: ENV_SERVER,
          label: "build-box",
          snapshot: makeRoster({ keys: rosterA.keys.filter((key) => key.fingerprint !== FP_SAM) }),
        },
        { environmentId: ENV_OTHER, label: "offline", snapshot: null },
        { environmentId: EnvironmentId.make("new"), label: "new", snapshot: makeRoster() },
      ],
      ownFingerprints: new Set([FP_MAYA]),
    });

    expect(result.people).toHaveLength(1);
    expect(result.people[0]?.person).toBe("Sam Rivera");
    expect(result.people[0]?.missing).toEqual([
      { environmentId: ENV_SERVER, label: "build-box", signingFingerprint: FP_MAYA },
    ]);
    expect(result.ownRosterKeys).toHaveLength(1);
    expect(result.removed).toHaveLength(1);
    expect(result.removed[0]?.person).toBe("Jo Lindqvist");
    expect(result.recoveryBreaks).toHaveLength(1);
    expect(result.recoveryBreaks[0]?.environmentLabel).toBe("Maya’s MacBook");
  });
});

describe("unsigned messages sorting and grouping", () => {
  const item = (id: string, sentAt: string): UnsignedMessageSummary => ({
    environmentId: ENV_SERVER,
    threadId: ThreadId.make("thr-1"),
    threadTitle: "Photo upload",
    messageId: MessageId.make(id),
    text: `Message ${id}`,
    sentAt,
    clientSurface: "mobile",
    creationSource: "mobile",
    attachmentCount: 0,
  });

  it("merges, deduplicates, sorts newest first, and groups by day heading", () => {
    const older = item("m1", "2026-12-24T10:00:00.000Z");
    const newer = item("m2", "2026-12-25T15:00:00.000Z");
    const sorted = sortUnsignedMessagesNewestFirst([[older, newer], [newer]]);
    expect(sorted.map((entry) => entry.messageId)).toEqual([
      MessageId.make("m2"),
      MessageId.make("m1"),
    ]);

    const grouped = groupUnsignedMessagesByDay(sorted, (iso) => iso.slice(0, 10));
    expect(grouped.map((group) => group.heading)).toEqual(["2026-12-25", "2026-12-24"]);
  });
});

describe("signing key removal", () => {
  const key = makeLocalKey();
  const second = makeLocalKey({ fingerprint: FP_OTHER, publicKey: "second", isDefault: false });
  const removal = makeSignedEntry({
    kind: "key-remove",
    signedBy: key.fingerprint,
    publicKey: key.publicKey,
  });
  const pinned = {
    person: key.person,
    github: [key.github],
    role: "person",
    publicKey: key.publicKey,
    fingerprint: key.fingerprint,
    manuallyPinned: true,
    pinnedAt: key.createdAt,
  } as const;
  const after = makeRoster({ keys: [{ ...pinned, removedAt: removal.createdAt }], log: [removal] });
  const pin = {
    kind: "key-add",
    pinned: true,
    person: key.person,
    github: [key.github],
    role: "person",
    publicKey: key.publicKey,
    createdAt: key.createdAt,
    armored: null,
    signedBy: null,
  } as const;
  const remote = makeRoster({ keys: [pinned], log: [pin] });
  const samKey = makeLocalKey({
    fingerprint: FP_SAM,
    person: "Sam Rivera",
    github: "sam-dev",
    publicKey: "sam-pub",
  });
  const bridge = (initial = makeRoster()) => {
    let local = initial;
    return {
      getLocalRoster: async () => local,
      signRosterEntry: vi.fn(
        async ({ signingFingerprint, ...input }: DesktopSignRosterEntryInput) =>
          ({
            is: "signed",
            entry: makeSignedEntry({
              ...input,
              createdAt: input.createdAt ?? removal.createdAt,
              signedBy: signingFingerprint ?? FP_MAYA,
              armored: `sig:${input.kind}:${signingFingerprint ?? FP_MAYA}:${input.publicKey}`,
            }),
          }) as const,
      ),
      syncLocalRoster: vi.fn(async (entries: readonly RosterEntry[]) => {
        for (const entry of entries) {
          if (!entry.pinned && !trustsKey(local, entry.signedBy)) continue;
          const target = [key, second, samKey].find(
            (candidate) => candidate.publicKey === entry.publicKey,
          );
          if (!target || (entry.kind === "key-remove" && !trustsKey(local, target.fingerprint)))
            continue;
          const keys = local.keys.filter((item) => item.fingerprint !== target.fingerprint);
          const next = {
            ...pinned,
            fingerprint: target.fingerprint,
            publicKey: target.publicKey,
            manuallyPinned: entry.pinned === true,
            ...(entry.kind === "key-remove" ? { removedAt: entry.createdAt } : {}),
          };
          local = makeRoster({ keys: [...keys, next], log: [...local.log, entry] });
        }
        return local;
      }),
      deleteKey: vi.fn(async () => ({
        supported: true,
        keys: [],
        defaultFingerprint: null,
        projectKeyOverrides: {},
      })),
    };
  };

  it("deletes a never-pinned key without signing even if a machine is offline", async () => {
    const mac = bridge();
    const deliver = vi.fn();
    await removeSigningKey(mac, key, [makeRoster(), null], deliver, "not saved");
    expect(mac.signRosterEntry).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(mac.deleteKey).toHaveBeenCalledExactlyOnceWith(key.fingerprint);
  });

  it("retains a trusted key on refused signing or local replay", async () => {
    const mac = bridge(remote);
    const send = vi.fn();
    await expect(
      removeSigningKey(
        { ...mac, signRosterEntry: async () => ({ is: "failed", message: "Touch ID cancelled" }) },
        key,
        [null],
        send,
        "not saved",
      ),
    ).rejects.toThrow("Touch ID cancelled");
    await expect(
      removeSigningKey(
        { ...mac, syncLocalRoster: async () => mac.getLocalRoster() },
        key,
        [null],
        send,
        "not saved",
      ),
    ).rejects.toThrow("not saved");
    expect(send).not.toHaveBeenCalled();
    expect(mac.deleteKey).not.toHaveBeenCalled();
  });

  it("imports a machine-only pin before self-removal, persists it before delivery and deletes last", async () => {
    const mac = bridge();
    const deliver = vi.fn(async (entry: SignedRosterEntry) => {
      expect((await mac.getLocalRoster()).log).toEqual([pin, entry]);
      expect(mac.deleteKey).not.toHaveBeenCalled();
    });
    await removeSigningKey(mac, key, [null, remote], deliver, "not saved");
    expect(mac.syncLocalRoster).toHaveBeenNthCalledWith(1, remote.log);
    expect(mac.signRosterEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "key-remove",
        publicKey: key.publicKey,
        signingFingerprint: key.fingerprint,
      }),
    );
    expect(deliver).toHaveBeenCalledOnce();
    expect(mac.deleteKey).toHaveBeenCalledExactlyOnceWith(key.fingerprint);
  });

  it("does not delete or sign when Touch ID refuses the machine-only pin", async () => {
    const mac = bridge();
    mac.syncLocalRoster.mockRejectedValueOnce(new Error("Touch ID cancelled"));
    await expect(removeSigningKey(mac, key, [remote], vi.fn(), "not saved")).rejects.toThrow(
      "Touch ID cancelled",
    );
    expect(mac.signRosterEntry).not.toHaveBeenCalled();
    expect(mac.deleteKey).not.toHaveBeenCalled();
  });

  it("saves the second key’s signed addition locally before sending, and never sends a rejected add", async () => {
    const mac = bridge(remote);
    const send = vi.fn(async (entry: SignedRosterEntry) => {
      expect((await mac.getLocalRoster()).log).toEqual([pin, entry]);
      expect(trustsKey(await mac.getLocalRoster(), second.fingerprint)).toBe(true);
    });
    await addSigningKey(mac, second, key.fingerprint, send, "not saved");
    expect(send).toHaveBeenCalledOnce();
    await expect(
      addSigningKey(bridge(), second, key.fingerprint, send, "not saved"),
    ).rejects.toThrow("not saved");
    expect(send).toHaveBeenCalledOnce();
  });

  it("recovers only matching acknowledged pins after reopening, never a removed key", () => {
    expect(pendingLocalPin(makeRoster(), [remote], [key])).toEqual(pin);
    expect(pendingLocalPin(after, [remote], [key])).toBeNull();
    expect(pendingLocalPin(makeRoster(), [remote], [second])).toBeNull();
    expect(
      pendingLocalPin(makeRoster(), [{ ...remote, log: [{ ...pin, publicKey: "other" }] }], [key]),
    ).toBeNull();
  });
  it("uses only a trusted project signing key, without guessing when the project is unknown", () => {
    const projectId = ProjectId.make("work");
    const state = {
      supported: true,
      keys: [key, second],
      defaultFingerprint: key.fingerprint,
      projectKeyOverrides: { [projectId]: second.fingerprint },
    };
    const both = {
      ...remote,
      keys: [pinned, { ...pinned, fingerprint: second.fingerprint, publicKey: second.publicKey }],
    };
    expect(confirmationKey(state, projectId, both)).toBe(second);
    expect(confirmationKey(state, undefined, both)).toBeNull();
    expect(confirmationKey(state, projectId, remote)).toBeNull();
    expect(confirmationKey(state, ProjectId.make("other"), remote)).toBe(key);
  });
  it("saves People adds and tracks a removal by the person's key, not the signer", async () => {
    const mac = bridge(remote);
    const person = { ...second, github: ["sam-dev"] };
    const added = await savePersonChange(
      mac,
      person,
      "key-add",
      key.fingerprint,
      remote,
      "not saved",
    );
    const both = await mac.getLocalRoster();
    expect(both.log).toContainEqual(added);
    const removed = await savePersonChange(
      mac,
      person,
      "key-remove",
      key.fingerprint,
      both,
      "not saved",
    );
    expect(savedRemovals(await mac.getLocalRoster())).toEqual([
      { entry: removed, fingerprint: second.fingerprint },
    ]);
    const refused = bridge(remote);
    refused.syncLocalRoster.mockRejectedValueOnce(new Error("not saved"));
    await expect(
      savePersonChange(refused, person, "key-add", key.fingerprint, remote, "not saved"),
    ).rejects.toThrow("not saved");
  });
  it("imports the signer's pin for a second account and ignores unreachable changes", async () => {
    const mac = bridge();
    const send = vi.fn();
    await addSigningKey(mac, second, key.fingerprint, send, "not saved", remote);
    expect(send).toHaveBeenCalledOnce();
    expect(
      missingSignedEntriesForRoster(remote, [makeSignedEntry({ signedBy: FP_OTHER })]),
    ).toEqual([]);
    expect(
      missingSignedEntriesForRoster(remote, [
        makeSignedEntry({ createdAt: "2020-01-01T00:00:00.000Z" }),
      ]),
    ).toEqual([]);
  });

  it("reuses a matching saved entry on another machine and re-signs when another machine trusts a different signer", async () => {
    const machineB = makeRoster({
      keys: [
        {
          fingerprint: second.fingerprint,
          person: second.person,
          github: [second.github],
          role: "person",
          publicKey: second.publicKey,
          pinnedAt: "2026-12-01T00:00:00.000Z",
          manuallyPinned: true,
        },
      ],
      log: [
        {
          kind: "key-add",
          pinned: true,
          person: second.person,
          github: [second.github],
          role: "person",
          publicKey: second.publicKey,
          signedBy: null,
          armored: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    const person = {
      person: "Sam Rivera",
      github: ["sam-dev"],
      fingerprint: FP_SAM,
      publicKey: "sam-pub",
    };
    const mac = bridge(remote);
    const addedA = await savePersonChange(mac, person, "key-add", key.fingerprint, remote, "err");
    expect(mac.signRosterEntry).toHaveBeenCalledTimes(1);

    const reused = await savePersonChange(mac, person, "key-add", key.fingerprint, remote, "err");
    expect(reused).toEqual(addedA);
    expect(mac.signRosterEntry).toHaveBeenCalledTimes(1);

    const addedB = await savePersonChange(
      mac,
      person,
      "key-add",
      second.fingerprint,
      machineB,
      "err",
    );
    expect(addedB.signedBy).toBe(second.fingerprint);
    expect(mac.signRosterEntry).toHaveBeenCalledTimes(2);

    const remoteWithSam = {
      ...remote,
      keys: [
        ...remote.keys,
        {
          ...person,
          role: "person" as const,
          pinnedAt: "2026-12-01T00:05:00.000Z",
          manuallyPinned: false,
          signedBy: key.fingerprint,
        },
      ],
    };
    const machineBWithSam = {
      ...machineB,
      keys: [
        ...machineB.keys,
        {
          ...person,
          role: "person" as const,
          pinnedAt: "2026-12-01T00:05:00.000Z",
          manuallyPinned: false,
          signedBy: second.fingerprint,
        },
      ],
    };
    const removedA = await savePersonChange(
      mac,
      person,
      "key-remove",
      key.fingerprint,
      remoteWithSam,
      "err",
    );
    expect(removedA.signedBy).toBe(key.fingerprint);
    const removedB = await savePersonChange(
      mac,
      person,
      "key-remove",
      second.fingerprint,
      machineBWithSam,
      "err",
    );
    expect(removedB.signedBy).toBe(second.fingerprint);
  });

  it("uses the second trusted key for a new key, but requires recovery after the last removal", () => {
    const next = makeLocalKey({ fingerprint: FP_SAM, publicKey: "new" });
    const both = {
      ...after,
      keys: [
        ...after.keys,
        { ...pinned, fingerprint: second.fingerprint, publicKey: second.publicKey },
      ],
    };
    expect(signerForRoster(both, [next, second])).toBe(second);
    expect(signerForRoster(after, [next])).toBeUndefined();
    const classify = (roster: IdentityRosterSnapshot) =>
      classifyMachinePinState({
        environmentId: ENV_MAC,
        label: "Studio",
        connected: true,
        supportsSignedMessages: true,
        canPin: true,
        canWriteSettings: true,
        signedMessagesOnly: false,
        managedPolicy: undefined,
        roster,
        rosterLoading: false,
        localKeyFingerprints: new Set([second.fingerprint, next.fingerprint]),
        allSignedEntries: [],
        pinError: null,
      });
    expect(classify(both)).toEqual({ kind: "pinned", hasRecoveryBreak: false });
    expect(classify(after).kind).toBe("different_key");
    expect(
      classify({
        ...after,
        keys: [{ ...pinned, fingerprint: next.fingerprint, publicKey: next.publicKey }],
        hasRecoveryBreak: true,
      }),
    ).toEqual({ kind: "pinned", hasRecoveryBreak: true });
  });
});
