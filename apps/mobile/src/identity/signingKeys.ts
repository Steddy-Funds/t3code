import type { MessageSigner } from "@t3tools/client-runtime/platform";
import {
  EnvironmentId,
  SIGNER_PATTERN,
  SignedRosterEntry,
  TrimmedNonEmptyString,
  type DesktopCreateSigningKeyInput,
  type DesktopSignRosterEntryInput,
  type DesktopSignRosterEntryResult,
  type IdentityRosterSnapshot,
  type ProjectId,
  type SignedStatement,
  type SignResult,
} from "@t3tools/contracts";
import { armorSignature, type RosterEntrySignable } from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import type * as SecureStore from "expo-secure-store";

import { writeFileAtomically } from "../lib/atomic-file";
import { SerializedAsyncQueue } from "../lib/serialized-async-queue";
import type { MobileSecureStorage } from "../persistence/mobile-secure-storage";
import * as OpenPgp from "./openPgp";

const Fingerprint = Schema.String.check(Schema.isPattern(/^[0-9A-F]{40}$/));
const PublicArmor = TrimmedNonEmptyString.check(
  Schema.isPattern(
    /^-----BEGIN PGP PUBLIC KEY BLOCK-----[\s\S]+-----END PGP PUBLIC KEY BLOCK-----$/,
  ),
);
const KeyReference = Schema.Struct({
  fingerprint: Fingerprint,
  requireAuthentication: Schema.Boolean,
});
const KeyInfo = Schema.Struct({
  ...KeyReference.fields,
  keyId: Schema.String.check(Schema.isPattern(/^[0-9A-F]{16}$/)),
  person: TrimmedNonEmptyString,
  github: TrimmedNonEmptyString,
  publicKey: PublicArmor,
  createdAt: TrimmedNonEmptyString,
  replacedByFingerprint: Schema.optionalKey(Fingerprint),
  rotationTargetEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
});
export type MobileSigningKeyInfo = typeof KeyInfo.Type;

const Proof = Schema.Struct({
  entry: Schema.Struct({ ...SignedRosterEntry.fields, publicKey: PublicArmor }),
  targetEnvironmentIds: Schema.Array(EnvironmentId),
  rotationFingerprint: Schema.optionalKey(Fingerprint),
});
export type PendingRosterProof = typeof Proof.Type;

const KeyIndex = Schema.Struct({
  version: Schema.Literal(1),
  keys: Schema.Array(KeyInfo),
  defaultFingerprint: Schema.NullOr(Fingerprint),
  projectKeyOverrides: Schema.Record(Schema.String, Fingerprint),
  pendingProofs: Schema.Array(Proof),
  pendingSecretDeletion: Schema.optionalKey(KeyReference),
  pendingSecretDeletions: Schema.optionalKey(Schema.Array(KeyReference)),
});
type KeyIndex = typeof KeyIndex.Type;
const decodeProof = Schema.decodeSync(Proof);
const decodeIndex = Schema.decodeSync(Schema.fromJsonString(KeyIndex));
const encodeIndex = Schema.encodeSync(Schema.fromJsonString(KeyIndex));
const emptyIndex: KeyIndex = {
  version: 1,
  keys: [],
  defaultFingerprint: null,
  projectKeyOverrides: {},
  pendingProofs: [],
};

export interface MobileSigningKeysState {
  readonly supported: boolean;
  readonly biometricAvailable: boolean;
  readonly keys: ReadonlyArray<MobileSigningKeyInfo>;
  readonly defaultFingerprint: string | null;
  readonly projectKeyOverrides: Readonly<Record<string, string>>;
  readonly pendingProofs: ReadonlyArray<PendingRosterProof>;
}

export interface CreateMobileSigningKeyInput extends DesktopCreateSigningKeyInput {
  readonly requireAuthentication?: boolean;
}

export interface StartKeyRotationInput {
  readonly fingerprint: string;
  readonly targetEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly roster?: IdentityRosterSnapshot;
  readonly requireAuthentication?: boolean;
}

export interface MobileSigningKeyStorage {
  readonly readIndex: () => Promise<string | null>;
  readonly writeIndex: (json: string) => Promise<void>;
  readonly secureStorage: MobileSecureStorage["Service"];
  readonly secureStore: Pick<
    typeof SecureStore,
    "WHEN_UNLOCKED_THIS_DEVICE_ONLY" | "isAvailableAsync" | "canUseBiometricAuthentication"
  >;
}

async function deviceStorage(): Promise<MobileSigningKeyStorage> {
  const [{ File, Paths }, secureStore, { secureStorage }] = await Promise.all([
    import("expo-file-system"),
    import("expo-secure-store"),
    import("../persistence/mobile-secure-storage"),
  ]);
  const file = new File(Paths.document, "signing-keys.json");
  return {
    secureStorage,
    secureStore,
    readIndex: async () => {
      if (file.exists) return file.text();
      if (!Paths.document.exists || Paths.document.list().some((item) => item.name === file.name)) {
        throw new MobileSigningKeyError({ code: "storage" });
      }
      return null;
    },
    writeIndex: (json) => writeFileAtomically(file, json),
  };
}

const errors = {
  storage: "Could not access the signing keys on this device.",
  authentication: "Biometric authentication is unavailable.",
  invalid: "Enter a valid name and GitHub username.",
  duplicate: "A signing key already exists for this GitHub account.",
  missing: "The requested signing key was not found on this device.",
  mismatch: "The signing key does not match the claimed signer.",
  signing: "Could not sign with this key. Unlock the device and try again.",
  locked: "Unlock the device to sign this message.",
  cancelled: "Signing was canceled.",
  roster: "Could not verify the roster key.",
  rotation: "Could not recover the pending key rotation.",
} as const;

export const MOBILE_SIGNING_LOCKED_MESSAGE = errors.locked;
export const MOBILE_SIGNING_CANCELLED_MESSAGE = errors.cancelled;

export class MobileSigningKeyError extends Schema.TaggedError<MobileSigningKeyError>()(
  "MobileSigningKeyError",
  { code: Schema.Literals(Record.keys(errors)) },
) {
  override get message() {
    return errors[this.code];
  }
}

const isMobileSigningKeyError = Schema.is(MobileSigningKeyError);

function nativeSigningCode(value: unknown): "locked" | "cancelled" | undefined {
  if (value === -25308 || value === "-25308") return "locked";
  if (value === -128 || value === "-128") return "cancelled";
  if (typeof value !== "string") return undefined;
  if (
    /\b(?:errSecUserCanceled|user cancel(?:l)?ed the (?:operation|authentication))\b/i.test(value)
  ) {
    return "cancelled";
  }
  if (
    /\b(?:errSecInteractionNotAllowed|user interaction is not allowed|UserNotAuthenticatedException|(?:device|keystore) is locked)\b/i.test(
      value,
    ) ||
    /cannot display biometric prompt when the app is not in the foreground/i.test(value)
  ) {
    return "locked";
  }
  return undefined;
}

function signingFailureCode(error: unknown): keyof typeof errors {
  const seen = new Set<object>();
  let nativeCode: ReturnType<typeof nativeSigningCode>;
  while (typeof error === "object" && error !== null && !seen.has(error)) {
    if (isMobileSigningKeyError(error)) return error.code;
    seen.add(error);
    nativeCode ??=
      nativeSigningCode("code" in error ? error.code : undefined) ??
      nativeSigningCode("name" in error ? error.name : undefined) ??
      nativeSigningCode("message" in error ? error.message : undefined);
    error = "cause" in error ? error.cause : undefined;
  }
  return nativeCode ?? nativeSigningCode(error) ?? "signing";
}

export function mobileSigningFailure(error: unknown) {
  return {
    is: "failed" as const,
    message: errors[signingFailureCode(error)],
  };
}

function fingerprintOf(fingerprint: string) {
  return fingerprint.replace(/\s+/g, "").toUpperCase();
}

export function mobileSigningProjectKey(
  environmentId: EnvironmentId | undefined,
  projectId: ProjectId,
) {
  return environmentId === undefined ? projectId : JSON.stringify([environmentId, projectId]);
}

function visibleKeys(index: KeyIndex) {
  const hidden = new Set<string>();
  for (const key of index.keys) {
    if (!key.replacedByFingerprint) continue;
    const replacement = index.keys.find((item) => item.fingerprint === key.replacedByFingerprint);
    if (
      !replacement ||
      replacement.replacedByFingerprint ||
      replacement.github.toLowerCase() !== key.github.toLowerCase()
    ) {
      throw new MobileSigningKeyError({ code: "rotation" });
    }
    hidden.add(replacement.fingerprint);
  }
  return index.keys.filter((key) => !hidden.has(key.fingerprint));
}

function findKey(keys: ReadonlyArray<MobileSigningKeyInfo>, fingerprint: string) {
  const target = fingerprintOf(fingerprint);
  const key = keys.find((candidate) => candidate.fingerprint === target);
  if (!key) throw new MobileSigningKeyError({ code: "missing" });
  return key;
}

function selectedKey(
  state: Pick<MobileSigningKeysState, "keys" | "projectKeyOverrides" | "defaultFingerprint">,
  options: MessageSigner.MessageSignOptions,
) {
  const { environmentId, projectId, fingerprint } = options;
  const overrides = state.projectKeyOverrides;
  const override = (key: string) => (Object.hasOwn(overrides, key) ? overrides[key] : undefined);
  const target =
    fingerprint ??
    (projectId !== undefined
      ? (override(mobileSigningProjectKey(environmentId, projectId)) ?? override(projectId))
      : undefined) ??
    state.defaultFingerprint;
  return target === null ? state.keys[0] : findKey(state.keys, target);
}

export function activeMobileSigningKey(
  state: MobileSigningKeysState | null | undefined,
  options: MessageSigner.MessageSignOptions = {},
): MobileSigningKeyInfo | null {
  if (!state?.supported) return null;
  try {
    return selectedKey(state, options) ?? null;
  } catch {
    return null;
  }
}

export function resolveMobileSigningKey(
  state: MobileSigningKeysState,
  options: MessageSigner.MessageSignOptions = {},
): MessageSigner.ActiveSigningKey {
  try {
    if (!state.supported) {
      if (
        state.keys.length === 0 &&
        state.defaultFingerprint === null &&
        Object.keys(state.projectKeyOverrides).length === 0 &&
        options.fingerprint === undefined
      )
        return { is: "unavailable", why: "client" };
      throw new MobileSigningKeyError({ code: "storage" });
    }
    const key = selectedKey(state, options);
    if (!key) return { is: "unavailable", why: "no_key" };
    return { is: "available", fingerprint: key.fingerprint, signers: [`github:${key.github}`] };
  } catch (error) {
    return mobileSigningFailure(error);
  }
}

type KeyRef = typeof KeyReference.Type;
const secretName = (key: KeyRef) => `t3code.signing-key.${key.fingerprint}`;

function secretOptions(
  storage: MobileSigningKeyStorage,
  key: KeyRef,
): SecureStore.SecureStoreOptions {
  return {
    keychainAccessible: storage.secureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    requireAuthentication: key.requireAuthentication,
  };
}

function readSecret(storage: MobileSigningKeyStorage, key: KeyRef) {
  return Effect.runPromise(
    storage.secureStorage.getItem(secretName(key), secretOptions(storage, key)),
  );
}

async function signingSecret(storage: MobileSigningKeyStorage, key: MobileSigningKeyInfo) {
  const privateKey = await readSecret(storage, key).catch((error: unknown) => {
    throw new MobileSigningKeyError({ code: signingFailureCode(error) });
  });
  if (!privateKey) throw new MobileSigningKeyError({ code: "signing" });
  return { privateKey, fingerprint: key.fingerprint, github: key.github };
}

function writeIndex(storage: MobileSigningKeyStorage, index: KeyIndex) {
  const json = encodeIndex(index);
  if (json.includes("PRIVATE KEY")) throw new MobileSigningKeyError({ code: "storage" });
  return storage.writeIndex(json);
}

function keyReference({ fingerprint, requireAuthentication }: KeyRef): KeyRef {
  return { fingerprint, requireAuthentication };
}

async function finishSecretDeletions(storage: MobileSigningKeyStorage, index: KeyIndex) {
  const { pendingSecretDeletion, pendingSecretDeletions, ...clean } = index;
  if (!pendingSecretDeletion && !pendingSecretDeletions) return index;
  const removals = pendingSecretDeletion
    ? [pendingSecretDeletion, ...(pendingSecretDeletions ?? [])]
    : (pendingSecretDeletions ?? []);
  if (removals.some((key) => index.keys.some((item) => item.fingerprint === key.fingerprint))) {
    throw new MobileSigningKeyError({ code: "storage" });
  }
  for (const key of removals) {
    await Effect.runPromise(
      storage.secureStorage.removeItem(secretName(key), secretOptions(storage, key)),
    );
  }
  await writeIndex(storage, clean);
  return clean;
}

async function installSecret(
  storage: MobileSigningKeyStorage,
  index: KeyIndex,
  key: MobileSigningKeyInfo,
  privateKey: string,
  next: KeyIndex,
) {
  const staged = {
    ...index,
    pendingSecretDeletions: [keyReference(key)],
  };
  await writeIndex(storage, staged);
  try {
    await Effect.runPromise(
      storage.secureStorage.setItem(secretName(key), privateKey, secretOptions(storage, key)),
    );
    if ((await readSecret(storage, key)) !== privateKey)
      throw new MobileSigningKeyError({ code: "storage" });
    await writeIndex(storage, next);
  } catch (error) {
    await finishSecretDeletions(storage, staged);
    throw error;
  }
}

function addProof(proofs: readonly PendingRosterProof[], proof: PendingRosterProof) {
  const existing = proofs.find((item) => item.entry.armored === proof.entry.armored);
  const merged = {
    ...(existing ?? proof),
    targetEnvironmentIds: [
      ...new Set([...(existing?.targetEnvironmentIds ?? []), ...proof.targetEnvironmentIds]),
    ],
  };
  return existing ? proofs.map((item) => (item === existing ? merged : item)) : [...proofs, merged];
}

function removeTarget(
  proofs: readonly PendingRosterProof[],
  matches: (proof: PendingRosterProof) => boolean,
  environmentId?: EnvironmentId,
  retainForRotation = false,
) {
  return proofs.flatMap((proof) => {
    if (!matches(proof)) return [proof];
    const remaining =
      environmentId === undefined
        ? []
        : proof.targetEnvironmentIds.filter((id) => id !== environmentId);
    return remaining.length || retainForRotation
      ? [{ ...proof, targetEnvironmentIds: remaining }]
      : [];
  });
}

function isPending(proof: PendingRosterProof) {
  return !proof.rotationFingerprint || proof.targetEnvironmentIds.length > 0;
}

function rotationTargets(old: MobileSigningKeyInfo, index: KeyIndex) {
  const targets = new Set(old.rotationTargetEnvironmentIds);
  for (const proof of index.pendingProofs) {
    if (proof.rotationFingerprint !== old.fingerprint) continue;
    for (const id of proof.targetEnvironmentIds) targets.add(id);
  }
  return targets;
}

type OpenPgpDriver = ReturnType<typeof OpenPgp.makeMobileOpenPgp>;

function publicKeyInfo(
  generated: OpenPgp.GeneratedMobileSigningKey,
  requireAuthentication: boolean,
): MobileSigningKeyInfo {
  const { fingerprint, keyId, person, github, publicKey, createdAt } = generated;
  return { fingerprint, keyId, person, github, publicKey, createdAt, requireAuthentication };
}

function assertCanCreate(storage: MobileSigningKeyStorage, requireAuthentication: boolean) {
  if (requireAuthentication && !storage.secureStore.canUseBiometricAuthentication()) {
    throw new MobileSigningKeyError({ code: "authentication" });
  }
}

async function removeKeys(
  storage: MobileSigningKeyStorage,
  index: KeyIndex,
  removed: ReadonlyArray<MobileSigningKeyInfo>,
  replacement?: MobileSigningKeyInfo,
) {
  const fingerprints = new Set(removed.map((key) => key.fingerprint));
  const keys = index.keys.filter((item) => !fingerprints.has(item.fingerprint));
  const projectKeyOverrides = Object.fromEntries(
    Object.entries(index.projectKeyOverrides).flatMap(([project, fp]) =>
      !fingerprints.has(fp)
        ? [[project, fp]]
        : replacement
          ? [[project, replacement.fingerprint]]
          : [],
    ),
  );
  const defaultFingerprint =
    index.defaultFingerprint !== null && fingerprints.has(index.defaultFingerprint)
      ? (replacement?.fingerprint ?? visibleKeys({ ...index, keys })[0]?.fingerprint ?? null)
      : index.defaultFingerprint;
  const next = {
    ...index,
    keys,
    defaultFingerprint,
    projectKeyOverrides,
    pendingSecretDeletions: removed.map(keyReference),
  };
  await writeIndex(storage, next);
  return finishSecretDeletions(storage, next);
}

export function makeMobileSigningKeys(
  dependencies: {
    readonly storage?: MobileSigningKeyStorage;
    readonly openPgp?: OpenPgpDriver;
  } = {},
) {
  const queue = new SerializedAsyncQueue();
  const listeners = new Set<() => void>();
  const pgp = dependencies.openPgp ?? OpenPgp;
  let indexExists = false;

  function notify() {
    const subscribers = [...listeners];
    for (const listener of subscribers) listener();
  }

  function run<T>(
    operation: (index: KeyIndex, storage: MobileSigningKeyStorage) => Promise<T>,
  ): Promise<T> {
    return queue.run(async () => {
      try {
        const storage = dependencies.storage ?? (await deviceStorage());
        const json = await storage.readIndex();
        if ((json === null && indexExists) || json?.includes("PRIVATE KEY"))
          throw new MobileSigningKeyError({ code: "storage" });
        if (json !== null) indexExists = true;
        const stored = json === null ? emptyIndex : decodeIndex(json);
        const index = await finishSecretDeletions(storage, stored);
        if (index !== stored) notify();
        return await operation(index, storage);
      } catch (error) {
        throw isMobileSigningKeyError(error)
          ? error
          : new MobileSigningKeyError({ code: "storage" });
      }
    });
  }

  function mutate<T>(operation: (index: KeyIndex, storage: MobileSigningKeyStorage) => Promise<T>) {
    return run(async (index, storage) => {
      if (!(await storage.secureStore.isAvailableAsync()))
        throw new MobileSigningKeyError({ code: "storage" });
      let changed = false;
      try {
        return await operation(index, {
          ...storage,
          async writeIndex(json) {
            await storage.writeIndex(json);
            indexExists = true;
            changed = true;
          },
        });
      } finally {
        if (changed) notify();
      }
    });
  }

  function getKeysState(): Promise<MobileSigningKeysState> {
    return run(async (index, storage) => {
      const supported = await storage.secureStore.isAvailableAsync();
      return {
        supported,
        biometricAvailable: supported && storage.secureStore.canUseBiometricAuthentication(),
        keys: visibleKeys(index),
        defaultFingerprint: index.defaultFingerprint,
        projectKeyOverrides: index.projectKeyOverrides,
        pendingProofs: index.pendingProofs.filter(isPending),
      };
    });
  }

  function createKey(input: CreateMobileSigningKeyInput) {
    return mutate(async (index, storage) => {
      const person = input.person.trim();
      const github = input.github.trim();
      if (
        !person ||
        person.length > 200 ||
        !github ||
        github.length > 100 ||
        !SIGNER_PATTERN.test(`github:${github}`)
      ) {
        throw new MobileSigningKeyError({ code: "invalid" });
      }
      if (index.keys.some((item) => item.github.toLowerCase() === github.toLowerCase())) {
        throw new MobileSigningKeyError({ code: "duplicate" });
      }
      const requireAuthentication = input.requireAuthentication ?? false;
      assertCanCreate(storage, requireAuthentication);
      const generated = await pgp.generateMobileSigningKey({ person, github });
      const key = publicKeyInfo(generated, requireAuthentication);
      await installSecret(storage, index, key, generated.privateKey, {
        ...index,
        keys: [...index.keys, key],
        defaultFingerprint:
          input.setAsDefault || index.defaultFingerprint === null
            ? key.fingerprint
            : index.defaultFingerprint,
      });
      return key;
    });
  }

  function deleteLocalKey(fingerprint: string) {
    return mutate(async (index, storage) => {
      const old = findKey(visibleKeys(index), fingerprint);
      const removed = [old];
      if (old.replacedByFingerprint) removed.push(findKey(index.keys, old.replacedByFingerprint));
      const pendingProofs = index.pendingProofs.filter(
        (proof) => proof.rotationFingerprint !== old.fingerprint,
      );
      await removeKeys(storage, { ...index, pendingProofs }, removed);
    });
  }

  function abandonKeyRotation(fingerprint: string) {
    return mutate(async (index, storage) => {
      const old = findKey(visibleKeys(index), fingerprint);
      const { replacedByFingerprint, rotationTargetEnvironmentIds: _targets, ...restored } = old;
      if (!replacedByFingerprint) throw new MobileSigningKeyError({ code: "rotation" });
      const replacement = findKey(index.keys, replacedByFingerprint);
      const keys = index.keys.map((key) => (key === old ? restored : key));
      const pendingProofs = index.pendingProofs.filter(
        (proof) => proof.rotationFingerprint !== old.fingerprint,
      );
      await removeKeys(storage, { ...index, keys, pendingProofs }, [replacement]);
    });
  }

  function setDefaultKey(fingerprint: string) {
    return mutate((index, storage) => {
      const key = findKey(visibleKeys(index), fingerprint);
      return writeIndex(storage, { ...index, defaultFingerprint: key.fingerprint });
    });
  }

  function setProjectKeyOverride(input: {
    readonly environmentId?: EnvironmentId;
    readonly projectId: ProjectId;
    readonly fingerprint: string | null;
  }) {
    return mutate((index, storage) => {
      const key = mobileSigningProjectKey(input.environmentId, input.projectId);
      const overrides =
        input.fingerprint === null
          ? { ...index.projectKeyOverrides }
          : {
              ...index.projectKeyOverrides,
              [key]: findKey(visibleKeys(index), input.fingerprint).fingerprint,
            };
      if (input.fingerprint === null) delete overrides[key];
      if (input.environmentId !== undefined) delete overrides[input.projectId];
      return writeIndex(storage, { ...index, projectKeyOverrides: overrides });
    });
  }

  function sign<T>(operation: (index: KeyIndex, storage: MobileSigningKeyStorage) => Promise<T>) {
    return run((index, storage) => operation(index, storage).catch(mobileSigningFailure)).catch(
      mobileSigningFailure,
    );
  }

  function signMessage(
    input: MessageSigner.MessageSignOptions & {
      readonly statement: SignedStatement;
      readonly text: string;
    },
  ): Promise<SignResult> {
    return sign<SignResult>(async (index, storage) => {
      const { statement, text } = input;
      if (input.environmentId !== undefined && input.environmentId !== statement.to.environmentId) {
        throw new MobileSigningKeyError({ code: "mismatch" });
      }
      const key = selectedKey(
        { ...index, keys: visibleKeys(index) },
        {
          ...input,
          environmentId: statement.to.environmentId,
        },
      );
      if (!key) throw new MobileSigningKeyError({ code: "missing" });
      const handles = statement.signers.filter((signer) => signer.startsWith("github:"));
      if (
        !handles.length ||
        handles.some((handle) => handle.toLowerCase() !== `github:${key.github.toLowerCase()}`)
      ) {
        throw new MobileSigningKeyError({ code: "mismatch" });
      }
      const secret = await signingSecret(storage, key);
      const armored = await pgp.signStatement({ ...secret, statement, text });
      return { is: "signed", armored };
    });
  }

  async function signedEntry(
    secret: OpenPgp.MobileSigningSecret,
    entry: RosterEntrySignable,
  ): Promise<SignedRosterEntry> {
    const armored = await pgp.signRosterEntryPayload({ ...secret, entry });
    return { ...entry, pinned: false, armored };
  }

  function signRosterEntry(
    input: DesktopSignRosterEntryInput,
  ): Promise<DesktopSignRosterEntryResult> {
    return sign<DesktopSignRosterEntryResult>(async (index, storage) => {
      const key = selectedKey(
        { ...index, keys: visibleKeys(index) },
        { fingerprint: input.signingFingerprint },
      );
      if (!key) return { is: "unavailable", why: "no_key" };
      const target = await pgp.inspectMobilePublicKey(input.publicKey);
      if (!target || (input.kind === "key-add" && !target.canSign))
        throw new MobileSigningKeyError({ code: "roster" });
      const entry = await signedEntry(await signingSecret(storage, key), {
        kind: input.kind,
        person: input.person.trim(),
        github: input.github,
        role: input.role,
        signedBy: key.fingerprint,
        publicKey: target.publicKey,
        createdAt: input.createdAt ?? DateTime.formatIso(DateTime.nowUnsafe()),
      });
      return { is: "signed", entry };
    });
  }

  function addPendingProof(proof: PendingRosterProof) {
    return mutate(async (index, storage) => {
      const checked = decodeProof(proof);
      const entry = { ...checked.entry, armored: armorSignature(checked.entry.armored) };
      const pendingProofs = addProof(index.pendingProofs, { ...checked, entry });
      await writeIndex(storage, { ...index, pendingProofs });
    });
  }

  function removePendingProof(proof: PendingRosterProof, environmentId?: EnvironmentId) {
    return mutate((index, storage) => {
      const armored = armorSignature(proof.entry.armored);
      const stored = index.pendingProofs.find((item) => item.entry.armored === armored);
      const rotating = index.keys.find(
        (key) => key.replacedByFingerprint && key.fingerprint === stored?.rotationFingerprint,
      );
      const keys = index.keys.map((key) =>
        key === rotating
          ? { ...key, rotationTargetEnvironmentIds: [...rotationTargets(key, index)] }
          : key,
      );
      return writeIndex(storage, {
        ...index,
        keys,
        pendingProofs: removeTarget(
          index.pendingProofs,
          (item) => item === stored,
          environmentId,
          rotating !== undefined,
        ),
      });
    });
  }

  function listPendingProofs(environmentId?: EnvironmentId) {
    return run(async (index) =>
      environmentId === undefined
        ? index.pendingProofs.filter(isPending)
        : index.pendingProofs.filter((proof) => proof.targetEnvironmentIds.includes(environmentId)),
    );
  }

  function startKeyRotation(input: StartKeyRotationInput) {
    return mutate(async (index, storage) => {
      const old = findKey(visibleKeys(index), input.fingerprint);
      if (old.replacedByFingerprint) {
        const replacement = findKey(index.keys, old.replacedByFingerprint);
        const targets = rotationTargets(old, index);
        const added = [...new Set(input.targetEnvironmentIds)].filter((id) => !targets.has(id));
        const rotationTargetEnvironmentIds = [...targets, ...added];
        const pendingProofs = index.pendingProofs.map((proof) =>
          proof.rotationFingerprint === old.fingerprint
            ? { ...proof, targetEnvironmentIds: [...proof.targetEnvironmentIds, ...added] }
            : proof,
        );
        if (added.length || old.rotationTargetEnvironmentIds?.length !== targets.size) {
          const keys = index.keys.map((key) =>
            key === old ? { ...old, rotationTargetEnvironmentIds } : key,
          );
          await writeIndex(storage, { ...index, keys, pendingProofs });
        }
        const proofs = pendingProofs.filter(
          (item) => item.rotationFingerprint === old.fingerprint && isPending(item),
        );
        return { replacement, proofs };
      }
      const rosterKey = input.roster?.keys.find(
        (item) => fingerprintOf(item.fingerprint) === old.fingerprint,
      );
      if (input.roster && (!rosterKey || rosterKey.removedAt || rosterKey.role !== "person")) {
        throw new MobileSigningKeyError({ code: "roster" });
      }
      const requireAuthentication = input.requireAuthentication ?? old.requireAuthentication;
      assertCanCreate(storage, requireAuthentication);
      const generated = await pgp.generateMobileSigningKey(old);
      const replacement = publicKeyInfo(generated, requireAuthentication);
      const secret = await signingSecret(storage, old);
      const aliases = rosterKey?.github ?? [];
      const common = {
        person: rosterKey?.person ?? old.person,
        github: aliases.some((alias) => alias.toLowerCase() === old.github.toLowerCase())
          ? aliases
          : [...aliases, old.github],
        role: "person" as const,
        signedBy: old.fingerprint,
      };
      const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const addAt = rosterKey
        ? Math.max(now, DateTime.toEpochMillis(DateTime.makeUnsafe(rosterKey.pinnedAt)) + 1)
        : now;
      const add = await signedEntry(secret, {
        ...common,
        kind: "key-add",
        publicKey: replacement.publicKey,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(addAt)),
      });
      const remove = await signedEntry(secret, {
        ...common,
        kind: "key-remove",
        publicKey: old.publicKey,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(addAt + 1)),
      });
      const rotationTargetEnvironmentIds = [...new Set(input.targetEnvironmentIds)];
      const proofs = [add, remove].map((entry) => ({
        entry,
        targetEnvironmentIds: rotationTargetEnvironmentIds,
        rotationFingerprint: old.fingerprint,
      }));
      const keys = index.keys.map((key) =>
        key === old
          ? { ...key, replacedByFingerprint: replacement.fingerprint, rotationTargetEnvironmentIds }
          : key,
      );
      await installSecret(storage, index, replacement, generated.privateKey, {
        ...index,
        keys: [...keys, replacement],
        pendingProofs: [...index.pendingProofs, ...proofs],
      });
      return { replacement, proofs };
    });
  }

  async function promoteReplacement(
    storage: MobileSigningKeyStorage,
    index: KeyIndex,
    old: MobileSigningKeyInfo,
    environmentId?: EnvironmentId,
  ) {
    if (!old.replacedByFingerprint) throw new MobileSigningKeyError({ code: "rotation" });
    const replacement = findKey(index.keys, old.replacedByFingerprint);
    await pgp.validateMobileSigningSecret(await signingSecret(storage, replacement));
    const pendingProofs = removeTarget(
      index.pendingProofs,
      (proof) =>
        proof.rotationFingerprint === old.fingerprint &&
        (environmentId !== undefined || !isPending(proof)),
      environmentId,
    );
    return removeKeys(storage, { ...index, pendingProofs }, [old], replacement);
  }

  function completeKeyRotation(fingerprint: string, environmentId?: EnvironmentId) {
    return mutate(async (index, storage) => {
      await promoteReplacement(
        storage,
        index,
        findKey(visibleKeys(index), fingerprint),
        environmentId,
      );
    });
  }

  function reconcileRotationWithRoster(
    environmentId: EnvironmentId,
    roster: IdentityRosterSnapshot,
  ) {
    return mutate(async (index, storage) => {
      const completed: string[] = [];
      let next = index;
      for (const old of visibleKeys(index)) {
        if (!old.replacedByFingerprint) continue;
        if (!rotationTargets(old, index).has(environmentId)) continue;
        const replacement = findKey(index.keys, old.replacedByFingerprint);
        const removed = roster.keys.some(
          (item) =>
            fingerprintOf(item.fingerprint) === old.fingerprint && item.removedAt !== undefined,
        );
        const trusted = roster.keys.some(
          (item) =>
            fingerprintOf(item.fingerprint) === replacement.fingerprint &&
            item.removedAt === undefined &&
            item.role === "person" &&
            item.github.some((handle) => handle.toLowerCase() === replacement.github.toLowerCase()),
        );
        if (!removed || !trusted) continue;
        next = await promoteReplacement(storage, next, old, environmentId);
        completed.push(old.fingerprint);
      }
      return completed;
    });
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  const stateAtom = Atom.make((get) => {
    get.addFinalizer(subscribe(() => get.refreshSelf()));
    return Effect.tryPromise({
      try: getKeysState,
      catch: () => new MobileSigningKeyError({ code: "storage" }),
    });
  }).pipe(Atom.keepAlive, Atom.withLabel("mobile:signed-messages:keys"));

  return {
    getKeysState,
    stateAtom,
    subscribe,
    createKey,
    deleteLocalKey,
    setDefaultKey,
    setProjectKeyOverride,
    signMessage,
    signRosterEntry,
    startKeyRotation,
    abandonKeyRotation,
    completeKeyRotation,
    reconcileRotationWithRoster,
    addPendingProof,
    removePendingProof,
    listPendingProofs,
  };
}

export type MobileSigningKeys = ReturnType<typeof makeMobileSigningKeys>;
export const mobileSigningKeys = makeMobileSigningKeys();
