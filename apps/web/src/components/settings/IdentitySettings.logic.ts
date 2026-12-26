import {
  isManagedSettingPath,
  type DesktopIdentityBridge,
  type DesktopSigningKeyInfo,
  type DesktopSigningKeysState,
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type ManagedPolicySummary,
  type ProjectId,
  type RosterEntry,
  type RosterKey,
  type SignedRosterEntry,
  type UnsignedMessageSummary,
} from "@t3tools/contracts";

export const GITHUB_NEW_GPG_KEY_URL = "https://github.com/settings/gpg/new";
export const GITHUB_KEYS_URL = "https://github.com/settings/keys";

export function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/gu, "").toUpperCase();
}

function normalizePublicKey(publicKey: string): string {
  return publicKey.trim().replaceAll("\r", "");
}

export function formatFingerprintFull(fingerprint: string): string {
  const clean = normalizeFingerprint(fingerprint);
  return clean.replace(/(.{4})(?=.)/gu, "$1 ");
}

export function formatFingerprintLines(
  fingerprint: string,
): readonly [string, string] | readonly [string] {
  const clean = normalizeFingerprint(fingerprint);
  if (clean.length === 40) {
    return [formatFingerprintFull(clean.slice(0, 20)), formatFingerprintFull(clean.slice(20))];
  }
  return [formatFingerprintFull(clean)];
}

export function formatFingerprintShort(fingerprint: string): string {
  const clean = normalizeFingerprint(fingerprint);
  const tail = clean.length > 16 ? clean.slice(-16) : clean;
  return formatFingerprintFull(tail);
}

export function normalizeGitHubUsername(value: string): string {
  return value.trim().replace(/^@+/u, "");
}

export function isValidGitHubUsername(value: string): boolean {
  const clean = normalizeGitHubUsername(value);
  return (
    clean.length > 0 &&
    clean.length <= 39 &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/u.test(clean)
  );
}

function rosterEntryKey(entry: RosterEntry): string {
  if (entry.armored !== null) {
    return `${entry.kind}:${entry.createdAt}:${entry.signedBy}:${entry.armored}`;
  }
  return `pin:${entry.createdAt}:${entry.publicKey}`;
}

function isSignedRosterEntry(entry: RosterEntry): entry is SignedRosterEntry {
  return entry.pinned !== true && entry.signedBy !== null && entry.armored !== null;
}

export function activeRosterKeys(
  snapshot: IdentityRosterSnapshot | null,
): ReadonlyArray<RosterKey> {
  if (snapshot === null) return [];
  return snapshot.keys.filter((key) => key.removedAt === undefined);
}

export function trustsKey(roster: IdentityRosterSnapshot | null, fingerprint: string) {
  return activeRosterKeys(roster).some(
    (key) => normalizeFingerprint(key.fingerprint) === normalizeFingerprint(fingerprint),
  );
}

export function signerForRoster(
  roster: IdentityRosterSnapshot | null,
  keys: readonly DesktopSigningKeyInfo[],
) {
  return keys.find((key) => trustsKey(roster, key.fingerprint));
}

export function confirmationKey(
  state: DesktopSigningKeysState,
  projectId: ProjectId | undefined,
  roster: IdentityRosterSnapshot | null,
) {
  if (!projectId && Object.keys(state.projectKeyOverrides).length > 0) return null;
  const fingerprint =
    (projectId && state.projectKeyOverrides[projectId]) ??
    state.defaultFingerprint ??
    state.keys.find((key) => key.isDefault)?.fingerprint ??
    null;
  if (!fingerprint || !trustsKey(roster, fingerprint)) return null;
  return (
    state.keys.find(
      (key) => normalizeFingerprint(key.fingerprint) === normalizeFingerprint(fingerprint),
    ) ?? null
  );
}

export function pendingLocalPin(
  local: IdentityRosterSnapshot | null,
  machines: readonly (IdentityRosterSnapshot | null)[],
  keys: readonly DesktopSigningKeyInfo[],
) {
  if (!local) return null;
  for (const key of keys) {
    if (
      local.keys.some(
        (item) => normalizeFingerprint(item.fingerprint) === normalizeFingerprint(key.fingerprint),
      )
    )
      continue;
    for (const machine of machines) {
      if (!machine || !trustsKey(machine, key.fingerprint)) continue;
      const pin = machine.log.findLast(
        (item) =>
          item.pinned === true &&
          normalizePublicKey(item.publicKey) === normalizePublicKey(key.publicKey),
      );
      if (pin?.pinned) return pin;
    }
  }
  return null;
}

export function savedRemovals(roster: IdentityRosterSnapshot) {
  return roster.keys.flatMap((key) => {
    if (!key.removedAt) return [];
    const entry = roster.log.find(
      (item) =>
        item.kind === "key-remove" &&
        item.createdAt === key.removedAt &&
        normalizePublicKey(item.publicKey) === normalizePublicKey(key.publicKey),
    );
    return entry && isSignedRosterEntry(entry) ? [{ entry, fingerprint: key.fingerprint }] : [];
  });
}

export type RosterPerson = Pick<RosterKey, "person" | "github" | "publicKey" | "fingerprint">;

function canChainOnSnapshot(
  entry: SignedRosterEntry,
  snapshot: IdentityRosterSnapshot | null,
): boolean {
  if (snapshot === null) return false;
  const signer = activeRosterKeys(snapshot).find(
    (key) => normalizeFingerprint(key.fingerprint) === normalizeFingerprint(entry.signedBy),
  );
  if (
    !signer ||
    signer.role !== "person" ||
    Date.parse(signer.pinnedAt) > Date.parse(entry.createdAt)
  )
    return false;
  const target = snapshot.keys.find(
    (key) => normalizePublicKey(key.publicKey) === normalizePublicKey(entry.publicKey),
  );
  if (entry.kind === "key-remove") {
    return (
      target !== undefined &&
      target.removedAt === undefined &&
      Date.parse(target.pinnedAt) <= Date.parse(entry.createdAt)
    );
  }
  return (
    target === undefined ||
    (target.removedAt !== undefined && Date.parse(target.removedAt) < Date.parse(entry.createdAt))
  );
}

export async function savePersonChange(
  bridge: Pick<DesktopIdentityBridge, "signRosterEntry" | "syncLocalRoster" | "getLocalRoster">,
  person: RosterPerson,
  kind: "key-add" | "key-remove",
  signingFingerprint: string,
  remote: IdentityRosterSnapshot | null,
  failure: string,
) {
  let local = await bridge.getLocalRoster();
  const targetFp = normalizeFingerprint(person.fingerprint);
  const signerFp = normalizeFingerprint(signingFingerprint);
  const removing = kind === "key-remove";
  const priorRemoval = savedRemovals(local).find(
    (change) => normalizeFingerprint(change.fingerprint) === targetFp,
  );
  if (removing && priorRemoval && canChainOnSnapshot(priorRemoval.entry, remote)) {
    return priorRemoval.entry;
  }
  if (!removing && trustsKey(local, person.fingerprint)) {
    const priorAdd = local.log.findLast(
      (entry): entry is SignedRosterEntry =>
        isSignedRosterEntry(entry) &&
        entry.kind === "key-add" &&
        normalizeFingerprint(entry.signedBy) === signerFp &&
        normalizePublicKey(entry.publicKey) === normalizePublicKey(person.publicKey) &&
        entry.person === person.person &&
        entry.github.length === person.github.length &&
        entry.github.every((handle, index) => handle === person.github[index]),
    );
    if (priorAdd && canChainOnSnapshot(priorAdd, remote)) {
      return priorAdd;
    }
  }
  if (
    remote &&
    (!trustsKey(local, signingFingerprint) ||
      (removing && !priorRemoval && !trustsKey(local, person.fingerprint)))
  ) {
    local = await bridge.syncLocalRoster(remote.log);
  }
  if (!trustsKey(local, signingFingerprint)) throw new Error(failure);
  const signed = await bridge.signRosterEntry({
    kind,
    person: person.person,
    github: person.github,
    role: "person",
    publicKey: person.publicKey,
    signingFingerprint,
  });
  if (signed.is !== "signed") throw new Error(signed.is === "failed" ? signed.message : failure);
  const saved = await bridge.syncLocalRoster([signed.entry]);
  if (removing) {
    if (
      !savedRemovals(saved).some((change) => normalizeFingerprint(change.fingerprint) === targetFp)
    )
      throw new Error(failure);
  } else if (
    !trustsKey(saved, person.fingerprint) ||
    !saved.log.some((entry) => entry.armored === signed.entry.armored)
  ) {
    throw new Error(failure);
  }
  return signed.entry;
}

export async function addSigningKey(
  bridge: Pick<DesktopIdentityBridge, "signRosterEntry" | "syncLocalRoster" | "getLocalRoster">,
  key: DesktopSigningKeyInfo,
  signingFingerprint: string,
  deliver: (entry: SignedRosterEntry) => Promise<void>,
  failure: string,
  remote: IdentityRosterSnapshot | null = null,
) {
  const entry = await savePersonChange(
    bridge,
    { ...key, github: [key.github] },
    "key-add",
    signingFingerprint,
    remote,
    failure,
  );
  await deliver(entry);
}

export async function removeSigningKey(
  bridge: Pick<
    DesktopIdentityBridge,
    "getLocalRoster" | "signRosterEntry" | "syncLocalRoster" | "deleteKey"
  >,
  key: DesktopSigningKeyInfo,
  rosters: readonly (IdentityRosterSnapshot | null)[],
  deliver: (entry: SignedRosterEntry) => Promise<void>,
  failure: string,
) {
  const local = await bridge.getLocalRoster();
  const remote = rosters.find((roster) => trustsKey(roster, key.fingerprint));
  const trustedHere = trustsKey(local, key.fingerprint);
  if (trustedHere || remote) {
    let removal = savedRemovals(local).find(
      (change) =>
        normalizeFingerprint(change.fingerprint) === normalizeFingerprint(key.fingerprint) &&
        normalizeFingerprint(change.entry.signedBy) === normalizeFingerprint(key.fingerprint),
    )?.entry;
    if (!removal) {
      if (!trustedHere && remote) {
        const imported = await bridge.syncLocalRoster(remote.log);
        if (!trustsKey(imported, key.fingerprint)) throw new Error(failure);
      }
      const signed = await bridge.signRosterEntry({
        kind: "key-remove",
        person: key.person,
        github: [key.github],
        role: "person",
        publicKey: key.publicKey,
        signingFingerprint: key.fingerprint,
      });
      if (signed.is !== "signed")
        throw new Error(signed.is === "failed" ? signed.message : failure);
      const saved = await bridge.syncLocalRoster([signed.entry]);
      removal = savedRemovals(saved).find(
        (change) =>
          change.entry.armored === signed.entry.armored &&
          normalizeFingerprint(change.fingerprint) === normalizeFingerprint(key.fingerprint),
      )?.entry;
      if (!removal) throw new Error(failure);
    }
    await deliver(removal);
  }
  return bridge.deleteKey(key.fingerprint);
}

export function collectAllSignedEntries(
  snapshots: ReadonlyArray<IdentityRosterSnapshot | null>,
): ReadonlyArray<SignedRosterEntry> {
  const byKey = new Map<string, SignedRosterEntry>();
  for (const snapshot of snapshots) {
    if (snapshot === null) continue;
    for (const entry of snapshot.log) {
      if (!isSignedRosterEntry(entry)) continue;
      const key = rosterEntryKey(entry);
      if (!byKey.has(key)) {
        byKey.set(key, entry);
      }
    }
  }
  return [...byKey.values()].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

export function missingSignedEntriesForRoster(
  snapshot: IdentityRosterSnapshot | null,
  allSignedEntries: ReadonlyArray<SignedRosterEntry>,
): ReadonlyArray<SignedRosterEntry> {
  if (snapshot === null || activeRosterKeys(snapshot).length === 0) return [];
  const present = new Set(snapshot.log.map(rosterEntryKey));
  return allSignedEntries.filter(
    (entry) => !present.has(rosterEntryKey(entry)) && canChainOnSnapshot(entry, snapshot),
  );
}

export type MachinePinState =
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" }
  | { readonly kind: "offline" }
  | { readonly kind: "too_old" }
  | { readonly kind: "no_permission" }
  | { readonly kind: "not_pinned" }
  | { readonly kind: "different_key"; readonly pinnedFingerprints: ReadonlyArray<string> }
  | { readonly kind: "behind"; readonly behindCount: number; readonly hasRecoveryBreak: boolean }
  | { readonly kind: "pinned"; readonly hasRecoveryBreak: boolean }
  | { readonly kind: "error"; readonly message: string; readonly retryable: boolean };

export type SignedOnlyLockReason =
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" }
  | { readonly kind: "managed"; readonly organization: string }
  | { readonly kind: "offline" }
  | { readonly kind: "too_old" }
  | { readonly kind: "no_permission" }
  | { readonly kind: "roster_empty" }
  | null;

export interface MachineIdentityInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly supportsSignedMessages: boolean;
  readonly canPin: boolean;
  readonly canWriteSettings: boolean;
  readonly signedMessagesOnly: boolean;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly roster: IdentityRosterSnapshot | null;
  readonly rosterLoading: boolean;
  readonly localKeyFingerprints: ReadonlySet<string>;
  readonly allSignedEntries: ReadonlyArray<SignedRosterEntry>;
  readonly pinError: string | null;
}

export function classifySignedOnlyLock(input: {
  readonly connected: boolean;
  readonly supportsSignedMessages: boolean;
  readonly canWriteSettings: boolean;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly roster: IdentityRosterSnapshot | null;
  readonly rosterLoading?: boolean;
}): SignedOnlyLockReason {
  if (input.connected && input.supportsSignedMessages) {
    if (input.roster === null) return { kind: input.rosterLoading ? "loading" : "unavailable" };
    if (activeRosterKeys(input.roster).length === 0) return { kind: "roster_empty" };
  }
  if (
    input.managedPolicy !== undefined &&
    isManagedSettingPath(input.managedPolicy, "signedMessagesOnly")
  ) {
    return { kind: "managed", organization: input.managedPolicy.organization };
  }
  if (!input.connected) return { kind: "offline" };
  if (!input.supportsSignedMessages) return { kind: "too_old" };
  if (!input.canWriteSettings) return { kind: "no_permission" };

  return null;
}

export function classifyMachinePinState(input: MachineIdentityInput): MachinePinState {
  if (!input.connected) return { kind: "offline" };
  if (!input.supportsSignedMessages) return { kind: "too_old" };

  if (input.roster === null) return { kind: input.rosterLoading ? "loading" : "unavailable" };

  const activeKeys = activeRosterKeys(input.roster);
  if (activeKeys.length === 0) {
    if (!input.canPin) return { kind: "no_permission" };
    if (input.roster.log.length > 0) return { kind: "different_key", pinnedFingerprints: [] };
    if (input.pinError !== null) return { kind: "error", message: input.pinError, retryable: true };
    return { kind: "not_pinned" };
  }

  if (input.localKeyFingerprints.size > 0) {
    const matchesLocalKey = activeKeys.some((key) =>
      input.localKeyFingerprints.has(normalizeFingerprint(key.fingerprint)),
    );
    if (!matchesLocalKey) {
      if (!input.canPin) return { kind: "no_permission" };
      return {
        kind: "different_key",
        pinnedFingerprints: activeKeys.map((key) => normalizeFingerprint(key.fingerprint)),
      };
    }
  }

  const missing = missingSignedEntriesForRoster(input.roster, input.allSignedEntries);
  const hasRecoveryBreak = input.roster?.hasRecoveryBreak === true;
  if (missing.length > 0) {
    return { kind: "behind", behindCount: missing.length, hasRecoveryBreak };
  }
  return { kind: "pinned", hasRecoveryBreak };
}

export function isLostKeyState(input: {
  readonly canManageKeysLocally: boolean;
  readonly localKeys: ReadonlyArray<DesktopSigningKeyInfo>;
  readonly rosters: ReadonlyArray<IdentityRosterSnapshot | null>;
}): boolean {
  if (!input.canManageKeysLocally) return false;
  const pinnedFingerprints = new Set<string>();
  for (const snapshot of input.rosters) {
    for (const key of activeRosterKeys(snapshot)) {
      pinnedFingerprints.add(normalizeFingerprint(key.fingerprint));
    }
  }
  if (pinnedFingerprints.size === 0) return false;
  const localFingerprints = new Set(
    input.localKeys.map((key) => normalizeFingerprint(key.fingerprint)),
  );
  for (const pinned of pinnedFingerprints) {
    if (localFingerprints.has(pinned)) return false;
  }
  return true;
}

export interface AggregatedRosterPerson {
  readonly fingerprint: string;
  readonly person: string;
  readonly github: ReadonlyArray<string>;
  readonly publicKey: string;
  readonly pinnedAt: string;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly missing: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly signingFingerprint: string | undefined;
  }>;
}

export interface AggregatedRemovedKey {
  readonly fingerprint: string;
  readonly person: string;
  readonly github: ReadonlyArray<string>;
  readonly removedAt: string;
  readonly signedBy: string | undefined;
  readonly environmentLabels: ReadonlyArray<string>;
}

export interface RecoveryBreakRecord {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly person: string;
  readonly github: ReadonlyArray<string>;
  readonly createdAt: string;
}

export function aggregateRosterPeople(input: {
  readonly machineRosters: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly snapshot: IdentityRosterSnapshot | null;
  }>;
  readonly ownFingerprints: ReadonlySet<string>;
}): {
  readonly people: ReadonlyArray<AggregatedRosterPerson>;
  readonly ownRosterKeys: ReadonlyArray<RosterKey>;
  readonly removed: ReadonlyArray<AggregatedRemovedKey>;
  readonly recoveryBreaks: ReadonlyArray<RecoveryBreakRecord>;
} {
  const peopleByFp = new Map<
    string,
    {
      fingerprint: string;
      person: string;
      github: string[];
      publicKey: string;
      pinnedAt: string;
      environmentIds: EnvironmentId[];
    }
  >();
  const ownByFp = new Map<string, RosterKey>();
  const removedByFp = new Map<
    string,
    {
      fingerprint: string;
      person: string;
      github: string[];
      removedAt: string;
      signedBy: string | undefined;
      environmentLabels: string[];
    }
  >();
  const recoveryBreaks: RecoveryBreakRecord[] = [];

  for (const { environmentId, label, snapshot } of input.machineRosters) {
    if (snapshot === null) continue;
    let seenManualPin = false;
    for (const entry of snapshot.log) {
      if (entry.pinned === true) {
        if (seenManualPin) {
          recoveryBreaks.push({
            environmentId,
            environmentLabel: label,
            person: entry.person,
            github: entry.github,
            createdAt: entry.createdAt,
          });
        }
        seenManualPin = true;
      }
    }

    for (const key of snapshot.keys) {
      if (key.role !== "person") continue;
      const fp = normalizeFingerprint(key.fingerprint);
      if (key.removedAt !== undefined) {
        const existing = removedByFp.get(fp);
        if (existing) {
          if (!existing.environmentLabels.includes(label)) {
            existing.environmentLabels.push(label);
          }
          if (key.removedAt > existing.removedAt) {
            existing.removedAt = key.removedAt;
          }
        } else {
          removedByFp.set(fp, {
            fingerprint: fp,
            person: key.person,
            github: [...key.github],
            removedAt: key.removedAt,
            signedBy: key.signedBy,
            environmentLabels: [label],
          });
        }
        continue;
      }

      if (input.ownFingerprints.has(fp)) {
        if (!ownByFp.has(fp)) ownByFp.set(fp, key);
        continue;
      }

      const existing = peopleByFp.get(fp);
      if (existing) {
        if (!existing.environmentIds.includes(environmentId)) {
          existing.environmentIds.push(environmentId);
        }
        for (const handle of key.github) {
          if (!existing.github.includes(handle)) existing.github.push(handle);
        }
      } else {
        peopleByFp.set(fp, {
          fingerprint: fp,
          person: key.person,
          github: [...key.github],
          publicKey: key.publicKey,
          pinnedAt: key.pinnedAt,
          environmentIds: [environmentId],
        });
      }
    }
  }

  const pinned = input.machineRosters.flatMap(({ environmentId, label, snapshot }) => {
    const active = activeRosterKeys(snapshot);
    if (active.length === 0) return [];
    const signingFingerprint = active.find((key) =>
      input.ownFingerprints.has(normalizeFingerprint(key.fingerprint)),
    )?.fingerprint;
    return [{ environmentId, label, signingFingerprint }];
  });
  return {
    people: [...peopleByFp.values()]
      .map((person) => ({
        ...person,
        missing: pinned.filter(
          ({ environmentId }) => !person.environmentIds.includes(environmentId),
        ),
      }))
      .toSorted((left, right) => left.person.localeCompare(right.person)),
    ownRosterKeys: [...ownByFp.values()],
    removed: [...removedByFp.values()].toSorted((left, right) =>
      right.removedAt.localeCompare(left.removedAt),
    ),
    recoveryBreaks: recoveryBreaks.toSorted((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    ),
  };
}

export function personInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1).toUpperCase() : "?";
}

export function sortUnsignedMessagesNewestFirst(
  pages: ReadonlyArray<ReadonlyArray<UnsignedMessageSummary>>,
): ReadonlyArray<UnsignedMessageSummary> {
  const seen = new Set<string>();
  const merged: UnsignedMessageSummary[] = [];
  for (const items of pages) {
    for (const item of items) {
      const key = `${item.environmentId}:${item.threadId}:${item.messageId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged.toSorted((left, right) => right.sentAt.localeCompare(left.sentAt));
}

export function groupUnsignedMessagesByDay(
  items: ReadonlyArray<UnsignedMessageSummary>,
  formatDay: (isoDate: string) => string,
): ReadonlyArray<{
  readonly heading: string;
  readonly items: ReadonlyArray<UnsignedMessageSummary>;
}> {
  const groups: Array<{ heading: string; items: UnsignedMessageSummary[] }> = [];
  for (const item of items) {
    const heading = formatDay(item.sentAt);
    const last = groups.at(-1);
    if (last && last.heading === heading) {
      last.items.push(item);
    } else {
      groups.push({ heading, items: [item] });
    }
  }
  return groups;
}

export function classifyPinErrorCode(error: unknown): string | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return null;
}
