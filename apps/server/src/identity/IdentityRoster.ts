import {
  IdentityError,
  type IdentityPinFirstInput,
  type IdentityRosterSnapshot,
  type IdentitySyncRosterResult,
  type PinnedRosterEntry,
  RosterEntry,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import {
  computeRosterFromLog,
  inspectPublicKey,
  rosterEntryContentHash,
  rosterEntrySignatureHash,
  validateRosterAdmission,
} from "@t3tools/shared/signatureVerify";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { isValidGitHubUsername } from "./GitHubKeys.ts";

const decodeRosterEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(RosterEntry));
const encodeRosterEntry = Schema.encodeEffect(Schema.fromJsonString(RosterEntry));
const isIdentityError = Schema.is(IdentityError);

interface IdentityLogRow {
  readonly content_hash: string;
  readonly signature_hash: string | null;
  readonly created_at: string;
  readonly entry_json: string;
}

const toStorageError = (message: string) => (cause: unknown) =>
  new IdentityError({
    code: "storage_error",
    message,
    cause,
  });

function validateGitHubHandles(handles: ReadonlyArray<string>): boolean {
  return handles.every((handle) => isValidGitHubUsername(handle));
}

export class IdentityRoster extends Context.Service<
  IdentityRoster,
  {
    readonly current: Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly changes: Stream.Stream<IdentityRosterSnapshot, IdentityError>;
    readonly pinFirst: (
      input: IdentityPinFirstInput,
    ) => Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly append: (
      entry: SignedRosterEntry,
    ) => Effect.Effect<IdentityRosterSnapshot, IdentityError>;
    readonly sync: (
      entries: ReadonlyArray<SignedRosterEntry>,
    ) => Effect.Effect<IdentitySyncRosterResult, IdentityError>;
  }
>()("t3/identity/IdentityRoster") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const writeLock = yield* Semaphore.make(1);

  yield* sql`
    CREATE TABLE IF NOT EXISTS identity_log (
      content_hash TEXT PRIMARY KEY,
      signature_hash TEXT UNIQUE,
      created_at TEXT NOT NULL,
      entry_json TEXT NOT NULL
    )
  `.pipe(Effect.mapError(toStorageError("Could not initialize identity_log table.")));

  yield* sql`
    CREATE INDEX IF NOT EXISTS identity_log_created_at
    ON identity_log (created_at)
  `.pipe(Effect.mapError(toStorageError("Could not initialize identity_log index.")));

  const readStoredEntries = Effect.fn("IdentityRoster.readStoredEntries")(function* () {
    const rows = yield* sql<IdentityLogRow>`
      SELECT content_hash, signature_hash, created_at, entry_json FROM identity_log
      ORDER BY created_at ASC, content_hash ASC
    `.pipe(Effect.mapError(toStorageError("Could not read identity_log.")));

    const entries: RosterEntry[] = [];
    for (const row of rows) {
      const decoded = yield* decodeRosterEntry(row.entry_json).pipe(
        Effect.mapError(toStorageError("Could not decode stored identity_log entry.")),
      );
      if (
        row.created_at !== decoded.createdAt ||
        row.content_hash !== rosterEntryContentHash(decoded) ||
        (decoded.pinned
          ? row.signature_hash !== null
          : row.signature_hash === null ||
            row.signature_hash !== rosterEntrySignatureHash(decoded.armored))
      ) {
        return yield* new IdentityError({
          code: "storage_error",
          message: "Stored roster entry does not match its record.",
        });
      }
      entries.push(decoded);
    }
    return entries;
  });

  const computeSnapshot = (entries: ReadonlyArray<RosterEntry>) =>
    Effect.tryPromise({
      try: () => computeRosterFromLog(entries),
      catch: (cause) =>
        new IdentityError({
          code: "storage_error",
          message: "Could not compute identity roster.",
          cause,
        }),
    }).pipe(Effect.map((computed) => computed.snapshot));

  const initial = yield* readStoredEntries().pipe(Effect.flatMap(computeSnapshot), Effect.result);
  if (Result.isFailure(initial)) {
    yield* Effect.logError("Signing roster unavailable. No signatures can be verified.", {
      message: initial.failure.message,
    });
    const unavailable = Effect.fail(initial.failure);
    return IdentityRoster.of({
      current: unavailable,
      changes: Stream.fail(initial.failure),
      pinFirst: Effect.fn("IdentityRoster.pinFirst")(() => unavailable),
      append: Effect.fn("IdentityRoster.append")(() => unavailable),
      sync: Effect.fn("IdentityRoster.sync")(() => unavailable),
    });
  }
  const snapshotRef = yield* SubscriptionRef.make(initial.success);

  const insertEntries = Effect.fn("IdentityRoster.insertEntries")(
    function* (entries: ReadonlyArray<RosterEntry>) {
      for (const entry of entries) {
        const contentHash = rosterEntryContentHash(entry);
        const signatureHash =
          entry.pinned === true ? null : rosterEntrySignatureHash(entry.armored);
        const encoded = yield* encodeRosterEntry(entry).pipe(
          Effect.mapError(toStorageError("Could not encode identity_log entry.")),
        );
        yield* sql`
          INSERT INTO identity_log (content_hash, signature_hash, created_at, entry_json)
          VALUES (${contentHash}, ${signatureHash}, ${entry.createdAt}, ${encoded})
          ON CONFLICT (content_hash) DO NOTHING
        `.pipe(Effect.mapError(toStorageError("Could not insert identity_log entry.")));
      }
    },
    (effect) =>
      effect.pipe(
        sql.withTransaction,
        Effect.mapError((cause) =>
          isIdentityError(cause)
            ? cause
            : new IdentityError({
                code: "storage_error",
                message: "Could not persist identity_log entries.",
                cause,
              }),
        ),
      ),
  );

  const pinFirst: IdentityRoster["Service"]["pinFirst"] = Effect.fn("IdentityRoster.pinFirst")(
    function* (input) {
      if (!validateGitHubHandles(input.github)) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "One or more GitHub usernames are invalid.",
        });
      }

      const parsed = yield* Effect.tryPromise({
        try: () => inspectPublicKey(input.publicKey),
        catch: (cause) =>
          new IdentityError({
            code: "invalid_input",
            message: "Could not inspect public key.",
            cause,
          }),
      });
      if (parsed === null || !parsed.canSign) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "Public key is unreadable or cannot sign.",
        });
      }

      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* readStoredEntries();
          if (existing.length > 0 && input.allowRecovery !== true) {
            return yield* new IdentityError({
              code: "already_pinned",
              message:
                "Roster already has a pinned key. Enable recovery to record a recovery break.",
            });
          }

          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const entry: PinnedRosterEntry = {
            kind: "key-add",
            pinned: true,
            person: input.person,
            github: [...input.github],
            role: input.role ?? "person",
            publicKey: parsed.armored,
            createdAt,
            signedBy: null,
            armored: null,
          };

          yield* insertEntries([entry]);
          const updatedEntries = yield* readStoredEntries();
          const snapshot = yield* computeSnapshot(updatedEntries);
          yield* SubscriptionRef.set(snapshotRef, snapshot);
          return snapshot;
        }),
      );
    },
  );

  const append: IdentityRoster["Service"]["append"] = Effect.fn("IdentityRoster.append")(
    function* (entry) {
      if (!validateGitHubHandles(entry.github)) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "One or more GitHub usernames are invalid.",
        });
      }

      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* readStoredEntries();
          if (existing.length === 0) {
            return yield* new IdentityError({
              code: "roster_empty",
              message: "Pin a first key before appending signed roster entries.",
            });
          }

          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const admission = yield* Effect.tryPromise({
            try: () => validateRosterAdmission(existing, [entry], { nowMs }),
            catch: (cause) =>
              new IdentityError({
                code: "verification_failed",
                message: "Could not verify roster entry.",
                cause,
              }),
          });

          if (admission.duplicates > 0) {
            return yield* new IdentityError({
              code: "verification_failed",
              message: "Roster entry has already been recorded.",
            });
          }

          if (admission.rejected.length > 0 || admission.added.length === 0) {
            return yield* new IdentityError({
              code: "verification_failed",
              message: admission.rejected[0]?.reason ?? "Roster entry verification failed.",
            });
          }

          yield* insertEntries(admission.added);
          yield* SubscriptionRef.set(snapshotRef, admission.snapshot);
          return admission.snapshot;
        }),
      );
    },
  );

  const sync: IdentityRoster["Service"]["sync"] = Effect.fn("IdentityRoster.sync")(
    function* (entries) {
      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* readStoredEntries();
          const validHandleEntries: SignedRosterEntry[] = [];
          let invalidHandleCount = 0;
          for (const entry of entries) {
            if (!validateGitHubHandles(entry.github)) {
              invalidHandleCount += 1;
              continue;
            }
            validHandleEntries.push(entry);
          }

          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const admission = yield* Effect.tryPromise({
            try: () => validateRosterAdmission(existing, validHandleEntries, { nowMs }),
            catch: (cause) =>
              new IdentityError({
                code: "verification_failed",
                message: "Could not verify synced roster entries.",
                cause,
              }),
          });

          if (admission.added.length > 0) {
            yield* insertEntries(admission.added);
            yield* SubscriptionRef.set(snapshotRef, admission.snapshot);
          }

          return {
            added: admission.added.length,
            rejected: invalidHandleCount + admission.rejected.length,
            roster: admission.snapshot,
          };
        }),
      );
    },
  );

  return IdentityRoster.of({
    current: SubscriptionRef.get(snapshotRef),
    changes: SubscriptionRef.changes(snapshotRef),
    pinFirst,
    append,
    sync,
  });
});

export const layer = Layer.effect(IdentityRoster, make);
