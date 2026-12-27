import { translatableError } from "@t3tools/client-runtime/errors";
import {
  activeRosterPerson,
  canChainOnSnapshot,
  collectAllSignedEntries,
  compareSignedRosterEntries,
  isValidGitHubUsername,
  missingSignedEntriesForRoster,
  normalizeFingerprint,
  normalizeGitHubUsername,
  normalizePublicKey,
  unrecordedRosterEntries,
  wasRevoked,
  type RosterPerson,
} from "@t3tools/client-runtime/state/identity";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react-native";

import type { environmentPresentations } from "../state/presentation";
import type { identityEnvironment } from "../state/server";
import type { environmentSession, sessionHasScope } from "../state/session";
import { inspectMobilePublicKey, type MobilePublicKey } from "./openPgp";
import {
  mobileSigningKeys,
  type MobileSigningKeyInfo,
  type MobileSigningKeys,
  type PendingRosterProof,
} from "./signingKeys";

export interface MobileRosterHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: "offline" | "unsupported" | "denied" | "loading" | "failed" | "ready";
  readonly snapshot: IdentityRosterSnapshot | null;
  readonly canPin: boolean;
  readonly canOperate: boolean;
}

export function createMobileRosterHostsAtom(dependencies: {
  readonly presentationsAtom: typeof environmentPresentations.presentationsAtom;
  readonly sessionStateAtom: typeof environmentSession.sessionStateAtom;
  readonly sessionHasScope: typeof sessionHasScope;
  readonly roster: typeof identityEnvironment.roster;
}) {
  const { presentationsAtom, sessionStateAtom, sessionHasScope, roster: rosterAtom } = dependencies;
  return Atom.make((get): readonly MobileRosterHost[] => {
    const hosts: MobileRosterHost[] = [];
    for (const [environmentId, environment] of get(presentationsAtom)) {
      const session = get(sessionStateAtom(environmentId));
      const label = environment.entry.target.label;
      const connected = environment.connection.phase === "connected";
      const supported = environment.serverConfig?.environment.capabilities.signedMessages === true;
      const canRead = sessionHasScope(session, AuthOrchestrationReadScope);
      const roster = connected && supported && canRead ? get(rosterAtom(environmentId)) : null;
      const status = !connected
        ? "offline"
        : !environment.serverConfig
          ? "loading"
          : !supported
            ? "unsupported"
            : !canRead
              ? session._tag === "Initial"
                ? "loading"
                : "denied"
              : roster?._tag === "Success"
                ? "ready"
                : roster?._tag === "Failure" && !roster.waiting
                  ? "failed"
                  : "loading";
      hosts.push({
        environmentId,
        label,
        status,
        snapshot: status === "ready" && roster?._tag === "Success" ? roster.value : null,
        canPin: sessionHasScope(session, AuthAccessWriteScope),
        canOperate: sessionHasScope(session, AuthOrchestrationOperateScope),
      });
    }
    return hosts;
  }).pipe(Atom.withLabel("mobile:identity:hosts"));
}

function guardedCommands(
  registry: AtomRegistry.AtomRegistry,
  identity: typeof identityEnvironment,
) {
  function guardedCommand<W, A, E>(command: AtomCommand<W, A, E>) {
    return async (value: W) => {
      const result = await runAtomCommand(registry, command, value, { reportFailure: false });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    };
  }

  return {
    pinFirst: guardedCommand(identity.pinFirst),
    appendRosterEntry: guardedCommand(identity.appendRosterEntry),
    syncRoster: guardedCommand(identity.syncRoster),
    fetchGitHubKeys: guardedCommand(identity.fetchGitHubKeys),
    checkGitHubKey: guardedCommand(identity.checkGitHubKey),
  };
}

export function trustedLocalKeys(
  roster: IdentityRosterSnapshot | null,
  keys: readonly MobileSigningKeyInfo[],
) {
  return keys.filter((key) => activeRosterPerson(roster, key.fingerprint));
}

export function hasTrustedReplacement(
  roster: IdentityRosterSnapshot | null,
  keys: readonly MobileSigningKeyInfo[],
) {
  return keys.some(
    (key) => key.replacedByFingerprint && activeRosterPerson(roster, key.replacedByFingerprint),
  );
}

function savedRotationTargets(key: MobileSigningKeyInfo, proofs: readonly PendingRosterProof[]) {
  const targets = new Set(key.rotationTargetEnvironmentIds);
  for (const proof of proofs) {
    if (proof.rotationFingerprint !== key.fingerprint) continue;
    for (const id of proof.targetEnvironmentIds) targets.add(id);
  }
  return targets;
}

export function hasUnreadableConnectedRoster(hosts: readonly MobileRosterHost[]) {
  return hosts.some(
    (host) => !host.snapshot && host.status !== "offline" && host.status !== "unsupported",
  );
}

function checkedUsername(value: string) {
  const username = normalizeGitHubUsername(value);
  if (!isValidGitHubUsername(username)) {
    throw translatableError(msg("Enter a valid GitHub username."));
  }
  return username;
}

function verifyRecorded(roster: IdentityRosterSnapshot, entries: readonly SignedRosterEntry[]) {
  if (unrecordedRosterEntries(roster, entries).length > 0) {
    throw translatableError(
      msg("This environment did not record every signed change. Refresh and try again."),
    );
  }
}

function nextSyncBatch(
  roster: IdentityRosterSnapshot,
  remaining: readonly SignedRosterEntry[],
  missing: readonly SignedRosterEntry[],
) {
  const eligible = new Set(missing);
  const seenTargets = new Set<string>();
  const revoked = new Set<string>();
  const entries: SignedRosterEntry[] = [];
  for (const entry of remaining) {
    const target = normalizePublicKey(entry.publicKey);
    const repeated = seenTargets.has(target);
    seenTargets.add(target);
    if (!eligible.has(entry)) continue;
    if (
      entries.length &&
      (repeated ||
        entry.kind !== entries[0]!.kind ||
        revoked.has(normalizeFingerprint(entry.signedBy)))
    )
      break;
    entries.push(entry);
    if (entry.kind === "key-remove") {
      const removed = roster.keys.find((key) => normalizePublicKey(key.publicKey) === target);
      if (removed) revoked.add(normalizeFingerprint(removed.fingerprint));
    }
    if (entries.length === 500) break;
  }
  return entries;
}

export function makeMobileRoster({
  hosts,
  keys,
  inspect,
  rpc,
}: {
  readonly hosts: () => readonly MobileRosterHost[];
  readonly keys: MobileSigningKeys;
  readonly inspect: typeof inspectMobilePublicKey;
  readonly rpc: ReturnType<typeof guardedCommands>;
}) {
  function destination(environmentId: EnvironmentId, action: "read" | "pin" | "operate") {
    const host = hosts().find((item) => item.environmentId === environmentId);
    if (!host || host.status !== "ready" || !host.snapshot) {
      throw translatableError(msg("Reconnect and load the roster before trying again."));
    }
    if ((action === "pin" && !host.canPin) || (action === "operate" && !host.canOperate)) {
      throw translatableError(msg("You don’t have permission to change this roster."));
    }
    return host.snapshot;
  }

  async function fetchGitHubKeys(environmentId: EnvironmentId, handle: string) {
    const username = checkedUsername(handle);
    destination(environmentId, "read");
    const result = await rpc.fetchGitHubKeys({ environmentId, input: { username } });
    if (result.username.toLowerCase() !== username.toLowerCase()) {
      throw translatableError(msg("GitHub returned keys for another account."));
    }
    const candidates = new Map<string, MobilePublicKey>();
    for (const key of result.keys) {
      if (!key.canSign) continue;
      const parsed = await inspect(key.publicKey);
      if (parsed?.canSign && parsed.fingerprint === normalizeFingerprint(key.fingerprint)) {
        candidates.set(parsed.fingerprint, parsed);
      }
    }
    return [...candidates.values()];
  }

  async function checkGitHubKey(environmentId: EnvironmentId, key: MobileSigningKeyInfo) {
    const username = checkedUsername(key.github);
    destination(environmentId, "read");
    const result = await rpc.checkGitHubKey({
      environmentId,
      input: { username, fingerprint: key.fingerprint },
    });
    if (
      result.username.toLowerCase() !== username.toLowerCase() ||
      normalizeFingerprint(result.fingerprint) !== key.fingerprint ||
      (result.key && normalizeFingerprint(result.key.fingerprint) !== key.fingerprint)
    ) {
      throw translatableError(msg("GitHub returned a different account or key."));
    }
    return result.published;
  }

  async function pin(
    environmentId: EnvironmentId,
    person: RosterPerson,
    kind: "first" | "recovery",
  ) {
    const key = await inspect(person.publicKey);
    if (!key?.canSign || key.fingerprint !== normalizeFingerprint(person.fingerprint)) {
      throw translatableError(msg("The selected public key does not match its fingerprint."));
    }
    const recovery = kind === "recovery";
    const local = recovery ? (await keys.getKeysState()).keys : [];
    const snapshot = destination(environmentId, "pin");
    if (!recovery && snapshot.log.length !== 0) {
      throw translatableError(msg("Ask a trusted device to add this key."));
    }
    if (recovery && hasTrustedReplacement(snapshot, local)) {
      throw translatableError(msg("Retry rotation to use the trusted replacement key."));
    }
    if (recovery && (snapshot.log.length === 0 || trustedLocalKeys(snapshot, local).length > 0)) {
      throw translatableError(
        msg("Recovery is only for a roster with no usable local signing key."),
      );
    }
    const result = await rpc.pinFirst({
      environmentId,
      input: {
        person: person.person.trim(),
        github: person.github.map(checkedUsername),
        role: "person",
        publicKey: key.publicKey,
        ...(recovery ? { allowRecovery: true } : {}),
      },
    });
    if (!activeRosterPerson(result, key.fingerprint) || (recovery && !result.hasRecoveryBreak)) {
      throw translatableError(msg("This environment did not confirm the pin."));
    }
    return result;
  }

  async function append(
    environmentId: EnvironmentId,
    snapshot: IdentityRosterSnapshot,
    entry: SignedRosterEntry,
    targetFingerprint: string,
  ) {
    if (!unrecordedRosterEntries(snapshot, [entry]).length) return snapshot;
    if (!canChainOnSnapshot(entry, snapshot, targetFingerprint)) {
      throw translatableError(msg("This change needs a fresh signature from a trusted device."));
    }
    destination(environmentId, "operate");
    const result = await rpc.appendRosterEntry({ environmentId, input: { entry } });
    verifyRecorded(result, [entry]);
    return result;
  }

  async function changePerson(
    environmentId: EnvironmentId,
    kind: "key-add" | "key-remove",
    person: RosterPerson,
    signingFingerprint: string,
  ) {
    const state = await keys.getKeysState();
    const snapshot = destination(environmentId, "operate");
    const signer = state.keys.find((key) => key.fingerprint === signingFingerprint);
    const signerPin = signer && activeRosterPerson(snapshot, signer.fingerprint);
    if (!signer || !signerPin || !snapshot.log.length) {
      throw translatableError(msg("Use an active person key trusted by this environment."));
    }
    const previous = snapshot.keys.find(
      (key) => normalizeFingerprint(key.fingerprint) === normalizeFingerprint(person.fingerprint),
    );
    const target = activeRosterPerson(snapshot, person.fingerprint);
    if (kind === "key-remove" ? !target : previous && !previous.removedAt) {
      throw translatableError(msg("This key’s trust has changed. Refresh the roster."));
    }
    const selected = target ?? person;
    const publicKey = await inspect(selected.publicKey);
    if (
      !publicKey ||
      publicKey.fingerprint !== normalizeFingerprint(person.fingerprint) ||
      (kind === "key-add" && !publicKey.canSign)
    ) {
      throw translatableError(msg("The selected public key does not match its fingerprint."));
    }
    const after = Math.max(
      Date.parse(signerPin.pinnedAt),
      previous ? Date.parse(previous.removedAt ?? previous.pinnedAt) : 0,
    );
    const createdAt = Math.max(DateTime.toEpochMillis(DateTime.nowUnsafe()), after + 1);
    const signed = await keys.signRosterEntry({
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(createdAt)),
      person: selected.person.trim(),
      github: selected.github.map(checkedUsername),
      role: "person",
      publicKey: publicKey.publicKey,
      kind,
      signingFingerprint: signer.fingerprint,
    });
    if (signed.is !== "signed") {
      if (signed.is === "failed") throw new Error(signed.message);
      throw translatableError(msg("The selected signing key is unavailable."));
    }
    const proof = { entry: signed.entry, targetEnvironmentIds: [environmentId] };
    await keys.addPendingProof(proof);
    const result = await append(
      environmentId,
      destination(environmentId, "operate"),
      signed.entry,
      publicKey.fingerprint,
    );
    for (const prior of state.pendingProofs) {
      if (
        !prior.rotationFingerprint &&
        prior.targetEnvironmentIds.includes(environmentId) &&
        prior.entry.armored !== signed.entry.armored &&
        Date.parse(prior.entry.createdAt) <= Date.parse(signed.entry.createdAt) &&
        (normalizePublicKey(prior.entry.publicKey) === normalizePublicKey(signed.entry.publicKey) ||
          (await inspect(prior.entry.publicKey))?.fingerprint === publicKey.fingerprint)
      ) {
        await keys.removePendingProof(prior, environmentId);
      }
    }
    await keys.removePendingProof(proof, environmentId);
    return result;
  }

  async function syncRoster(
    environmentId: EnvironmentId,
    review?: (entries: readonly SignedRosterEntry[]) => Promise<boolean>,
  ) {
    let roster = destination(environmentId, "operate");
    let remaining = unrecordedRosterEntries(
      roster,
      collectAllSignedEntries(hosts().map((host) => host.snapshot)),
    );
    const reviewed = new Set<SignedRosterEntry>();
    while (remaining.length > 0) {
      const missing = missingSignedEntriesForRoster(roster, remaining);
      if (!missing.length) return roster;
      if (review) {
        const changes = missing.filter((entry) => !reviewed.has(entry));
        if (changes.length && !(await review(changes))) return roster;
        for (const entry of changes) reviewed.add(entry);
      }
      const entries = nextSyncBatch(roster, remaining, missing);
      destination(environmentId, "operate");
      const result = await rpc.syncRoster({ environmentId, input: { entries } });
      if (result.rejected > 0) {
        throw translatableError(
          msg("This environment rejected a roster change. Check when the signer was pinned."),
        );
      }
      verifyRecorded(result.roster, entries);
      roster = result.roster;
      remaining = unrecordedRosterEntries(roster, remaining);
    }
    return roster;
  }

  async function deliverRotation(
    environmentId: EnvironmentId,
    snapshot: IdentityRosterSnapshot,
    proofs: readonly PendingRosterProof[],
  ) {
    const add = proofs.find((proof) => proof.entry.kind === "key-add");
    const remove = proofs.find((proof) => proof.entry.kind === "key-remove");
    if (!add?.rotationFingerprint) {
      throw translatableError(msg("The saved rotation is incomplete. Refresh the roster."));
    }
    const oldFingerprint = add.rotationFingerprint;
    const old = (await keys.getKeysState()).keys.find((key) => key.fingerprint === oldFingerprint);
    const replacement = await inspect(add.entry.publicKey);
    if (
      !replacement?.canSign ||
      (old && (old.replacedByFingerprint !== replacement.fingerprint || !remove))
    ) {
      throw translatableError(msg("The replacement key is invalid."));
    }
    const afterAdd = await append(environmentId, snapshot, add.entry, replacement.fingerprint);
    const trusted = activeRosterPerson(afterAdd, replacement.fingerprint, old?.github);
    if (
      !trusted ||
      !trusted.github.some((alias) =>
        add.entry.github.some((name) => name.toLowerCase() === alias.toLowerCase()),
      )
    ) {
      throw translatableError(msg("The new key is not trusted yet. The old key was kept."));
    }
    const result = remove
      ? await append(environmentId, afterAdd, remove.entry, oldFingerprint)
      : afterAdd;
    if (
      !activeRosterPerson(result, replacement.fingerprint, old?.github) ||
      !wasRevoked(result, oldFingerprint)
    ) {
      throw translatableError(msg("The environment has not confirmed the key replacement."));
    }
    const completed = await keys.reconcileRotationWithRoster(environmentId, result);
    if (!completed.includes(oldFingerprint)) {
      if (old) throw translatableError(msg("Retry rotation to activate the replacement key."));
      if (remove) await keys.removePendingProof(remove, environmentId);
      await keys.removePendingProof(add, environmentId);
    }
    return result;
  }

  async function retryPending(environmentId: EnvironmentId, rotationFingerprint?: string) {
    const pending = (await keys.listPendingProofs(environmentId))
      .filter((proof) => !rotationFingerprint || proof.rotationFingerprint === rotationFingerprint)
      .sort((a, b) => compareSignedRosterEntries(a.entry, b.entry));
    let roster = destination(environmentId, "operate");
    if (rotationFingerprint && !pending.length) {
      throw translatableError(msg("The saved rotation is incomplete. Refresh the roster."));
    }
    const rotations = new Set<string>();
    let deferred: { error: unknown } | undefined;
    for (const proof of pending) {
      if (proof.rotationFingerprint) {
        if (rotations.has(proof.rotationFingerprint)) continue;
        rotations.add(proof.rotationFingerprint);
        try {
          roster = await deliverRotation(
            environmentId,
            roster,
            pending.filter((other) => other.rotationFingerprint === proof.rotationFingerprint),
          );
        } catch (error) {
          if (
            rotationFingerprint ||
            (await keys.getKeysState()).keys.some(
              (key) => key.fingerprint === proof.rotationFingerprint,
            )
          )
            throw error;
          deferred ??= { error };
        }
      } else {
        const target = await inspect(proof.entry.publicKey);
        if (target && canChainOnSnapshot(proof.entry, roster, target.fingerprint)) {
          roster = await append(environmentId, roster, proof.entry, target.fingerprint);
        }
        await keys.removePendingProof(proof, environmentId);
      }
    }
    if (deferred) throw deferred.error;
    return roster;
  }

  async function discardPendingProof(environmentId: EnvironmentId, proof: PendingRosterProof) {
    const pending = await keys.listPendingProofs(environmentId);
    const stored = pending.find((item) => item.entry.armored === proof.entry.armored);
    if (!stored) return;
    if (!stored.rotationFingerprint && !proof.rotationFingerprint) {
      await keys.removePendingProof(stored, environmentId);
      return;
    }
    if (
      !stored.rotationFingerprint ||
      stored.rotationFingerprint !== proof.rotationFingerprint ||
      (await keys.getKeysState()).keys.some((key) => key.fingerprint === stored.rotationFingerprint)
    ) {
      throw translatableError(msg("Use Retry rotation to finish replacing this key."));
    }
    const rotation = pending.filter(
      (item) => item.rotationFingerprint === stored.rotationFingerprint,
    );
    for (const item of rotation.sort((a, b) => compareSignedRosterEntries(b.entry, a.entry))) {
      await keys.removePendingProof(item, environmentId);
    }
  }

  async function rotateKey(fingerprint: string, targetEnvironmentIds: readonly EnvironmentId[]) {
    const state = await keys.getKeysState();
    const key = state.keys.find((candidate) => candidate.fingerprint === fingerprint);
    if (!key) throw translatableError(msg("The selected signing key is unavailable."));
    const targets = key.replacedByFingerprint
      ? savedRotationTargets(key, state.pendingProofs)
      : new Set(targetEnvironmentIds);
    if (!key.replacedByFingerprint) {
      let roster: IdentityRosterSnapshot | undefined;
      let latestPin = -Infinity;
      const current = hosts();
      if (
        current.some(
          (host) =>
            !targets.has(host.environmentId) && activeRosterPerson(host.snapshot, fingerprint),
        )
      ) {
        throw translatableError(
          msg("The trusted environments changed. Review them before rotating."),
        );
      }
      for (const id of targets) {
        const host = current.find((candidate) => candidate.environmentId === id);
        if (host?.status === "offline") continue;
        const snapshot = destination(id, "operate");
        const signer = activeRosterPerson(snapshot, fingerprint);
        if (!signer) {
          throw translatableError(msg("Only a trusted person key can authorize its replacement."));
        }
        if (Date.parse(signer.pinnedAt) > latestPin) {
          latestPin = Date.parse(signer.pinnedAt);
          roster = snapshot;
        }
      }
      if (!roster && (targets.size > 0 || hasUnreadableConnectedRoster(current))) {
        throw translatableError(msg("Connect to a trusted environment to rotate this key."));
      }
      await keys.startKeyRotation({
        fingerprint,
        targetEnvironmentIds: [...targets],
        ...(roster ? { roster } : {}),
      });
    }
    if (targets.size === 0) {
      await keys.completeKeyRotation(fingerprint);
      return [];
    }
    const results = [];
    for (const environmentId of targets) {
      try {
        await retryPending(environmentId, fingerprint);
        results.push({ environmentId, status: "delivered" as const });
      } catch (error) {
        results.push({ environmentId, status: "pending" as const, error });
      }
    }
    return results;
  }

  async function abandonKeyRotation(fingerprint: string) {
    const state = await keys.getKeysState();
    const key = state.keys.find((item) => item.fingerprint === fingerprint);
    const replacement = key?.replacedByFingerprint;
    const current = hosts();
    if (
      replacement &&
      current.some(
        ({ snapshot }) =>
          snapshot &&
          wasRevoked(snapshot, fingerprint) &&
          activeRosterPerson(snapshot, replacement),
      )
    ) {
      throw translatableError(
        msg("An environment already replaced this key. Retry rotation to keep the new secret."),
      );
    }
    if (key && replacement) {
      for (const id of savedRotationTargets(key, state.pendingProofs)) {
        const host = current.find((item) => item.environmentId === id);
        if (!host?.snapshot || host.status !== "ready") {
          throw translatableError(
            msg(
              "Reconnect and load every target roster before abandoning rotation. An environment may already trust only the replacement key.",
            ),
          );
        }
      }
    }
    await keys.abandonKeyRotation(fingerprint);
  }

  return {
    fetchGitHubKeys,
    checkGitHubKey,
    pinFirst: (environmentId: EnvironmentId, person: RosterPerson) =>
      pin(environmentId, person, "first"),
    recover: (environmentId: EnvironmentId, person: RosterPerson) =>
      pin(environmentId, person, "recovery"),
    changePerson,
    syncRoster,
    rotateKey,
    retryPending,
    discardPendingProof,
    abandonKeyRotation,
  };
}

export function connectMobileRoster(
  registry: AtomRegistry.AtomRegistry,
  hostsAtom: Atom.Atom<readonly MobileRosterHost[]>,
  identity: typeof identityEnvironment,
) {
  return {
    ...makeMobileRoster({
      hosts: () => registry.get(hostsAtom),
      keys: mobileSigningKeys,
      inspect: inspectMobilePublicKey,
      rpc: guardedCommands(registry, identity),
    }),
    refresh: (environmentId: EnvironmentId) => registry.refresh(identity.roster(environmentId)),
  };
}
