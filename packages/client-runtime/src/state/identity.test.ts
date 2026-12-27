import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  type IdentityRosterSnapshot,
  type RosterKey,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  activeRosterPerson,
  aggregateRosterPeople,
  canChainOnSnapshot,
  collectAllSignedEntries,
  isValidGitHubUsername,
  missingSignedEntriesForRoster,
  savedRemovals,
  signerForRoster,
} from "./identity.ts";

const anchor: RosterKey = {
  fingerprint: "AB".repeat(20),
  person: "Lin",
  github: ["lin-dev", "LinWork"],
  role: "person",
  publicKey: "lin",
  pinnedAt: "2026-12-10T00:00:00.000Z",
  manuallyPinned: true,
};
const snapshot: IdentityRosterSnapshot = {
  ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  keys: [anchor],
  log: [
    {
      kind: "key-add",
      pinned: true,
      ...anchor,
      signedBy: null,
      armored: null,
      createdAt: anchor.pinnedAt,
    },
  ],
};
const added: SignedRosterEntry = {
  kind: "key-add",
  person: "Maya",
  github: ["maya"],
  publicKey: "maya",
  role: "person",
  createdAt: "2026-12-11T00:00:00.000Z",
  signedBy: anchor.fingerprint,
  armored: "add",
};

describe("shared identity roster", () => {
  it("matches the full fingerprint and any account alias only for active people", () => {
    const fp = anchor.fingerprint.toLowerCase();
    expect(activeRosterPerson(snapshot, fp, "LINWORK")).toBe(anchor);
    expect(activeRosterPerson(snapshot, fp.slice(-16), "linwork")).toBeUndefined();
    expect(activeRosterPerson(snapshot, fp, "someone-else")).toBeUndefined();
    for (const key of [
      { ...anchor, role: "agent" as const },
      { ...anchor, removedAt: added.createdAt },
    ]) {
      const roster = { ...snapshot, keys: [key] };
      expect(activeRosterPerson(roster, fp, "linwork")).toBeUndefined();
      expect(signerForRoster(roster, [anchor])).toBeUndefined();
    }
    expect(isValidGitHubUsername(" @lin-dev ")).toBe(true);
    expect(isValidGitHubUsername("lin--dev")).toBe(false);
  });

  it("plans signed history in order without replaying pins, duplicates or pre-anchor changes", () => {
    const removal = { ...added, kind: "key-remove" as const, publicKey: "lin", armored: "remove" };
    const early = { ...added, createdAt: "2026-12-09T00:00:00.000Z", armored: "old" };
    const entries = collectAllSignedEntries([
      { ...snapshot, log: [...snapshot.log, removal, early] },
      { ...snapshot, log: [added, removal] },
    ]);
    expect(entries).toEqual([early, added, removal]);
    expect(missingSignedEntriesForRoster(snapshot, entries)).toEqual([added, removal]);
    expect(missingSignedEntriesForRoster({ ...snapshot, log: [added] }, entries)).toEqual([
      removal,
    ]);
    expect(missingSignedEntriesForRoster(EMPTY_IDENTITY_ROSTER_SNAPSHOT, entries)).toEqual([]);
  });

  it("matches an inspected target by full fingerprint across differently armored exports", () => {
    const entry = { ...added, publicKey: "another export of lin" };
    expect(canChainOnSnapshot(entry, snapshot, anchor.fingerprint)).toBe(false);
    expect(canChainOnSnapshot({ ...entry, kind: "key-remove" }, snapshot, anchor.fingerprint)).toBe(
      true,
    );
    expect(
      canChainOnSnapshot({ ...entry, kind: "key-remove" }, snapshot, anchor.fingerprint.slice(-16)),
    ).toBe(false);
  });

  it("keeps revocation local to the destination and recovers the signed removal proof", () => {
    const fp = "C".repeat(40);
    const key = { ...anchor, ...added, fingerprint: fp, pinnedAt: added.createdAt };
    const removal = {
      ...added,
      kind: "key-remove" as const,
      armored: "remove",
      createdAt: "2026-12-12T00:00:00.000Z",
    };
    const revoked = {
      ...snapshot,
      log: [...snapshot.log, added, removal],
      keys: [anchor, { ...key, removedAt: removal.createdAt }],
    };
    const first = EnvironmentId.make("mac");
    const second = EnvironmentId.make("linux");
    const result = aggregateRosterPeople({
      ownFingerprints: new Set([anchor.fingerprint]),
      machineRosters: [
        { environmentId: first, label: "Mac", snapshot: { ...snapshot, keys: [anchor, key] } },
        { environmentId: second, label: "Linux", snapshot: revoked },
      ],
    });
    expect(result.people[0]?.environmentIds).toEqual([first]);
    expect(result.removed[0]?.environmentLabels).toEqual(["Linux"]);
    expect(savedRemovals(revoked)).toEqual([{ entry: removal, fingerprint: fp }]);
    expect(missingSignedEntriesForRoster(revoked, [added])).toEqual([]);
  });
});
