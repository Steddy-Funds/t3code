import {
  type EnvironmentId,
  type IdentityGetOverridesInput,
  type IdentityOverridesSnapshot,
  type IdentityResolveQuoteInput,
  type IdentityRosterSnapshot,
  type RosterEntry,
  type RosterKey,
  type SignedRosterEntry,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createGuardedEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export function createIdentityEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const rosterStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:identity:roster",
    tag: WS_METHODS.identitySubscribeRoster,
    idleTtlMs: 30_000,
  });
  const roster = (environmentId: EnvironmentId) => rosterStream({ environmentId, input: {} });
  const rosterValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): IdentityRosterSnapshot | null => {
      const state = get(roster(environmentId));
      return AsyncResult.isSuccess(state) ? state.value : null;
    }).pipe(Atom.withLabel(`environment-data:identity:roster-value:${environmentId}`)),
  );
  const overridesStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:identity:overrides",
    tag: WS_METHODS.identitySubscribeOverrides,
    idleTtlMs: 30_000,
  });
  const overrides = (environmentId: EnvironmentId) => overridesStream({ environmentId, input: {} });
  const overridesValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): IdentityOverridesSnapshot | null => {
      const state = get(overrides(environmentId));
      return AsyncResult.isSuccess(state) ? state.value : null;
    }).pipe(Atom.withLabel(`environment-data:identity:overrides-value:${environmentId}`)),
  );
  const getRoster = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:identity:get-roster",
    tag: WS_METHODS.identityGetRoster,
    staleTimeMs: 10_000,
  });
  const unsignedMessages = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:identity:unsigned-messages",
    tag: WS_METHODS.identityListUnsignedMessages,
    staleTimeMs: 10_000,
  });
  const refreshRoster = (
    { environmentId }: { environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(getRoster({ environmentId, input: {} }));
    });
  return {
    roster,
    rosterValue,
    overrides,
    overridesValue,
    getRoster,
    unsignedMessages,
    pinFirst: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:pin-first",
      tag: WS_METHODS.identityPinFirst,
      onSuccess: refreshRoster,
    }),
    appendRosterEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:append-roster-entry",
      tag: WS_METHODS.identityAppendRosterEntry,
      onSuccess: refreshRoster,
    }),
    syncRoster: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:sync-roster",
      tag: WS_METHODS.identitySyncRoster,
      onSuccess: refreshRoster,
    }),
    fetchGitHubKeys: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:fetch-github-keys",
      tag: WS_METHODS.identityFetchGitHubKeys,
    }),
    checkGitHubKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:check-github-key",
      tag: WS_METHODS.identityCheckGitHubKey,
    }),
    resolveQuote: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:identity:resolve-quote",
      staleTimeMs: 30_000,
      execute: (input: IdentityResolveQuoteInput) =>
        requestGuarded(WS_METHODS.identityResolveQuote, input),
    }),
    getSignedBlock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:get-signed-block",
      tag: WS_METHODS.identityGetSignedBlock,
    }),
    recordOverride: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:record-override",
      tag: WS_METHODS.identityRecordOverride,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(overrides(environmentId));
        }),
    }),
    getOverrides: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:identity:get-overrides",
      staleTimeMs: 10_000,
      execute: (input: IdentityGetOverridesInput) =>
        requestGuarded(WS_METHODS.identityGetOverrides, input),
    }),
    overrideHolders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:override-holders",
      tag: WS_METHODS.identityOverrideHolders,
    }),
    notifyOverride: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:notify-override",
      tag: WS_METHODS.identityNotifyOverride,
    }),
    getConfirmPayload: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:get-confirm-payload",
      tag: WS_METHODS.identityGetConfirmPayload,
    }),
    confirmMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:confirm-message",
      tag: WS_METHODS.identityConfirmMessage,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(unsignedMessages({ environmentId, input: {} }));
        }),
    }),
  };
}

export const GITHUB_NEW_GPG_KEY_URL = "https://github.com/settings/gpg/new";
export const GITHUB_KEYS_URL = "https://github.com/settings/keys";

export function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/gu, "").toUpperCase();
}

export function normalizePublicKey(publicKey: string): string {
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
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/u.test(clean);
}

function rosterEntryKey(entry: RosterEntry): string {
  if (entry.armored !== null) {
    return `${entry.kind}:${entry.createdAt}:${entry.signedBy}:${entry.armored}`;
  }
  return `pin:${entry.createdAt}:${entry.publicKey}`;
}

export function isSignedRosterEntry(entry: RosterEntry): entry is SignedRosterEntry {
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

export function activeRosterPerson(
  roster: IdentityRosterSnapshot | null,
  fingerprint: string,
  github?: string,
) {
  const fp = normalizeFingerprint(fingerprint);
  return roster?.keys.find(
    (key) =>
      key.role === "person" &&
      key.removedAt === undefined &&
      normalizeFingerprint(key.fingerprint) === fp &&
      (github === undefined ||
        key.github.some((name) => name.toLowerCase() === github.toLowerCase())),
  );
}

export function wasRevoked(roster: IdentityRosterSnapshot, fingerprint: string) {
  const fp = normalizeFingerprint(fingerprint);
  return roster.keys.some(
    (key) => normalizeFingerprint(key.fingerprint) === fp && key.removedAt !== undefined,
  );
}

export function signerForRoster<T extends { readonly fingerprint: string }>(
  roster: IdentityRosterSnapshot | null,
  keys: readonly T[],
) {
  return keys.find((key) => activeRosterPerson(roster, key.fingerprint));
}

export function pendingLocalPin(
  local: IdentityRosterSnapshot | null,
  machines: readonly (IdentityRosterSnapshot | null)[],
  keys: readonly Pick<RosterKey, "fingerprint" | "publicKey">[],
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

export function canChainOnSnapshot(
  entry: SignedRosterEntry,
  snapshot: IdentityRosterSnapshot | null,
  targetFingerprint?: string,
): boolean {
  if (snapshot === null) return false;
  const signer = activeRosterPerson(snapshot, entry.signedBy);
  if (!signer || Date.parse(signer.pinnedAt) > Date.parse(entry.createdAt)) return false;
  const target = snapshot.keys.find((key) =>
    targetFingerprint === undefined
      ? normalizePublicKey(key.publicKey) === normalizePublicKey(entry.publicKey)
      : normalizeFingerprint(key.fingerprint) === normalizeFingerprint(targetFingerprint),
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

export function compareSignedRosterEntries(left: SignedRosterEntry, right: SignedRosterEntry) {
  const byDate = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  if (byDate !== 0 || left.kind === right.kind) return byDate;
  return left.kind === "key-add" ? -1 : 1;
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
  return [...byKey.values()].sort(compareSignedRosterEntries);
}

export function missingSignedEntriesForRoster(
  snapshot: IdentityRosterSnapshot | null,
  allSignedEntries: ReadonlyArray<SignedRosterEntry>,
): ReadonlyArray<SignedRosterEntry> {
  if (snapshot === null || activeRosterKeys(snapshot).length === 0) return [];
  return unrecordedRosterEntries(snapshot, allSignedEntries).filter((entry) =>
    canChainOnSnapshot(entry, snapshot),
  );
}

export function unrecordedRosterEntries(
  snapshot: IdentityRosterSnapshot,
  entries: readonly SignedRosterEntry[],
) {
  const present = new Set(snapshot.log.map(rosterEntryKey));
  return entries.filter((entry) => !present.has(rosterEntryKey(entry)));
}

export function isLostKeyState(input: {
  readonly canManageKeysLocally: boolean;
  readonly localKeys: ReadonlyArray<Pick<RosterKey, "fingerprint">>;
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
    const signingFingerprint = active.find(
      (key) =>
        key.role === "person" && input.ownFingerprints.has(normalizeFingerprint(key.fingerprint)),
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
      .sort((left, right) => left.person.localeCompare(right.person)),
    ownRosterKeys: [...ownByFp.values()],
    removed: [...removedByFp.values()].sort((left, right) =>
      right.removedAt.localeCompare(left.removedAt),
    ),
    recoveryBreaks: recoveryBreaks.sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    ),
  };
}
