import {
  type DesktopCheckMessageInput,
  type DesktopCreateSigningKeyInput,
  type DesktopLocalCheckResult,
  type DesktopSigningKeyInfo,
  type DesktopSigningKeysState,
  type DesktopSignMessageInput,
  type DesktopSignResult,
  type DesktopSignRosterEntryInput,
  type DesktopSignRosterEntryResult,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  IdentityError,
  IdentityRosterSnapshot,
  IsoDateTime,
  ProjectId,
  type RosterEntry,
  SIGNER_PATTERN,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { inspectPublicKey } from "@t3tools/shared/signatureVerify";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  armorSignature,
  buildRosterEntrySignedBytes,
  buildSignedBytes,
} from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as OpenPgpDriver from "./OpenPgpDriver.ts";
import * as TouchId from "./TouchId.ts";

const StoredSigningKey = Schema.Struct({
  fingerprint: TrimmedNonEmptyString,
  keyId: TrimmedNonEmptyString,
  person: TrimmedNonEmptyString,
  github: TrimmedNonEmptyString,
  publicKey: TrimmedNonEmptyString,
  encryptedPrivateKey: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
type StoredSigningKey = typeof StoredSigningKey.Type;

const SigningKeysStoreDocument = Schema.Struct({
  version: Schema.Literal(1),
  keys: Schema.Array(StoredSigningKey),
  defaultFingerprint: Schema.NullOr(TrimmedNonEmptyString),
  projectKeyOverrides: Schema.Record(ProjectId, TrimmedNonEmptyString),
});
type SigningKeysStoreDocument = typeof SigningKeysStoreDocument.Type;

const EMPTY_STORE: SigningKeysStoreDocument = {
  version: 1,
  keys: [],
  defaultFingerprint: null,
  projectKeyOverrides: {},
};

const SigningKeysStoreJson = Schema.fromJsonString(SigningKeysStoreDocument);
const decodeStoreJson = Schema.decodeEffect(SigningKeysStoreJson);
const encodeStoreJson = Schema.encodeEffect(SigningKeysStoreJson);

const IdentityRosterSnapshotJson = Schema.fromJsonString(IdentityRosterSnapshot);
const decodeRosterJson = Schema.decodeEffect(IdentityRosterSnapshotJson);
const encodeRosterJson = Schema.encodeEffect(IdentityRosterSnapshotJson);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function normalizeFingerprint(value: string): string {
  return value.trim().toUpperCase();
}

function normalizeGithubHandle(value: string): string {
  return value.trim().toLowerCase();
}

function sanitizePublicMessage(message: string): string {
  if (
    message.includes("PRIVATE KEY") ||
    message.includes("PGP PRIVATE") ||
    message.includes("encryptedPrivateKey")
  ) {
    return "Signing operation failed.";
  }
  return message;
}

function toPublicKeyInfo(
  key: StoredSigningKey,
  store: SigningKeysStoreDocument,
): DesktopSigningKeyInfo {
  const projectIds = (Object.entries(store.projectKeyOverrides) as Array<[ProjectId, string]>)
    .filter(([, fp]) => normalizeFingerprint(fp) === normalizeFingerprint(key.fingerprint))
    .map(([projectId]) => projectId);
  return {
    fingerprint: key.fingerprint,
    keyId: key.keyId,
    person: key.person,
    github: key.github,
    publicKey: key.publicKey,
    createdAt: key.createdAt,
    isDefault:
      store.defaultFingerprint !== null &&
      normalizeFingerprint(store.defaultFingerprint) === normalizeFingerprint(key.fingerprint),
    projectIds,
  };
}

function toKeysState(store: SigningKeysStoreDocument): DesktopSigningKeysState {
  return {
    supported: true,
    keys: store.keys.map((key) => toPublicKeyInfo(key, store)),
    defaultFingerprint: store.defaultFingerprint,
    projectKeyOverrides: { ...store.projectKeyOverrides },
  };
}

function resolveKeyForMessage(
  store: SigningKeysStoreDocument,
  input: { readonly projectId?: ProjectId; readonly fingerprint?: string },
): { readonly found: StoredSigningKey } | { readonly error: "no_key" | "not_found" } {
  if (input.fingerprint !== undefined) {
    const target = normalizeFingerprint(input.fingerprint);
    const match = store.keys.find((key) => normalizeFingerprint(key.fingerprint) === target);
    return match !== undefined ? { found: match } : { error: "not_found" };
  }
  if (store.keys.length === 0) {
    return { error: "no_key" };
  }
  if (input.projectId !== undefined) {
    const override = store.projectKeyOverrides[input.projectId];
    if (override !== undefined) {
      const target = normalizeFingerprint(override);
      const match = store.keys.find((key) => normalizeFingerprint(key.fingerprint) === target);
      if (match !== undefined) {
        return { found: match };
      }
    }
  }
  if (store.defaultFingerprint !== null) {
    const target = normalizeFingerprint(store.defaultFingerprint);
    const match = store.keys.find((key) => normalizeFingerprint(key.fingerprint) === target);
    if (match !== undefined) {
      return { found: match };
    }
  }
  const fallback = store.keys[0];
  return fallback !== undefined ? { found: fallback } : { error: "no_key" };
}

function statementMatchesKey(signers: ReadonlyArray<string>, key: StoredSigningKey): boolean {
  const expected = `github:${normalizeGithubHandle(key.github)}`;
  let matchedExpected = false;
  for (const signer of signers) {
    const lower = signer.toLowerCase();
    if (lower.startsWith("github:")) {
      if (lower !== expected) {
        return false;
      }
      matchedExpected = true;
    }
  }
  return matchedExpected;
}

export class SigningKeys extends Context.Service<
  SigningKeys,
  {
    readonly getKeysState: Effect.Effect<DesktopSigningKeysState, IdentityError>;
    readonly createKey: (
      input: DesktopCreateSigningKeyInput,
    ) => Effect.Effect<DesktopSigningKeyInfo, IdentityError>;
    readonly setDefaultKey: (
      fingerprint: string,
    ) => Effect.Effect<DesktopSigningKeysState, IdentityError>;
    readonly setProjectKey: (input: {
      readonly projectId: ProjectId;
      readonly fingerprint: string | null;
    }) => Effect.Effect<DesktopSigningKeysState, IdentityError>;
    readonly deleteKey: (
      fingerprint: string,
    ) => Effect.Effect<DesktopSigningKeysState, IdentityError>;
    readonly signMessage: (input: DesktopSignMessageInput) => Effect.Effect<DesktopSignResult>;
    readonly signRosterEntry: (
      input: DesktopSignRosterEntryInput,
    ) => Effect.Effect<DesktopSignRosterEntryResult>;
    readonly checkMessage: (
      input: DesktopCheckMessageInput,
    ) => Effect.Effect<DesktopLocalCheckResult, IdentityError>;
    readonly syncLocalRoster: (
      entries: ReadonlyArray<RosterEntry>,
    ) => Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly getLocalRoster: Effect.Effect<IdentityRosterSnapshot, IdentityError>;
  }
>()("@t3tools/desktop/identity/SigningKeys") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const touchId = yield* TouchId.TouchId;
  const openPgp = yield* OpenPgpDriver.OpenPgpDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);

  const keysFilePath = path.join(environment.stateDir, "signing-keys.json");
  const localRosterPath = path.join(environment.stateDir, "local-roster.json");

  const isDarwin = environment.platform === "darwin";

  const isSupported = Effect.gen(function* () {
    if (!isDarwin) {
      return false;
    }
    return yield* safeStorage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false));
  });

  const requireSupported = Effect.gen(function* () {
    if (!(yield* isSupported)) {
      return yield* new IdentityError({
        code: "not_available",
        message: "Mac signing with Keychain encryption is not available on this device.",
      });
    }
  });

  const storageError = (message: string) => (cause: { readonly _tag: string }) =>
    new IdentityError({ code: "storage_error", message, cause: cause._tag });

  const readDocument = Effect.fn("SigningKeys.readDocument")(function* <T>(
    filePath: string,
    empty: T,
    decode: (raw: string) => Effect.Effect<T, Schema.SchemaError>,
  ) {
    if (
      !(yield* fileSystem
        .exists(filePath)
        .pipe(Effect.mapError(storageError("Could not access identity storage."))))
    )
      return empty;
    const raw = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.mapError(storageError("Could not read identity storage.")));
    return yield* decode(raw).pipe(
      Effect.mapError(storageError("Identity storage is unreadable.")),
    );
  });
  const writeDocument = Effect.fn("SigningKeys.writeDocument")(function* (
    filePath: string,
    data: Effect.Effect<string, Schema.SchemaError>,
  ) {
    const contents = yield* data.pipe(
      Effect.mapError(storageError("Could not encode identity storage.")),
    );
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(storageError("Could not save identity storage.")),
    );
  });
  const readStore = readDocument(keysFilePath, EMPTY_STORE, decodeStoreJson);
  const writeStore = (store: SigningKeysStoreDocument) =>
    writeDocument(keysFilePath, encodeStoreJson(store));
  const readLocalRoster = Effect.gen(function* () {
    if (!isDarwin) return EMPTY_IDENTITY_ROSTER_SNAPSHOT;
    return yield* readDocument(localRosterPath, EMPTY_IDENTITY_ROSTER_SNAPSHOT, decodeRosterJson);
  });
  const writeLocalRoster = (roster: IdentityRosterSnapshot) =>
    writeDocument(localRosterPath, encodeRosterJson(roster));

  const sign = Effect.fn("SigningKeys.sign")(function* (
    key: StoredSigningKey,
    build: () => Uint8Array,
  ) {
    const text = yield* Effect.try({
      try: () => utf8Decoder.decode(build()),
      catch: () => "Invalid signing request.",
    });
    const decoded = Base64.decode(key.encryptedPrivateKey);
    if (Result.isFailure(decoded))
      return yield* Effect.fail("The stored signing key is unreadable.");
    const privateKey = yield* safeStorage
      .decryptString(decoded.success)
      .pipe(Effect.mapError(() => "Could not unlock the signing key from Keychain."));
    const signature = yield* openPgp
      .signCanonicalText({ privateKey, text })
      .pipe(Effect.mapError(() => "Could not sign with this key."));
    return yield* Effect.try({
      try: () => armorSignature(signature),
      catch: () => "Invalid signature block.",
    });
  });

  const getKeysState = Effect.fn("SigningKeys.getKeysState")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (!isDarwin) {
          return {
            supported: false,
            keys: [],
            defaultFingerprint: null,
            projectKeyOverrides: {},
          } satisfies DesktopSigningKeysState;
        }
        const store = yield* readStore;
        if (!(yield* isSupported)) {
          if (store.keys.length > 0) {
            return yield* new IdentityError({
              code: "storage_error",
              message: "Could not unlock the signing key from Keychain.",
            });
          }
          return {
            supported: false,
            keys: [],
            defaultFingerprint: null,
            projectKeyOverrides: {},
          } satisfies DesktopSigningKeysState;
        }
        return toKeysState(store);
      }),
    );
  });

  const authorize = (reason: string) =>
    touchId.authorize(reason).pipe(
      Effect.mapError(
        (error) =>
          new IdentityError({
            code: "permission_denied",
            message: sanitizePublicMessage(error.message),
          }),
      ),
    );
  const authorizeRosterChange = Effect.fn("SigningKeys.authorizeRosterChange")(function* (
    action: string,
    entry: { readonly person: string; readonly publicKey: string },
  ) {
    const invalid = () =>
      new IdentityError({ code: "invalid_input", message: "Invalid roster public key." });
    const key = yield* Effect.tryPromise({
      try: () => inspectPublicKey(entry.publicKey),
      catch: invalid,
    });
    if (key === null) return yield* invalid();
    yield* authorize(`${action} ${entry.person.trim()} (${key.fingerprint.slice(-12)})`);
  });

  const createKey = Effect.fn("SigningKeys.createKey")(function* (
    input: DesktopCreateSigningKeyInput,
  ) {
    yield* requireSupported;
    const person = input.person.trim();
    const github = input.github.trim();
    if (person.length === 0 || github.length === 0 || !SIGNER_PATTERN.test(`github:${github}`)) {
      return yield* new IdentityError({
        code: "invalid_input",
        message: "Enter a valid name and GitHub username.",
      });
    }
    const checkAvailable = Effect.gen(function* () {
      const store = yield* readStore;
      const normalizedGithub = normalizeGithubHandle(github);
      if (store.keys.some((key) => normalizeGithubHandle(key.github) === normalizedGithub)) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "A signing key already exists for this GitHub account.",
        });
      }

      return store;
    });
    yield* checkAvailable;
    yield* authorize(`Create a T3 Code signing key for ${person} (@${github})`);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* requireSupported;
        const store = yield* checkAvailable;
        const generated = yield* openPgp.generateKey({ person, github }).pipe(
          Effect.mapError(
            (error) =>
              new IdentityError({
                code: "storage_error",
                message: sanitizePublicMessage(error.message),
              }),
          ),
        );

        const encryptedBytes = yield* safeStorage
          .encryptString(generated.privateKey)
          .pipe(Effect.mapError(storageError("Could not encrypt the signing key with Keychain.")));

        const fingerprint = normalizeFingerprint(generated.fingerprint);
        const keyId = normalizeFingerprint(generated.keyId);
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const storedKey: StoredSigningKey = {
          fingerprint,
          keyId,
          person,
          github,
          publicKey: generated.publicKey.replace(/\r\n/g, "\n").trim(),
          encryptedPrivateKey: Base64.encode(encryptedBytes),
          createdAt,
        };

        const nextDefault =
          store.keys.length === 0 ||
          input.setAsDefault === true ||
          store.defaultFingerprint === null
            ? fingerprint
            : store.defaultFingerprint;
        const nextStore: SigningKeysStoreDocument = {
          version: 1,
          keys: [...store.keys, storedKey],
          defaultFingerprint: nextDefault,
          projectKeyOverrides: { ...store.projectKeyOverrides },
        };

        yield* writeStore(nextStore);
        return toPublicKeyInfo(storedKey, nextStore);
      }),
    );
  });

  const setDefaultKey = Effect.fn("SigningKeys.setDefaultKey")(function* (fingerprint: string) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* requireSupported;
        const store = yield* readStore;
        const target = normalizeFingerprint(fingerprint);
        const match = store.keys.find((key) => normalizeFingerprint(key.fingerprint) === target);
        if (match === undefined) {
          return yield* new IdentityError({
            code: "not_found",
            message: "Signing key not found.",
          });
        }
        const nextStore: SigningKeysStoreDocument = {
          ...store,
          defaultFingerprint: match.fingerprint,
        };
        yield* writeStore(nextStore);
        return toKeysState(nextStore);
      }),
    );
  });

  const setProjectKey = Effect.fn("SigningKeys.setProjectKey")(function* (input: {
    readonly projectId: ProjectId;
    readonly fingerprint: string | null;
  }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* requireSupported;
        const store = yield* readStore;
        const nextOverrides: Record<ProjectId, string> = { ...store.projectKeyOverrides };
        if (input.fingerprint === null) {
          delete nextOverrides[input.projectId];
        } else {
          const target = normalizeFingerprint(input.fingerprint);
          const match = store.keys.find((key) => normalizeFingerprint(key.fingerprint) === target);
          if (match === undefined) {
            return yield* new IdentityError({
              code: "not_found",
              message: "Signing key not found.",
            });
          }
          nextOverrides[input.projectId] = match.fingerprint;
        }
        const nextStore: SigningKeysStoreDocument = {
          ...store,
          projectKeyOverrides: nextOverrides,
        };
        yield* writeStore(nextStore);
        return toKeysState(nextStore);
      }),
    );
  });

  const deleteKey = Effect.fn("SigningKeys.deleteKey")(function* (fingerprint: string) {
    const findKey = Effect.gen(function* () {
      yield* requireSupported;
      const store = yield* readStore;
      const target = normalizeFingerprint(fingerprint);
      const match = store.keys.find((key) => normalizeFingerprint(key.fingerprint) === target);
      if (match === undefined) {
        return yield* new IdentityError({
          code: "not_found",
          message: "Signing key not found.",
        });
      }

      return { store, target, match };
    });
    const { match } = yield* findKey;
    yield* authorize(
      `Delete the signing key for ${match.person} (${match.fingerprint.slice(-12)})`,
    );
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { store, target } = yield* findKey;
        const remainingKeys = store.keys.filter(
          (key) => normalizeFingerprint(key.fingerprint) !== target,
        );
        const nextOverrides: Record<ProjectId, string> = {};
        for (const [projectId, fp] of Object.entries(store.projectKeyOverrides) as Array<
          [ProjectId, string]
        >) {
          if (normalizeFingerprint(fp) !== target) {
            nextOverrides[projectId] = fp;
          }
        }
        const nextDefault =
          store.defaultFingerprint !== null &&
          normalizeFingerprint(store.defaultFingerprint) === target
            ? (remainingKeys[0]?.fingerprint ?? null)
            : store.defaultFingerprint;

        const nextStore: SigningKeysStoreDocument = {
          version: 1,
          keys: remainingKeys,
          defaultFingerprint: nextDefault,
          projectKeyOverrides: nextOverrides,
        };
        yield* writeStore(nextStore);
        return toKeysState(nextStore);
      }),
    );
  });

  const signMessage = Effect.fn("SigningKeys.signMessage")(function* (
    input: DesktopSignMessageInput,
  ): Effect.fn.Return<DesktopSignResult> {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (!isDarwin) {
          return { is: "unavailable", why: "client" } satisfies DesktopSignResult;
        }
        const storeResult = yield* Effect.result(readStore);
        if (Result.isFailure(storeResult)) {
          return {
            is: "failed",
            message: sanitizePublicMessage(storeResult.failure.message),
          } satisfies DesktopSignResult;
        }
        if (!(yield* isSupported)) {
          return storeResult.success.keys.length > 0
            ? ({
                is: "failed",
                message: "Could not unlock the signing key from Keychain.",
              } satisfies DesktopSignResult)
            : ({ is: "unavailable", why: "client" } satisfies DesktopSignResult);
        }
        const resolved = resolveKeyForMessage(storeResult.success, {
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
        });
        if ("error" in resolved) {
          return resolved.error === "no_key"
            ? ({ is: "unavailable", why: "no_key" } satisfies DesktopSignResult)
            : ({
                is: "failed",
                message: "The requested signing key was not found on this Mac.",
              } satisfies DesktopSignResult);
        }
        const key = resolved.found;
        if (!statementMatchesKey(input.statement.signers, key)) {
          return {
            is: "failed",
            message: "The statement signer does not match the selected signing key.",
          } satisfies DesktopSignResult;
        }

        const result = yield* Effect.result(
          sign(key, () => buildSignedBytes(input.statement, input.text)),
        );
        return Result.isFailure(result)
          ? ({ is: "failed", message: result.failure } as const)
          : ({ is: "signed", armored: result.success } as const);
      }),
    );
  });

  const signRosterEntry = Effect.fn("SigningKeys.signRosterEntry")(function* (
    input: DesktopSignRosterEntryInput,
  ): Effect.fn.Return<DesktopSignRosterEntryResult> {
    if (!isDarwin) {
      return { is: "unavailable", why: "client" } satisfies DesktopSignRosterEntryResult;
    }
    const storeResult = yield* Effect.result(readStore);
    if (Result.isFailure(storeResult)) {
      return {
        is: "failed",
        message: sanitizePublicMessage(storeResult.failure.message),
      } satisfies DesktopSignRosterEntryResult;
    }
    if (!(yield* isSupported)) {
      return storeResult.success.keys.length > 0
        ? ({
            is: "failed",
            message: "Could not unlock the signing key from Keychain.",
          } satisfies DesktopSignRosterEntryResult)
        : ({ is: "unavailable", why: "client" } satisfies DesktopSignRosterEntryResult);
    }
    const resolved = resolveKeyForMessage(
      storeResult.success,
      input.signingFingerprint === undefined ? {} : { fingerprint: input.signingFingerprint },
    );
    if ("error" in resolved) {
      return resolved.error === "no_key"
        ? ({ is: "unavailable", why: "no_key" } satisfies DesktopSignRosterEntryResult)
        : ({
            is: "failed",
            message: "The requested signing key was not found on this Mac.",
          } satisfies DesktopSignRosterEntryResult);
    }
    const authorization = yield* Effect.result(
      authorizeRosterChange(
        input.kind === "key-add" ? "Add roster key for" : "Remove roster key for",
        input,
      ),
    );
    if (Result.isFailure(authorization))
      return { is: "failed", message: authorization.failure.message };
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* Effect.result(readStore);
        if (Result.isFailure(latest))
          return { is: "failed", message: latest.failure.message } as const;
        const signingKey = latest.success.keys.find(
          (key) => key.fingerprint === resolved.found.fingerprint,
        );
        if (!signingKey || !(yield* isSupported))
          return { is: "failed", message: "Signing key no longer available." } as const;
        const createdAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
        const normalizedPublicKey = input.publicKey.replace(/\r\n/g, "\n").trim();

        const entry = {
          kind: input.kind,
          person: input.person,
          github: input.github,
          role: input.role,
          publicKey: normalizedPublicKey,
          signedBy: signingKey.fingerprint,
          createdAt,
        };
        const result = yield* Effect.result(
          sign(signingKey, () => buildRosterEntrySignedBytes(entry)),
        );
        if (Result.isFailure(result)) return { is: "failed", message: result.failure } as const;
        return {
          is: "signed",
          entry: { ...entry, pinned: false, armored: result.success },
        } as const;
      }),
    );
  });

  const syncLocalRoster = Effect.fn("SigningKeys.syncLocalRoster")(function* (
    entries: ReadonlyArray<RosterEntry>,
  ) {
    if (!isDarwin) return EMPTY_IDENTITY_ROSTER_SNAPSHOT;
    for (const entry of entries) {
      if (entry.pinned) yield* authorizeRosterChange("Pin roster key for", entry);
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* readLocalRoster;
        const merged = [...existing.log, ...entries];
        const replayed = yield* openPgp.replayRoster(merged).pipe(
          Effect.mapError(
            (error) =>
              new IdentityError({
                code: "verification_failed",
                message: sanitizePublicMessage(error.message),
              }),
          ),
        );
        yield* writeLocalRoster(replayed);
        return replayed;
      }),
    );
  });

  const getLocalRoster = Effect.fn("SigningKeys.getLocalRoster")(function* () {
    return yield* lock.withPermits(1)(readLocalRoster);
  });

  const checkMessage = Effect.fn("SigningKeys.checkMessage")(function* (
    input: DesktopCheckMessageInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const localRoster = yield* readLocalRoster;
        const verified = yield* openPgp
          .verifyMessage({
            statement: input.statement,
            armored: input.armored,
            text: input.text,
            roster: localRoster,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new IdentityError({
                  code: "verification_failed",
                  message: sanitizePublicMessage(error.message),
                }),
            ),
          );
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        return {
          checkedAt,
          fingerprint: verified.fingerprint,
          verdict: verified.verdict,
          ...(verified.signerName !== undefined ? { signerName: verified.signerName } : {}),
          ...(verified.signerGithub !== undefined ? { signerGithub: verified.signerGithub } : {}),
          ...(verified.keyRemovedLater !== undefined
            ? { keyRemovedLater: verified.keyRemovedLater }
            : {}),
        } satisfies DesktopLocalCheckResult;
      }),
    );
  });

  return SigningKeys.of({
    getKeysState: getKeysState(),
    createKey,
    setDefaultKey,
    setProjectKey,
    deleteKey,
    signMessage,
    signRosterEntry,
    checkMessage,
    syncLocalRoster,
    getLocalRoster: getLocalRoster(),
  });
});

export const layer = Layer.effect(SigningKeys, make);
