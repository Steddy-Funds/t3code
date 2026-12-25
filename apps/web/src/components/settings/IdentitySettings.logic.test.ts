import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type DesktopSigningKeyInfo,
  type IdentityRosterSnapshot,
  type ManagedPolicySummary,
  type SignedRosterEntry,
  type UnsignedMessageSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  aggregateRosterPeople,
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
        { environmentId: ENV_OTHER, label: "build-box", snapshot: null },
      ],
      ownFingerprints: new Set([FP_MAYA]),
    });

    expect(result.people).toHaveLength(1);
    expect(result.people[0]?.person).toBe("Sam Rivera");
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
