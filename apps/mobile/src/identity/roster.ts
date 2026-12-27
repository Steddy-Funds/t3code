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
              : roster?._tag === "Failure"
                ? "failed"
                : roster?._tag !== "Success" || roster.waiting
                  ? "loading"
                  : "ready";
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
  ) {
    if (!unrecordedRosterEntries(snapshot, [entry]).length) return snapshot;
    if (!canChainOnSnapshot(entry, snapshot)) {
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
    const signer = trustedLocalKeys(snapshot, state.keys).find(
      (key) => key.fingerprint === signingFingerprint,
    );
    if (!signer || !snapshot.log.length) {
      throw translatableError(msg("Use an active person key trusted by this environment."));
    }
    const target = activeRosterPerson(snapshot, person.fingerprint);
    if (kind === "key-remove" ? !target : target !== undefined) {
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
    const signed = await keys.signRosterEntry({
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
    const result = await append(environmentId, destination(environmentId, "operate"), signed.entry);
    await keys.removePendingProof(proof, environmentId);
    return result;
  }

  async function syncRoster(environmentId: EnvironmentId) {
    let remaining = collectAllSignedEntries(hosts().map((host) => host.snapshot));
    let roster = destination(environmentId, "operate");
    while (remaining.length > 0) {
      const missing = missingSignedEntriesForRoster(roster, remaining);
      if (!missing.length) return roster;
      let entries = missing.slice(0, 500);
      const nextKind = entries.findIndex((entry) => entry.kind !== entries[0]?.kind);
      if (nextKind > 0) entries = entries.slice(0, nextKind);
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
    const afterAdd = await append(environmentId, snapshot, add.entry);
    const trusted = activeRosterPerson(afterAdd, replacement.fingerprint, old?.github);
    if (
      !trusted ||
      !trusted.github.some((alias) =>
        add.entry.github.some((name) => name.toLowerCase() === alias.toLowerCase()),
      )
    ) {
      throw translatableError(msg("The new key is not trusted yet. The old key was kept."));
    }
    const result = remove ? await append(environmentId, afterAdd, remove.entry) : afterAdd;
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
    for (const proof of pending) {
      if (proof.rotationFingerprint) {
        if (rotations.has(proof.rotationFingerprint)) continue;
        rotations.add(proof.rotationFingerprint);
        roster = await deliverRotation(
          environmentId,
          roster,
          pending.filter((other) => other.rotationFingerprint === proof.rotationFingerprint),
        );
      } else {
        roster = await append(environmentId, roster, proof.entry);
        await keys.removePendingProof(proof, environmentId);
      }
    }
    return roster;
  }

  async function rotateKey(fingerprint: string, targetEnvironmentIds: readonly EnvironmentId[]) {
    const state = await keys.getKeysState();
    const key = state.keys.find((candidate) => candidate.fingerprint === fingerprint);
    if (!key) throw translatableError(msg("The selected signing key is unavailable."));
    const targets = new Set(
      key.replacedByFingerprint ? key.rotationTargetEnvironmentIds : targetEnvironmentIds,
    );
    if (key.replacedByFingerprint) {
      for (const proof of state.pendingProofs) {
        if (proof.rotationFingerprint !== fingerprint) continue;
        for (const id of proof.targetEnvironmentIds) targets.add(id);
      }
    } else {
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
      if (
        !roster &&
        (targets.size > 0 ||
          current.some((host) => !host.snapshot && host.status !== "unsupported"))
      ) {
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
    const key = (await keys.getKeysState()).keys.find((item) => item.fingerprint === fingerprint);
    const replacement = key?.replacedByFingerprint;
    if (
      replacement &&
      hosts().some(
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
