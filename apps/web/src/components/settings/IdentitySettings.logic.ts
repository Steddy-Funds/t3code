import {
  activeRosterKeys,
  canChainOnSnapshot,
  isSignedRosterEntry,
  missingSignedEntriesForRoster,
  normalizeFingerprint,
  normalizePublicKey,
  savedRemovals,
  trustsKey,
  type RosterPerson,
} from "@t3tools/client-runtime/state/identity";
import {
  isManagedSettingPath,
  type DesktopIdentityBridge,
  type DesktopSigningKeyInfo,
  type DesktopSigningKeysState,
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type ManagedPolicySummary,
  type ProjectId,
  type SignedRosterEntry,
  type UnsignedMessageSummary,
} from "@t3tools/contracts";

export {
  GITHUB_KEYS_URL,
  GITHUB_NEW_GPG_KEY_URL,
  activeRosterKeys,
  aggregateRosterPeople,
  collectAllSignedEntries,
  formatFingerprintFull,
  formatFingerprintLines,
  formatFingerprintShort,
  isLostKeyState,
  isValidGitHubUsername,
  missingSignedEntriesForRoster,
  normalizeFingerprint,
  normalizeGitHubUsername,
  pendingLocalPin,
  savedRemovals,
  signerForRoster,
  trustsKey,
  type AggregatedRemovedKey,
  type AggregatedRosterPerson,
  type RecoveryBreakRecord,
  type RosterPerson,
} from "@t3tools/client-runtime/state/identity";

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
