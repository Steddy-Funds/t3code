import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  IdentityError,
  MessageId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  OrchestrationV2ConversationMessageJson,
  SignedStatement,
  ThreadId,
  isProviderNativeSubagentThread,
  type IdentityNotifyOverrideResult,
  type IdentityOverridesSnapshot,
  type IdentityRecordOverrideInput,
  type IdentityRosterSnapshot,
  type IdentitySyncOverridesResult,
  type IsoDateTime,
  type MessageRef,
  type OrchestrationV2ThreadShell,
  type OverrideHolder,
  type OverrideHow,
  type OverrideRecord,
  type QuoteContextRecord,
  type QuotedSigner,
  type RosterKey,
} from "@t3tools/contracts";
import { isOverridableMessageId } from "@t3tools/shared/questionAnswers";
import { compareIsoInstants, normalizeFingerprint } from "@t3tools/shared/signatureVerify";
import { extractSignatureBody, sha256Hex } from "@t3tools/shared/signedText";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as SignatureCheck from "./SignatureCheck.ts";

const MAX_NOTIFY_THREADS = 10;
const MAX_PENDING_OVERRIDES = 2_000;
const OVERRIDE_NOTIFY_MESSAGE_PREFIX = "message:override-notify:";
const HOLDERS_BACKFILLED_META_KEY = "holders_backfilled";
const TRIGGERS_VERSION_META_KEY = "triggers_version";
const CURRENT_TRIGGERS_VERSION = "2";

const decodeStoredStatement = Schema.decodeUnknownEffect(Schema.fromJsonString(SignedStatement));
const encodeStoredStatement = Schema.encodeEffect(Schema.fromJsonString(SignedStatement));
const decodeStoredMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

type StoredOverrideStatus = "active" | "pending_key" | "unverified_target";

export interface OverrideTargetSigner {
  readonly person?: string | undefined;
  readonly fingerprint?: string | undefined;
}

interface StoredOverrideRow {
  readonly sigHash: string;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly targetMessageId: MessageId;
  readonly byEnvironmentId: EnvironmentId;
  readonly byThreadId: ThreadId;
  readonly byMessageId: MessageId;
  readonly how: OverrideHow;
  readonly signedAt: IsoDateTime;
  readonly firstSeenAt: IsoDateTime;
  readonly effectiveAt: IsoDateTime;
  readonly signerFingerprint: string;
  readonly signerPerson: string | null;
  readonly text: string;
  readonly statementJson: string;
  readonly armored: string;
  readonly status: StoredOverrideStatus;
}

interface StoredOverrideEntry {
  readonly sigHash: string;
  readonly record: OverrideRecord;
  readonly signedAt: IsoDateTime;
  readonly firstSeenAt: IsoDateTime;
  readonly signerFingerprint: string;
  readonly signerPerson: string | null;
  readonly status: StoredOverrideStatus;
}

interface HolderRow {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly active: number;
  readonly settled: number;
  readonly alreadyNotified: number;
}

function minIsoDate(a: IsoDateTime, b: IsoDateTime): IsoDateTime {
  return compareIsoInstants(a, b) <= 0 ? a : b;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareOverrideEntries(a: StoredOverrideEntry, b: StoredOverrideEntry): number {
  const byEffective = compareIsoInstants(a.record.at, b.record.at);
  if (byEffective !== 0) return byEffective;
  const bySigned = compareIsoInstants(a.signedAt, b.signedAt);
  if (bySigned !== 0) return bySigned;
  if (a.record.how !== b.record.how) {
    return a.record.how === "withdrawn" ? 1 : -1;
  }
  const byEnv = compareStrings(a.record.by.environmentId, b.record.by.environmentId);
  if (byEnv !== 0) return byEnv;
  const byThread = compareStrings(a.record.by.threadId, b.record.by.threadId);
  if (byThread !== 0) return byThread;
  const byMessage = compareStrings(a.record.by.messageId, b.record.by.messageId);
  if (byMessage !== 0) return byMessage;
  return compareStrings(a.sigHash, b.sigHash);
}

function sameMessageRef(a: MessageRef, b: MessageRef): boolean {
  return (
    a.environmentId === b.environmentId && a.threadId === b.threadId && a.messageId === b.messageId
  );
}

function refKey(ref: MessageRef): string {
  return `${ref.environmentId}\0${ref.threadId}\0${ref.messageId}`;
}

function findRosterKey(roster: IdentityRosterSnapshot, fingerprint: string): RosterKey | undefined {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return undefined;
  return roster.keys.find((key) => normalizeFingerprint(key.fingerprint) === normalized);
}

function resolveTargetSignerPerson(
  targetSigner: OverrideTargetSigner,
  roster: IdentityRosterSnapshot,
): string | null {
  if (targetSigner.fingerprint !== undefined) {
    const key = findRosterKey(roster, targetSigner.fingerprint);
    if (key === undefined || key.role !== "person") return null;
    if (targetSigner.person !== undefined && targetSigner.person !== key.person) {
      return null;
    }
    return key.person;
  }
  if (targetSigner.person !== undefined) {
    return targetSigner.person;
  }
  return null;
}

function rosterFingerprintTag(roster: IdentityRosterSnapshot): string {
  return roster.keys
    .map(
      (key) =>
        `${normalizeFingerprint(key.fingerprint)}:${key.person}:${key.role}:${key.removedAt ?? ""}:${key.github.join(",")}`,
    )
    .toSorted()
    .join("|");
}

function overrideHowForStatement(statement: SignedStatement): OverrideHow | null {
  if (statement.overrides === undefined) return null;
  if (statement.kind === "retract") return "withdrawn";
  if (statement.kind === "message" || statement.kind === "edit") return "replaced";
  return null;
}

function computeSigHash(armored: string): string | null {
  try {
    return sha256Hex(extractSignatureBody(armored));
  } catch {
    return null;
  }
}

function isSettledOrArchived(shell: OrchestrationV2ThreadShell): boolean {
  return (
    shell.archivedAt !== null || shell.settledOverride === "settled" || shell.settledAt !== null
  );
}

function isPermanentNonDeliverable(shell: OrchestrationV2ThreadShell): boolean {
  return (
    isProviderNativeSubagentThread(shell) ||
    shell.handoff?.state === "departing" ||
    shell.handoff?.state === "departed"
  );
}

function computePendingCandidateHash(sigHash: string, statementJson: string, text: string): string {
  return sha256Hex(`${sigHash}\0${statementJson}\0${text}`);
}

interface StoredPendingRow {
  readonly candidateHash: string;
  readonly sigHash: string;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly targetMessageId: MessageId;
  readonly byEnvironmentId: EnvironmentId;
  readonly byThreadId: ThreadId;
  readonly byMessageId: MessageId;
  readonly how: OverrideHow;
  readonly signedAt: IsoDateTime;
  readonly firstSeenAt: IsoDateTime;
  readonly effectiveAt: IsoDateTime;
  readonly signerFingerprint: string;
  readonly text: string;
  readonly statementJson: string;
  readonly armored: string;
  readonly createdAt: IsoDateTime;
}

const isIdentityError = Schema.is(IdentityError);

function mapStorageError(operation: string) {
  return (cause: unknown): IdentityError =>
    isIdentityError(cause)
      ? cause
      : new IdentityError({
          code: "storage_error",
          message: `${operation} failed.`,
          cause,
        });
}

function stripTargetUnchecked(record: OverrideRecord): OverrideRecord {
  if (record.targetUnchecked === undefined) return record;
  const { targetUnchecked: _, ...rest } = record;
  return rest;
}

function buildOverrideNoticeText(
  entry: StoredOverrideEntry,
  signerName: string | undefined,
): { readonly summary: string; readonly text: string } {
  const actor = signerName ?? entry.signerPerson ?? "The author";
  const action = entry.record.how === "withdrawn" ? "withdrew" : "replaced";
  const verbPast = entry.record.how === "withdrawn" ? "withdrawn" : "replaced";
  const summary = `${actor} ${action} a quoted message`;
  const targetRef = `${entry.record.target.environmentId}/${entry.record.target.threadId}/${entry.record.target.messageId}`;
  const text = `A quoted message (${targetRef}) was ${verbPast} by ${actor}. See the attached quote for the ${entry.record.how === "withdrawn" ? "withdrawal statement" : "replacement message"}.`;
  return { summary, text };
}

export class Overrides extends Context.Service<
  Overrides,
  {
    readonly record: (
      input: IdentityRecordOverrideInput,
    ) => Effect.Effect<OverrideRecord, IdentityError>;
    readonly of: (
      ref: MessageRef,
      targetSigner?: OverrideTargetSigner,
    ) => Effect.Effect<OverrideRecord | null, IdentityError>;
    readonly ofMany: (
      refs: ReadonlyArray<MessageRef>,
      targetSigners?: ReadonlyArray<OverrideTargetSigner | undefined>,
    ) => Effect.Effect<ReadonlyArray<OverrideRecord>, IdentityError>;
    readonly holders: (
      ref: MessageRef,
    ) => Effect.Effect<ReadonlyArray<OverrideHolder>, IdentityError>;
    readonly notify: (
      ref: MessageRef,
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<IdentityNotifyOverrideResult, IdentityError>;
    readonly sync: (
      overrides: ReadonlyArray<OverrideRecord>,
    ) => Effect.Effect<IdentitySyncOverridesResult, IdentityError>;
    readonly changes: Stream.Stream<IdentityOverridesSnapshot, IdentityError>;
  }
>()("t3/identity/Overrides") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rosterService = yield* IdentityRoster.IdentityRoster;
  const signatureCheck = yield* SignatureCheck.SignatureCheck;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const localEnvironmentId = yield* serverEnvironment.getEnvironmentId;

  yield* sql`
    CREATE TABLE IF NOT EXISTS overrides (
      sig_hash TEXT PRIMARY KEY,
      target_environment_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_message_id TEXT NOT NULL,
      by_environment_id TEXT NOT NULL,
      by_thread_id TEXT NOT NULL,
      by_message_id TEXT NOT NULL,
      how TEXT NOT NULL CHECK (how IN ('withdrawn', 'replaced')),
      signed_at TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      effective_at TEXT NOT NULL,
      signer_fingerprint TEXT NOT NULL,
      signer_person TEXT,
      text TEXT NOT NULL,
      statement_json TEXT NOT NULL,
      armored TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'pending_key', 'unverified_target'))
    )
  `;
  const existingOverridesTable = yield* sql<{ readonly sql: string | null }>`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'overrides'
  `;
  const overridesDdl = existingOverridesTable[0]?.sql ?? "";
  if (overridesDdl.length > 0 && !overridesDdl.includes("unverified_target")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`ALTER TABLE overrides RENAME TO overrides_v1_tmp`;
        yield* sql`
          CREATE TABLE overrides (
            sig_hash TEXT PRIMARY KEY,
            target_environment_id TEXT NOT NULL,
            target_thread_id TEXT NOT NULL,
            target_message_id TEXT NOT NULL,
            by_environment_id TEXT NOT NULL,
            by_thread_id TEXT NOT NULL,
            by_message_id TEXT NOT NULL,
            how TEXT NOT NULL CHECK (how IN ('withdrawn', 'replaced')),
            signed_at TEXT NOT NULL,
            first_seen_at TEXT NOT NULL,
            effective_at TEXT NOT NULL,
            signer_fingerprint TEXT NOT NULL,
            signer_person TEXT,
            text TEXT NOT NULL,
            statement_json TEXT NOT NULL,
            armored TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('active', 'pending_key', 'unverified_target'))
          )
        `;
        yield* sql`INSERT INTO overrides SELECT * FROM overrides_v1_tmp`;
        yield* sql`DROP TABLE overrides_v1_tmp`;
      }),
    );
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS overrides_target_status_idx
    ON overrides (target_environment_id, target_thread_id, target_message_id, status)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS overrides_status_idx
    ON overrides (status)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS overrides_by_idx
    ON overrides (by_environment_id, by_thread_id, by_message_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS override_pending_keys (
      candidate_hash TEXT PRIMARY KEY,
      sig_hash TEXT NOT NULL,
      target_environment_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_message_id TEXT NOT NULL,
      by_environment_id TEXT NOT NULL,
      by_thread_id TEXT NOT NULL,
      by_message_id TEXT NOT NULL,
      how TEXT NOT NULL CHECK (how IN ('withdrawn', 'replaced')),
      signed_at TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      effective_at TEXT NOT NULL,
      signer_fingerprint TEXT NOT NULL,
      text TEXT NOT NULL,
      statement_json TEXT NOT NULL,
      armored TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS override_pending_keys_sig_hash_idx
    ON override_pending_keys (sig_hash)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS override_pending_keys_created_at_idx
    ON override_pending_keys (created_at ASC, candidate_hash ASC)
  `;

  const legacyPendingRows = yield* sql<StoredOverrideRow>`
    SELECT
      sig_hash AS "sigHash",
      target_environment_id AS "targetEnvironmentId",
      target_thread_id AS "targetThreadId",
      target_message_id AS "targetMessageId",
      by_environment_id AS "byEnvironmentId",
      by_thread_id AS "byThreadId",
      by_message_id AS "byMessageId",
      how,
      signed_at AS "signedAt",
      first_seen_at AS "firstSeenAt",
      effective_at AS "effectiveAt",
      signer_fingerprint AS "signerFingerprint",
      signer_person AS "signerPerson",
      text,
      statement_json AS "statementJson",
      armored,
      status
    FROM overrides
    WHERE status = 'pending_key'
  `;
  if (legacyPendingRows.length > 0) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const row of legacyPendingRows) {
          const candidateHash = computePendingCandidateHash(
            row.sigHash,
            row.statementJson,
            row.text,
          );
          yield* sql`
            INSERT OR IGNORE INTO override_pending_keys (
              candidate_hash,
              sig_hash,
              target_environment_id,
              target_thread_id,
              target_message_id,
              by_environment_id,
              by_thread_id,
              by_message_id,
              how,
              signed_at,
              first_seen_at,
              effective_at,
              signer_fingerprint,
              text,
              statement_json,
              armored,
              created_at
            ) VALUES (
              ${candidateHash},
              ${row.sigHash},
              ${row.targetEnvironmentId},
              ${row.targetThreadId},
              ${row.targetMessageId},
              ${row.byEnvironmentId},
              ${row.byThreadId},
              ${row.byMessageId},
              ${row.how},
              ${row.signedAt},
              ${row.firstSeenAt},
              ${row.effectiveAt},
              ${row.signerFingerprint},
              ${row.text},
              ${row.statementJson},
              ${row.armored},
              ${row.firstSeenAt}
            )
          `;
        }
        yield* sql`DELETE FROM overrides WHERE status = 'pending_key'`;
      }),
    );
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS override_quote_holders (
      target_environment_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_message_id TEXT NOT NULL,
      holder_thread_id TEXT NOT NULL,
      holder_message_id TEXT NOT NULL,
      PRIMARY KEY (
        target_environment_id,
        target_thread_id,
        target_message_id,
        holder_thread_id,
        holder_message_id
      )
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS override_quote_holders_holder_msg_idx
    ON override_quote_holders (holder_message_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS override_quote_holders_target_thread_idx
    ON override_quote_holders (
      target_environment_id,
      target_thread_id,
      target_message_id,
      holder_thread_id
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS override_notifications (
      override_sig_hash TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      target_environment_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_message_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('claiming', 'dispatched', 'waiting_next_turn')),
      command_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      dispatched_at TEXT,
      PRIMARY KEY (override_sig_hash, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS override_notifications_waiting_idx
    ON override_notifications (thread_id)
    WHERE state = 'waiting_next_turn'
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS overrides_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;

  const projectionMessagesTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_projection_messages'
  `;
  const hasProjectionTables = projectionMessagesTable.length > 0;

  if (hasProjectionTables) {
    const triggersVersionRows = yield* sql<{ readonly value: string }>`
      SELECT value FROM overrides_meta WHERE key = ${TRIGGERS_VERSION_META_KEY}
    `;
    if (triggersVersionRows[0]?.value !== CURRENT_TRIGGERS_VERSION) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe(`DROP TRIGGER IF EXISTS override_quote_holders_ai`);
          yield* sql.unsafe(`DROP TRIGGER IF EXISTS override_quote_holders_au`);
          yield* sql.unsafe(`DROP TRIGGER IF EXISTS override_quote_holders_ad`);

          yield* sql.unsafe(`
            CREATE TRIGGER override_quote_holders_ai
            AFTER INSERT ON orchestration_v2_projection_messages
            WHEN NEW.role = 'user'
              AND NEW.payload_json LIKE '%"quote"%'
              AND json_valid(NEW.payload_json)
              AND json_type(NEW.payload_json, '$.context.records') = 'array'
            BEGIN
              INSERT OR IGNORE INTO override_quote_holders (
                target_environment_id,
                target_thread_id,
                target_message_id,
                holder_thread_id,
                holder_message_id
              )
              SELECT
                json_extract(rec.value, '$.quote.source.environmentId'),
                json_extract(rec.value, '$.quote.source.threadId'),
                json_extract(rec.value, '$.quote.source.messageId'),
                NEW.thread_id,
                NEW.message_id
              FROM json_each(NEW.payload_json, '$.context.records') AS rec
              WHERE json_extract(rec.value, '$.kind') = 'quote'
                AND json_extract(rec.value, '$.quote.found') IN ('original', 'carried')
                AND json_type(rec.value, '$.quote.source.environmentId') = 'text'
                AND json_type(rec.value, '$.quote.source.threadId') = 'text'
                AND json_type(rec.value, '$.quote.source.messageId') = 'text';
            END
          `);

          yield* sql.unsafe(`
            CREATE TRIGGER override_quote_holders_au
            AFTER UPDATE OF role, payload_json ON orchestration_v2_projection_messages
            WHEN (OLD.role = 'user' OR NEW.role = 'user')
              AND (
                (OLD.role = 'user' AND OLD.payload_json LIKE '%"quote"%')
                OR (NEW.role = 'user' AND NEW.payload_json LIKE '%"quote"%')
              )
            BEGIN
              DELETE FROM override_quote_holders WHERE holder_message_id = OLD.message_id;
              INSERT OR IGNORE INTO override_quote_holders (
                target_environment_id,
                target_thread_id,
                target_message_id,
                holder_thread_id,
                holder_message_id
              )
              SELECT
                json_extract(rec.value, '$.quote.source.environmentId'),
                json_extract(rec.value, '$.quote.source.threadId'),
                json_extract(rec.value, '$.quote.source.messageId'),
                NEW.thread_id,
                NEW.message_id
              FROM json_each(
                CASE
                  WHEN NEW.role = 'user'
                    AND json_valid(NEW.payload_json)
                    AND json_type(NEW.payload_json, '$.context.records') = 'array'
                  THEN NEW.payload_json
                  ELSE '{"context":{"records":[]}}'
                END,
                '$.context.records'
              ) AS rec
              WHERE json_extract(rec.value, '$.kind') = 'quote'
                AND json_extract(rec.value, '$.quote.found') IN ('original', 'carried')
                AND json_type(rec.value, '$.quote.source.environmentId') = 'text'
                AND json_type(rec.value, '$.quote.source.threadId') = 'text'
                AND json_type(rec.value, '$.quote.source.messageId') = 'text';
            END
          `);

          yield* sql.unsafe(`
            CREATE TRIGGER override_quote_holders_ad
            AFTER DELETE ON orchestration_v2_projection_messages
            WHEN OLD.role = 'user'
              AND OLD.payload_json LIKE '%"quote"%'
            BEGIN
              DELETE FROM override_quote_holders WHERE holder_message_id = OLD.message_id;
            END
          `);

          yield* sql`
            INSERT OR REPLACE INTO overrides_meta (key, value)
            VALUES (${TRIGGERS_VERSION_META_KEY}, ${CURRENT_TRIGGERS_VERSION})
          `;
        }),
      );
    }

    const backfilled = yield* sql<{ readonly value: string }>`
      SELECT value FROM overrides_meta WHERE key = ${HOLDERS_BACKFILLED_META_KEY}
    `;
    if (backfilled.length === 0) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe(`
            INSERT OR IGNORE INTO override_quote_holders (
              target_environment_id,
              target_thread_id,
              target_message_id,
              holder_thread_id,
              holder_message_id
            )
            SELECT
              json_extract(rec.value, '$.quote.source.environmentId'),
              json_extract(rec.value, '$.quote.source.threadId'),
              json_extract(rec.value, '$.quote.source.messageId'),
              m.thread_id,
              m.message_id
            FROM orchestration_v2_projection_messages AS m,
              json_each(m.payload_json, '$.context.records') AS rec
            WHERE m.role = 'user'
              AND m.payload_json LIKE '%"quote"%'
              AND json_valid(m.payload_json)
              AND json_type(m.payload_json, '$.context.records') = 'array'
              AND json_extract(rec.value, '$.kind') = 'quote'
              AND json_extract(rec.value, '$.quote.found') IN ('original', 'carried')
              AND json_type(rec.value, '$.quote.source.environmentId') = 'text'
              AND json_type(rec.value, '$.quote.source.threadId') = 'text'
              AND json_type(rec.value, '$.quote.source.messageId') = 'text'
          `);
          yield* sql`
            INSERT OR REPLACE INTO overrides_meta (key, value)
            VALUES (${HOLDERS_BACKFILLED_META_KEY}, '1')
          `;
        }),
      );
    }
  }

  const overrideColumns = sql.literal(`
    sig_hash AS "sigHash",
    target_environment_id AS "targetEnvironmentId",
    target_thread_id AS "targetThreadId",
    target_message_id AS "targetMessageId",
    by_environment_id AS "byEnvironmentId",
    by_thread_id AS "byThreadId",
    by_message_id AS "byMessageId",
    how AS "how",
    signed_at AS "signedAt",
    first_seen_at AS "firstSeenAt",
    effective_at AS "effectiveAt",
    signer_fingerprint AS "signerFingerprint",
    signer_person AS "signerPerson",
    text AS "text",
    statement_json AS "statementJson",
    armored AS "armored",
    status AS "status"
  `);

  const decodeRow = Effect.fnUntraced(function* (row: StoredOverrideRow) {
    const statement = yield* decodeStoredStatement(row.statementJson);
    const entry: StoredOverrideEntry = {
      sigHash: row.sigHash,
      signedAt: row.signedAt,
      firstSeenAt: row.firstSeenAt,
      signerFingerprint: row.signerFingerprint,
      signerPerson: row.signerPerson,
      status: row.status,
      record: {
        target: {
          environmentId: row.targetEnvironmentId,
          threadId: row.targetThreadId,
          messageId: row.targetMessageId,
        },
        by: {
          environmentId: row.byEnvironmentId,
          threadId: row.byThreadId,
          messageId: row.byMessageId,
        },
        how: row.how,
        at: row.effectiveAt,
        text: row.text,
        statement,
        armored: row.armored,
        ...(row.status === "unverified_target" ? { targetUnchecked: true } : {}),
      },
    };
    return entry;
  });

  const pickBestEntry = (
    entries: ReadonlyArray<StoredOverrideEntry>,
  ): StoredOverrideEntry | null => {
    if (entries.length === 0) return null;
    let best = entries[0]!;
    for (let i = 1; i < entries.length; i += 1) {
      const candidate = entries[i]!;
      if (compareOverrideEntries(best, candidate) < 0) {
        best = candidate;
      }
    }
    return best;
  };

  const loadSnapshotRecords = Effect.fnUntraced(function* () {
    const rows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE status IN ('active', 'unverified_target')
    `;
    const entries = yield* Effect.forEach(rows, decodeRow);
    const winners = new Map<string, StoredOverrideEntry>();
    for (const entry of entries) {
      const bucketKey =
        entry.status === "active"
          ? `a\0${refKey(entry.record.target)}`
          : `u\0${refKey(entry.record.target)}\0${entry.signerPerson ?? entry.signerFingerprint}`;
      const current = winners.get(bucketKey);
      if (current === undefined || compareOverrideEntries(current, entry) < 0) {
        winners.set(bucketKey, entry);
      }
    }
    const sorted = Array.from(winners.values()).toSorted((a, b) => {
      const byTarget = compareStrings(refKey(a.record.target), refKey(b.record.target));
      if (byTarget !== 0) return byTarget;
      const byStatus = compareStrings(a.status, b.status);
      if (byStatus !== 0) return byStatus;
      const byPerson = compareStrings(a.signerPerson ?? "", b.signerPerson ?? "");
      if (byPerson !== 0) return byPerson;
      return compareStrings(a.sigHash, b.sigHash);
    });
    return sorted.map((entry) => entry.record);
  });

  const loadWinningActiveEntryForTarget = Effect.fnUntraced(function* (ref: MessageRef) {
    const rows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE target_environment_id = ${ref.environmentId}
        AND target_thread_id = ${ref.threadId}
        AND target_message_id = ${ref.messageId}
        AND status = 'active'
    `;
    if (rows.length === 0) return null;
    const entries = yield* Effect.forEach(rows, decodeRow);
    return pickBestEntry(entries);
  });

  const loadWinningEntryForTarget = Effect.fnUntraced(function* (
    ref: MessageRef,
    targetSigner?: OverrideTargetSigner,
  ) {
    if (
      targetSigner === undefined ||
      (targetSigner.person === undefined && targetSigner.fingerprint === undefined)
    ) {
      return yield* loadWinningActiveEntryForTarget(ref);
    }

    const roster = yield* rosterService.current;
    const expectedPerson = resolveTargetSignerPerson(targetSigner, roster);
    if (expectedPerson === null) return null;

    const rows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE target_environment_id = ${ref.environmentId}
        AND target_thread_id = ${ref.threadId}
        AND target_message_id = ${ref.messageId}
        AND status IN ('active', 'unverified_target')
        AND signer_person = ${expectedPerson}
    `;
    if (rows.length === 0) return null;
    const entries = yield* Effect.forEach(rows, decodeRow);
    const matching = entries.filter((entry) => {
      const key = findRosterKey(roster, entry.signerFingerprint);
      return key !== undefined && key.role === "person" && key.person === expectedPerson;
    });
    const best = pickBestEntry(matching);
    if (best === null) return null;
    return {
      ...best,
      record: stripTargetUnchecked(best.record),
    };
  });

  const loadEntryBySigHash = Effect.fnUntraced(function* (
    sigHash: string,
    allowedStatuses: ReadonlyArray<StoredOverrideStatus> = ["active"],
  ) {
    const rows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE sig_hash = ${sigHash}
        AND status IN ${sql.in(allowedStatuses)}
    `;
    const row = rows[0];
    if (row === undefined) return null;
    return yield* decodeRow(row);
  });

  const unverifiedTargets = new Set<string>();
  const initialUnverified = yield* sql<{
    readonly targetEnvironmentId: EnvironmentId;
    readonly targetThreadId: ThreadId;
    readonly targetMessageId: MessageId;
  }>`
    SELECT DISTINCT
      target_environment_id AS "targetEnvironmentId",
      target_thread_id AS "targetThreadId",
      target_message_id AS "targetMessageId"
    FROM overrides
    WHERE status = 'unverified_target'
  `;
  for (const row of initialUnverified) {
    unverifiedTargets.add(
      refKey({
        environmentId: row.targetEnvironmentId,
        threadId: row.targetThreadId,
        messageId: row.targetMessageId,
      }),
    );
  }

  const initialRecords = yield* loadSnapshotRecords().pipe(
    Effect.mapError(mapStorageError("Overrides.init")),
  );
  const snapshotRef = yield* SubscriptionRef.make<IdentityOverridesSnapshot>({
    overrides: initialRecords,
  });

  const snapshotLock = Semaphore.makeUnsafe(1);
  const pendingRecheckLock = Semaphore.makeUnsafe(1);

  const nextNotifyCommandId = Effect.fnUntraced(function* (shortHash: string, threadId: ThreadId) {
    const rows = yield* sql<{ readonly value: string }>`
      INSERT INTO overrides_meta (key, value)
      VALUES ('notify_attempt_seq', '1')
      ON CONFLICT (key) DO UPDATE SET
        value = CAST(CAST(overrides_meta.value AS INTEGER) + 1 AS TEXT)
      RETURNING value
    `;
    const seq = rows[0]?.value ?? "1";
    return CommandId.make(`server:override-notify:${shortHash}:${threadId}:${seq}`);
  });

  const publishSnapshot = Effect.fnUntraced(function* () {
    yield* snapshotLock.withPermits(1)(
      Effect.gen(function* () {
        const records = yield* loadSnapshotRecords();
        yield* SubscriptionRef.set(snapshotRef, { overrides: records });
      }),
    );
  });

  const parkPendingCandidate = Effect.fnUntraced(function* (input: {
    readonly sigHash: string;
    readonly target: MessageRef;
    readonly by: MessageRef;
    readonly how: OverrideHow;
    readonly signedAt: IsoDateTime;
    readonly firstSeenAt: IsoDateTime;
    readonly effectiveAt: IsoDateTime;
    readonly signerFingerprint: string;
    readonly text: string;
    readonly statementJson: string;
    readonly armored: string;
    readonly createdAt: IsoDateTime;
  }) {
    const candidateHash = computePendingCandidateHash(
      input.sigHash,
      input.statementJson,
      input.text,
    );
    const countRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM override_pending_keys
    `;
    const currentCount = countRows[0]?.count ?? 0;
    if (currentCount >= MAX_PENDING_OVERRIDES) {
      const toEvict = currentCount - MAX_PENDING_OVERRIDES + 1;
      yield* sql`
        DELETE FROM override_pending_keys
        WHERE candidate_hash IN (
          SELECT candidate_hash
          FROM override_pending_keys
          ORDER BY created_at ASC, candidate_hash ASC
          LIMIT ${toEvict}
        )
      `;
    }
    yield* sql`
      INSERT OR IGNORE INTO override_pending_keys (
        candidate_hash,
        sig_hash,
        target_environment_id,
        target_thread_id,
        target_message_id,
        by_environment_id,
        by_thread_id,
        by_message_id,
        how,
        signed_at,
        first_seen_at,
        effective_at,
        signer_fingerprint,
        text,
        statement_json,
        armored,
        created_at
      ) VALUES (
        ${candidateHash},
        ${input.sigHash},
        ${input.target.environmentId},
        ${input.target.threadId},
        ${input.target.messageId},
        ${input.by.environmentId},
        ${input.by.threadId},
        ${input.by.messageId},
        ${input.how},
        ${input.signedAt},
        ${input.firstSeenAt},
        ${input.effectiveAt},
        ${input.signerFingerprint},
        ${input.text},
        ${input.statementJson},
        ${input.armored},
        ${input.createdAt}
      )
    `;
  });

  const upsertVerifiedOverride = Effect.fnUntraced(function* (input: {
    readonly sigHash: string;
    readonly target: MessageRef;
    readonly by: MessageRef;
    readonly how: OverrideHow;
    readonly signedAt: IsoDateTime;
    readonly firstSeenAt: IsoDateTime;
    readonly effectiveAt: IsoDateTime;
    readonly signerFingerprint: string;
    readonly signerPerson: string;
    readonly text: string;
    readonly statementJson: string;
    readonly armored: string;
    readonly status: "active" | "unverified_target";
  }) {
    const inserted = yield* sql<{ readonly sigHash: string }>`
      INSERT INTO overrides (
        sig_hash,
        target_environment_id,
        target_thread_id,
        target_message_id,
        by_environment_id,
        by_thread_id,
        by_message_id,
        how,
        signed_at,
        first_seen_at,
        effective_at,
        signer_fingerprint,
        signer_person,
        text,
        statement_json,
        armored,
        status
      ) VALUES (
        ${input.sigHash},
        ${input.target.environmentId},
        ${input.target.threadId},
        ${input.target.messageId},
        ${input.by.environmentId},
        ${input.by.threadId},
        ${input.by.messageId},
        ${input.how},
        ${input.signedAt},
        ${input.firstSeenAt},
        ${input.effectiveAt},
        ${input.signerFingerprint},
        ${input.signerPerson},
        ${input.text},
        ${input.statementJson},
        ${input.armored},
        ${input.status}
      )
      ON CONFLICT (sig_hash) DO UPDATE SET
        target_environment_id = excluded.target_environment_id,
        target_thread_id = excluded.target_thread_id,
        target_message_id = excluded.target_message_id,
        by_environment_id = excluded.by_environment_id,
        by_thread_id = excluded.by_thread_id,
        by_message_id = excluded.by_message_id,
        how = excluded.how,
        signed_at = excluded.signed_at,
        effective_at = excluded.effective_at,
        signer_fingerprint = excluded.signer_fingerprint,
        signer_person = excluded.signer_person,
        text = excluded.text,
        statement_json = excluded.statement_json,
        armored = excluded.armored,
        status = CASE
          WHEN overrides.status = 'active' THEN 'active'
          ELSE excluded.status
        END
      WHERE overrides.status = 'pending_key'
        OR (overrides.status = 'unverified_target' AND excluded.status = 'active')
      RETURNING sig_hash AS "sigHash"
    `;
    yield* sql`DELETE FROM override_pending_keys WHERE sig_hash = ${input.sigHash}`;
    return inserted.length > 0;
  });

  const verifyTargetOwnership = Effect.fnUntraced(function* (
    target: MessageRef,
    signerKey: RosterKey,
    roster: IdentityRosterSnapshot,
  ) {
    if (!hasProjectionTables) {
      if (target.environmentId === localEnvironmentId) {
        return {
          status: "rejected" as const,
          code: "not_found" as const,
          message: "Target message was not found on this server.",
        };
      }
      return { status: "unverified" as const };
    }

    if (target.environmentId === localEnvironmentId) {
      const rows = yield* sql<{ readonly payloadJson: string }>`
        SELECT m.payload_json AS "payloadJson"
        FROM orchestration_v2_projection_messages AS m
        INNER JOIN orchestration_v2_projection_threads AS t
          ON t.thread_id = m.thread_id
        WHERE m.message_id = ${target.messageId}
          AND m.thread_id = ${target.threadId}
          AND t.deleted_at IS NULL
      `;
      const row = rows[0];
      if (row === undefined) {
        return {
          status: "rejected" as const,
          code: "not_found" as const,
          message: "Target message was not found on this server.",
        };
      }
      const message = yield* decodeStoredMessage(row.payloadJson);
      if (message.role !== "user" || message.signature === undefined) {
        return {
          status: "rejected" as const,
          code: "permission_denied" as const,
          message: "Only a signed message written by the same person can be taken back.",
        };
      }
      if (message.signature.verdict.is === "unknown_key") {
        return { status: "pending_target" as const };
      }
      if (message.signature.verdict.is !== "valid") {
        return {
          status: "rejected" as const,
          code: "permission_denied" as const,
          message: "Target message does not carry a valid signature.",
        };
      }
      const targetKey = findRosterKey(roster, message.signature.fingerprint);
      if (
        targetKey === undefined ||
        targetKey.role !== "person" ||
        targetKey.person !== signerKey.person
      ) {
        return {
          status: "rejected" as const,
          code: "permission_denied" as const,
          message: "Only a key of the same person can take back this message.",
        };
      }
      return { status: "verified" as const };
    }

    const quotedRows = yield* sql<{ readonly payloadJson: string }>`
      SELECT m.payload_json AS "payloadJson"
      FROM override_quote_holders AS h
      INNER JOIN orchestration_v2_projection_messages AS m
        ON m.message_id = h.holder_message_id
      INNER JOIN orchestration_v2_projection_threads AS t
        ON t.thread_id = m.thread_id
      WHERE h.target_environment_id = ${target.environmentId}
        AND h.target_thread_id = ${target.threadId}
        AND h.target_message_id = ${target.messageId}
        AND t.deleted_at IS NULL
      ORDER BY
        CASE WHEN m.payload_json LIKE '%"signature"%' THEN 1 ELSE 0 END DESC,
        m.created_at DESC
      LIMIT 200
    `;
    let sawVerifiedMatch = false;
    for (const quotedRow of quotedRows) {
      const holderMessage = yield* decodeStoredMessage(quotedRow.payloadJson).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (holderMessage === null) continue;
      for (const record of holderMessage.context?.records ?? []) {
        if (
          record.kind !== "quote" ||
          !("quote" in record) ||
          record.quote === undefined ||
          record.quote.found === "not_found" ||
          !sameMessageRef(record.quote.source, target)
        ) {
          continue;
        }
        const quoteSig = record.quote.signature;
        if (quoteSig === undefined || quoteSig.verdict.is !== "valid") continue;
        const targetKey = findRosterKey(roster, quoteSig.fingerprint);
        if (targetKey === undefined) continue;
        if (targetKey.role !== "person" || targetKey.person !== signerKey.person) {
          return {
            status: "rejected" as const,
            code: "permission_denied" as const,
            message: "Only a key of the same person can take back this message.",
          };
        }
        sawVerifiedMatch = true;
      }
    }
    return sawVerifiedMatch ? { status: "verified" as const } : { status: "unverified" as const };
  });

  const validateCandidate = Effect.fnUntraced(function* (
    input: {
      readonly statement: SignedStatement;
      readonly armored: string;
      readonly text: string;
    },
    roster: IdentityRosterSnapshot,
  ) {
    const how = overrideHowForStatement(input.statement);
    if (how === null || input.statement.overrides === undefined) {
      return {
        status: "rejected" as const,
        code: "invalid_input" as const,
        message: "Override statement must be a retract or a message naming Overrides.",
      };
    }
    const target = input.statement.overrides;
    const by: MessageRef = {
      environmentId: input.statement.to.environmentId,
      threadId: input.statement.to.threadId,
      messageId: input.statement.id,
    };
    if (sameMessageRef(target, by)) {
      return {
        status: "rejected" as const,
        code: "invalid_input" as const,
        message: "A message cannot override itself.",
      };
    }
    if (!isOverridableMessageId(target.messageId)) {
      return {
        status: "rejected" as const,
        code: "invalid_input" as const,
        message: "Answered questions and approvals cannot be withdrawn or replaced.",
      };
    }
    if (Option.isNone(DateTime.make(input.statement.date))) {
      return {
        status: "rejected" as const,
        code: "invalid_input" as const,
        message: "Override statement has an invalid timestamp.",
      };
    }
    const sigHash = computeSigHash(input.armored);
    if (sigHash === null) {
      return {
        status: "rejected" as const,
        code: "verification_failed" as const,
        message: "Override signature is not valid armored OpenPGP data.",
      };
    }

    const checked = yield* signatureCheck
      .check({ statement: input.statement, armored: input.armored }, input.text, {
        checkReplay: false,
      })
      .pipe(Effect.result);
    if (checked._tag === "Failure") {
      if (checked.failure.code === "storage_error" || checked.failure.code === "not_available") {
        return {
          status: "retryable_error" as const,
          message: checked.failure.message,
        };
      }
      return {
        status: "rejected" as const,
        code: "verification_failed" as const,
        message: checked.failure.message,
      };
    }
    const signature = checked.success;
    if (signature.verdict.is === "unknown_key") {
      return {
        status: "pending_key" as const,
        sigHash,
        target,
        by,
        how,
        fingerprint: normalizeFingerprint(signature.fingerprint),
      };
    }
    if (signature.verdict.is !== "valid") {
      return {
        status: "rejected" as const,
        code: "verification_failed" as const,
        message: `Override signature failed verification (${signature.verdict.why}).`,
      };
    }

    const signerKey = findRosterKey(roster, signature.fingerprint);
    if (signerKey === undefined) {
      return {
        status: "pending_key" as const,
        sigHash,
        target,
        by,
        how,
        fingerprint: normalizeFingerprint(signature.fingerprint),
      };
    }
    if (signerKey.removedAt !== undefined) {
      return {
        status: "rejected" as const,
        code: "verification_failed" as const,
        message: "Override was signed by a removed key.",
      };
    }
    if (signerKey.role !== "person") {
      return {
        status: "rejected" as const,
        code: "permission_denied" as const,
        message: "Only a person's key can take back a message.",
      };
    }

    const ownership = yield* verifyTargetOwnership(target, signerKey, roster);
    if (ownership.status === "pending_target") {
      return {
        status: "pending_target" as const,
        sigHash,
        target,
        by,
        how,
        fingerprint: normalizeFingerprint(signerKey.fingerprint),
      };
    }
    if (ownership.status === "rejected") {
      return {
        status: "rejected" as const,
        code: ownership.code,
        message: ownership.message,
      };
    }

    return {
      status:
        ownership.status === "verified" ? ("active" as const) : ("unverified_target" as const),
      sigHash,
      target,
      by,
      how,
      signerKey,
      fingerprint: normalizeFingerprint(signerKey.fingerprint),
    };
  });

  const recheckUnverifiedTargets = Effect.fnUntraced(function* (
    roster: IdentityRosterSnapshot,
    target?: MessageRef,
  ) {
    const rows =
      target === undefined
        ? yield* sql<StoredOverrideRow>`
            SELECT ${overrideColumns}
            FROM overrides
            WHERE status = 'unverified_target'
          `
        : yield* sql<StoredOverrideRow>`
            SELECT ${overrideColumns}
            FROM overrides
            WHERE status = 'unverified_target'
              AND target_environment_id = ${target.environmentId}
              AND target_thread_id = ${target.threadId}
              AND target_message_id = ${target.messageId}
          `;
    if (rows.length === 0) {
      if (target !== undefined) unverifiedTargets.delete(refKey(target));
      return false;
    }

    let changed = false;
    const stillUnverifiedTargets = new Set<string>();
    const checkedTargetKeys = new Set<string>();

    for (const row of rows) {
      const rowTarget: MessageRef = {
        environmentId: row.targetEnvironmentId,
        threadId: row.targetThreadId,
        messageId: row.targetMessageId,
      };
      const key = refKey(rowTarget);
      checkedTargetKeys.add(key);

      const signerKey = findRosterKey(roster, row.signerFingerprint);
      if (signerKey === undefined) {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* parkPendingCandidate({
          sigHash: row.sigHash,
          target: rowTarget,
          by: {
            environmentId: row.byEnvironmentId,
            threadId: row.byThreadId,
            messageId: row.byMessageId,
          },
          how: row.how,
          signedAt: row.signedAt,
          firstSeenAt: row.firstSeenAt,
          effectiveAt: row.effectiveAt,
          signerFingerprint: row.signerFingerprint,
          text: row.text,
          statementJson: row.statementJson,
          armored: row.armored,
          createdAt: nowIso,
        });
        yield* sql`DELETE FROM overrides WHERE sig_hash = ${row.sigHash}`;
        changed = true;
        continue;
      }
      if (signerKey.role !== "person") {
        yield* sql`DELETE FROM overrides WHERE sig_hash = ${row.sigHash}`;
        changed = true;
        continue;
      }

      const ownership = yield* verifyTargetOwnership(rowTarget, signerKey, roster);
      if (ownership.status === "pending_target") {
        stillUnverifiedTargets.add(key);
        continue;
      }
      if (ownership.status === "rejected") {
        yield* sql`DELETE FROM overrides WHERE sig_hash = ${row.sigHash}`;
        changed = true;
        continue;
      }
      if (ownership.status === "verified") {
        yield* sql`
          UPDATE overrides
          SET status = 'active',
            signer_person = ${signerKey.person}
          WHERE sig_hash = ${row.sigHash} AND status = 'unverified_target'
        `;
        changed = true;
        continue;
      }
      stillUnverifiedTargets.add(key);
    }

    for (const key of checkedTargetKeys) {
      if (stillUnverifiedTargets.has(key)) {
        unverifiedTargets.add(key);
      } else {
        unverifiedTargets.delete(key);
      }
    }

    if (changed) {
      yield* publishSnapshot();
    }
    return changed;
  });

  let lastPendingRosterTag = "";

  const recheckPendingWithRoster = Effect.fnUntraced(function* (
    roster: IdentityRosterSnapshot,
    options?: { readonly force?: boolean },
  ) {
    return yield* pendingRecheckLock.withPermits(1)(
      Effect.gen(function* () {
        const tag = rosterFingerprintTag(roster);
        if (options?.force !== true && tag === lastPendingRosterTag) {
          const pendingCount = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM override_pending_keys
          `;
          if ((pendingCount[0]?.count ?? 0) === 0) {
            return yield* recheckUnverifiedTargets(roster);
          }
        }
        const pendingRows = yield* sql<StoredPendingRow>`
          SELECT
            candidate_hash AS "candidateHash",
            sig_hash AS "sigHash",
            target_environment_id AS "targetEnvironmentId",
            target_thread_id AS "targetThreadId",
            target_message_id AS "targetMessageId",
            by_environment_id AS "byEnvironmentId",
            by_thread_id AS "byThreadId",
            by_message_id AS "byMessageId",
            how,
            signed_at AS "signedAt",
            first_seen_at AS "firstSeenAt",
            effective_at AS "effectiveAt",
            signer_fingerprint AS "signerFingerprint",
            text,
            statement_json AS "statementJson",
            armored,
            created_at AS "createdAt"
          FROM override_pending_keys
          ORDER BY created_at ASC, candidate_hash ASC
        `;

        let changed = false;
        let hadRetryableError = false;
        for (const row of pendingRows) {
          const statementResult = yield* decodeStoredStatement(row.statementJson).pipe(
            Effect.result,
          );
          if (statementResult._tag === "Failure") {
            yield* sql`DELETE FROM override_pending_keys WHERE candidate_hash = ${row.candidateHash}`;
            continue;
          }
          const outcome = yield* validateCandidate(
            { statement: statementResult.success, armored: row.armored, text: row.text },
            roster,
          );
          if (outcome.status === "retryable_error") {
            hadRetryableError = true;
            continue;
          }
          if (outcome.status === "pending_key" || outcome.status === "pending_target") {
            continue;
          }
          if (outcome.status === "rejected") {
            yield* sql`DELETE FROM override_pending_keys WHERE candidate_hash = ${row.candidateHash}`;
            continue;
          }
          const promoted = yield* upsertVerifiedOverride({
            sigHash: outcome.sigHash,
            target: outcome.target,
            by: outcome.by,
            how: outcome.how,
            signedAt: row.signedAt,
            firstSeenAt: row.firstSeenAt,
            effectiveAt: row.effectiveAt,
            signerFingerprint: outcome.fingerprint,
            signerPerson: outcome.signerKey.person,
            text: row.text,
            statementJson: row.statementJson,
            armored: row.armored,
            status: outcome.status,
          });
          if (outcome.status === "unverified_target") {
            unverifiedTargets.add(refKey(outcome.target));
          }
          if (promoted) {
            changed = true;
          }
        }

        const unverifiedChanged = yield* recheckUnverifiedTargets(roster);
        if (!hadRetryableError) {
          lastPendingRosterTag = tag;
        }
        if (changed && !unverifiedChanged) {
          yield* publishSnapshot();
        }
        return changed || unverifiedChanged;
      }),
    );
  });

  const ensurePendingRechecked = Effect.fnUntraced(function* (
    target?: MessageRef,
    options?: { readonly skipPendingCheck?: boolean },
  ) {
    let roster: IdentityRosterSnapshot | undefined;
    if (options?.skipPendingCheck !== true) {
      const pendingCount = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM override_pending_keys
      `;
      if ((pendingCount[0]?.count ?? 0) > 0) {
        roster = yield* rosterService.current;
        if (rosterFingerprintTag(roster) !== lastPendingRosterTag) {
          yield* recheckPendingWithRoster(roster);
        }
      }
    }
    if (target !== undefined && unverifiedTargets.has(refKey(target))) {
      const currentRoster = roster ?? (yield* rosterService.current);
      yield* recheckUnverifiedTargets(currentRoster, target);
    }
  });

  const buildOverrideQuoteRecord = Effect.fnUntraced(function* (
    entry: StoredOverrideEntry,
    roster: IdentityRosterSnapshot,
    nowIso: IsoDateTime,
  ) {
    const signerKey = findRosterKey(roster, entry.signerFingerprint);
    const signer: QuotedSigner | undefined =
      signerKey === undefined
        ? undefined
        : {
            person: signerKey.person,
            github: [...signerKey.github],
            role: signerKey.role,
          };

    let foundLocalOriginal = false;
    if (hasProjectionTables && entry.record.by.environmentId === localEnvironmentId) {
      const found = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present
        FROM orchestration_v2_projection_messages
        WHERE message_id = ${entry.record.by.messageId}
          AND thread_id = ${entry.record.by.threadId}
        LIMIT 1
      `;
      foundLocalOriginal = found.length > 0;
    }

    const signature = {
      statement: entry.record.statement,
      armored: entry.record.armored,
      fingerprint: entry.signerFingerprint,
      checkedAt: nowIso,
      verdict: { is: "valid" as const },
    };

    const quoteRecord: QuoteContextRecord = {
      version: 1,
      contextId: ComposerContextId.make(`override-${entry.sigHash.slice(0, 16)}`),
      label: entry.record.how === "withdrawn" ? "Withdrawn message" : "Replacement message",
      kind: "quote",
      request: {
        environmentId: entry.record.by.environmentId,
        threadId: entry.record.by.threadId,
        messageId: entry.record.by.messageId,
      },
      quote: foundLocalOriginal
        ? {
            found: "original",
            source: entry.record.by,
            text: entry.record.text,
            author: { createdBy: "user" },
            ...(signer === undefined ? {} : { signer }),
            sentAt: entry.record.statement.sent ?? entry.record.statement.date,
            signedAt: entry.record.statement.date,
            laterFromSigner: { signed: 0, unsigned: 0 },
            signature,
          }
        : {
            found: "carried",
            source: entry.record.by,
            text: entry.record.text,
            author: { createdBy: "user" },
            ...(signer === undefined ? {} : { signer }),
            sentAt: entry.record.statement.sent ?? entry.record.statement.date,
            signedAt: entry.record.statement.date,
            laterFromSigner: { signed: 0, unsigned: 0 },
            signature,
          },
    };
    return { quoteRecord, signerName: signerKey?.person };
  });

  const dispatchOverrideNotice = Effect.fnUntraced(function* (
    entry: StoredOverrideEntry,
    threadId: ThreadId,
    commandId: CommandId,
    messageId: MessageId,
  ) {
    const roster = yield* rosterService.current;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const { quoteRecord, signerName } = yield* buildOverrideQuoteRecord(entry, roster, nowIso);
    const { summary, text } = buildOverrideNoticeText(entry, signerName);

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId,
      messageId,
      threadId,
      createdBy: "agent",
      creationSource: "server",
      text,
      context: {
        version: 1,
        records: [quoteRecord],
      },
      attachments: [],
      notification: {
        source: { kind: "system", urgent: true },
        outcome: "updated",
        summary,
        ...(entry.record.text.length > 0 ? { detail: entry.record.text } : {}),
      },
      dispatchMode: { type: "queue_after_active" },
    });
  });

  const waitingThreads = new Set<ThreadId>();
  const initialWaiting = yield* sql<{ readonly threadId: ThreadId }>`
    SELECT DISTINCT thread_id AS "threadId"
    FROM override_notifications
    WHERE state = 'waiting_next_turn'
  `;
  for (const row of initialWaiting) {
    waitingThreads.add(row.threadId);
  }

  const recoverClaimingNotices = Effect.fn("Overrides.recoverClaimingNotices")(function* () {
    const claimingRows = yield* sql<{
      readonly overrideSigHash: string;
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly messageId: MessageId;
    }>`
      SELECT
        override_sig_hash AS "overrideSigHash",
        thread_id AS "threadId",
        command_id AS "commandId",
        message_id AS "messageId"
      FROM override_notifications
      WHERE state = 'claiming'
      ORDER BY created_at ASC, override_sig_hash ASC
    `;
    for (const row of claimingRows) {
      const entry = yield* loadEntryBySigHash(row.overrideSigHash, ["active"]);
      if (entry === null) {
        yield* sql`
          DELETE FROM override_notifications
          WHERE override_sig_hash = ${row.overrideSigHash}
            AND thread_id = ${row.threadId}
            AND state = 'claiming'
        `;
        continue;
      }

      const shell = yield* orchestrator
        .getThreadShell(row.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null || isPermanentNonDeliverable(shell)) {
        yield* sql`
          DELETE FROM override_notifications
          WHERE override_sig_hash = ${row.overrideSigHash}
            AND thread_id = ${row.threadId}
            AND state = 'claiming'
        `;
        continue;
      }
      if (isSettledOrArchived(shell)) {
        yield* sql`
          UPDATE override_notifications
          SET state = 'waiting_next_turn'
          WHERE override_sig_hash = ${row.overrideSigHash}
            AND thread_id = ${row.threadId}
            AND state = 'claiming'
        `;
        waitingThreads.add(row.threadId);
        continue;
      }

      const dispatched = yield* dispatchOverrideNotice(
        entry,
        row.threadId,
        row.commandId,
        row.messageId,
      ).pipe(Effect.result);
      if (dispatched._tag === "Success") {
        const dispatchedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE override_notifications
          SET state = 'dispatched', dispatched_at = ${dispatchedAt}
          WHERE override_sig_hash = ${row.overrideSigHash}
            AND thread_id = ${row.threadId}
            AND state = 'claiming'
        `;
      } else {
        const currentShell = yield* orchestrator
          .getThreadShell(row.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          currentShell !== null &&
          currentShell.deletedAt === null &&
          !isPermanentNonDeliverable(currentShell) &&
          isSettledOrArchived(currentShell)
        ) {
          const freshCommandId = yield* nextNotifyCommandId(
            row.overrideSigHash.slice(0, 24),
            row.threadId,
          );
          yield* sql`
            UPDATE override_notifications
            SET state = 'waiting_next_turn', command_id = ${freshCommandId}, dispatched_at = NULL
            WHERE override_sig_hash = ${row.overrideSigHash}
              AND thread_id = ${row.threadId}
              AND state = 'claiming'
          `;
          waitingThreads.add(row.threadId);
        } else {
          yield* sql`
            DELETE FROM override_notifications
            WHERE override_sig_hash = ${row.overrideSigHash}
              AND thread_id = ${row.threadId}
              AND state = 'claiming'
          `;
        }
      }
    }
  });

  yield* recoverClaimingNotices().pipe(Effect.ignoreCause({ log: true }));

  const flushWaitingNoticesForThread = Effect.fn("Overrides.flushWaitingNoticesForThread")(
    function* (threadId: ThreadId) {
      const shell = yield* orchestrator
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null || isPermanentNonDeliverable(shell)) {
        waitingThreads.delete(threadId);
        yield* sql`
          DELETE FROM override_notifications
          WHERE thread_id = ${threadId} AND state = 'waiting_next_turn'
        `;
        return;
      }
      if (shell.archivedAt !== null) return;

      const rows = yield* sql<{
        readonly overrideSigHash: string;
        readonly commandId: CommandId;
        readonly messageId: MessageId;
      }>`
        SELECT
          override_sig_hash AS "overrideSigHash",
          command_id AS "commandId",
          message_id AS "messageId"
        FROM override_notifications
        WHERE thread_id = ${threadId} AND state = 'waiting_next_turn'
        ORDER BY created_at ASC, override_sig_hash ASC
      `;
      if (rows.length === 0) {
        waitingThreads.delete(threadId);
        return;
      }

      for (const row of rows) {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const claimed = yield* sql<{ readonly overrideSigHash: string }>`
              UPDATE override_notifications
              SET state = 'claiming'
              WHERE override_sig_hash = ${row.overrideSigHash}
                AND thread_id = ${threadId}
                AND state = 'waiting_next_turn'
              RETURNING override_sig_hash AS "overrideSigHash"
            `;
            if (claimed.length === 0) return;

            const entry = yield* loadEntryBySigHash(row.overrideSigHash, ["active"]);
            if (entry === null) {
              yield* sql`
                DELETE FROM override_notifications
                WHERE override_sig_hash = ${row.overrideSigHash}
                  AND thread_id = ${threadId}
                  AND state = 'claiming'
              `;
              return;
            }

            const dispatched = yield* dispatchOverrideNotice(
              entry,
              threadId,
              row.commandId,
              row.messageId,
            ).pipe(Effect.result);
            if (dispatched._tag === "Success") {
              const dispatchedAt = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
                UPDATE override_notifications
                SET state = 'dispatched', dispatched_at = ${dispatchedAt}
                WHERE override_sig_hash = ${row.overrideSigHash}
                  AND thread_id = ${threadId}
                  AND state = 'claiming'
              `;
            } else {
              const freshCommandId = yield* nextNotifyCommandId(
                row.overrideSigHash.slice(0, 24),
                threadId,
              );
              yield* sql`
                UPDATE override_notifications
                SET state = 'waiting_next_turn', command_id = ${freshCommandId}, dispatched_at = NULL
                WHERE override_sig_hash = ${row.overrideSigHash}
                  AND thread_id = ${threadId}
                  AND state = 'claiming'
              `;
            }
          }),
        );
      }

      const remaining = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM override_notifications
        WHERE thread_id = ${threadId} AND state = 'waiting_next_turn'
      `;
      if ((remaining[0]?.count ?? 0) === 0) {
        waitingThreads.delete(threadId);
      }
    },
  );

  yield* rosterService.changes.pipe(
    Stream.runForEach((roster) =>
      recheckPendingWithRoster(roster).pipe(Effect.ignoreCause({ log: true })),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped({ startImmediately: true }),
  );

  yield* orchestrator.streamDomainEvents.pipe(
    Stream.runForEach((event) => {
      if (event.type === "message.signature-attached") {
        return rosterService.current.pipe(
          Effect.flatMap((roster) => recheckPendingWithRoster(roster, { force: true })),
          Effect.ignoreCause({ log: true }),
        );
      }

      if (event.type === "message.updated" && unverifiedTargets.size > 0) {
        const matchingTargets: MessageRef[] = [];
        for (const record of event.payload.context?.records ?? []) {
          if (
            record.kind === "quote" &&
            "quote" in record &&
            record.quote !== undefined &&
            record.quote.found !== "not_found" &&
            unverifiedTargets.has(refKey(record.quote.source))
          ) {
            matchingTargets.push(record.quote.source);
          }
        }
        if (matchingTargets.length > 0) {
          return rosterService.current.pipe(
            Effect.flatMap((roster) =>
              Effect.forEach(
                matchingTargets,
                (target) => recheckUnverifiedTargets(roster, target),
                {
                  discard: true,
                },
              ),
            ),
            Effect.ignoreCause({ log: true }),
          );
        }
      }

      if (waitingThreads.size === 0 || !waitingThreads.has(event.threadId)) {
        return Effect.void;
      }
      if (event.type === "thread.deleted") {
        waitingThreads.delete(event.threadId);
        return sql`
          DELETE FROM override_notifications
          WHERE thread_id = ${event.threadId} AND state = 'waiting_next_turn'
        `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));
      }
      if (
        event.type === "run.created" &&
        !event.payload.userMessageId.startsWith(OVERRIDE_NOTIFY_MESSAGE_PREFIX)
      ) {
        return flushWaitingNoticesForThread(event.threadId).pipe(Effect.ignoreCause({ log: true }));
      }
      return Effect.void;
    }),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped({ startImmediately: true }),
  );

  return Overrides.of({
    record: Effect.fn("Overrides.record")(function* (input: IdentityRecordOverrideInput) {
      const roster = yield* rosterService.current;
      const result = yield* validateCandidate(input, roster).pipe(
        Effect.mapError(mapStorageError("Overrides.record")),
      );
      if (result.status === "pending_key") {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Override signing key is not in the roster.",
        });
      }
      if (result.status === "pending_target") {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Target message signature is still waiting for its signing key.",
        });
      }
      if (result.status === "retryable_error") {
        return yield* new IdentityError({
          code: "storage_error",
          message: result.message,
        });
      }
      if (result.status === "rejected") {
        return yield* new IdentityError({
          code: result.code,
          message: result.message,
        });
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const effectiveAt = minIsoDate(input.statement.date, nowIso);
      const statementJson = yield* encodeStoredStatement(input.statement).pipe(
        Effect.mapError(mapStorageError("Overrides.record")),
      );

      yield* upsertVerifiedOverride({
        sigHash: result.sigHash,
        target: result.target,
        by: result.by,
        how: result.how,
        signedAt: input.statement.date,
        firstSeenAt: nowIso,
        effectiveAt,
        signerFingerprint: result.fingerprint,
        signerPerson: result.signerKey.person,
        text: input.text,
        statementJson,
        armored: input.armored,
        status: result.status,
      }).pipe(Effect.mapError(mapStorageError("Overrides.record")));

      if (result.status === "unverified_target") {
        unverifiedTargets.add(refKey(result.target));
      }

      const stored = yield* loadEntryBySigHash(result.sigHash, [
        "active",
        "unverified_target",
      ]).pipe(Effect.mapError(mapStorageError("Overrides.record")));
      if (stored === null) {
        return yield* new IdentityError({
          code: "storage_error",
          message: "Recorded override could not be reloaded.",
        });
      }
      yield* publishSnapshot().pipe(Effect.mapError(mapStorageError("Overrides.record")));
      return stored.record;
    }),

    of: Effect.fn("Overrides.of")(
      function* (ref: MessageRef, targetSigner?: OverrideTargetSigner) {
        yield* ensurePendingRechecked(ref);
        const entry = yield* loadWinningEntryForTarget(ref, targetSigner);
        return entry?.record ?? null;
      },
      Effect.mapError(mapStorageError("Overrides.of")),
    ),

    ofMany: Effect.fn("Overrides.ofMany")(
      function* (
        refs: ReadonlyArray<MessageRef>,
        targetSigners?: ReadonlyArray<OverrideTargetSigner | undefined>,
      ) {
        if (refs.length === 0) return [];
        const uniqueItems: Array<{
          readonly ref: MessageRef;
          readonly targetSigner: OverrideTargetSigner | undefined;
        }> = [];
        const seenRequests = new Set<string>();
        for (let i = 0; i < refs.length; i += 1) {
          const ref = refs[i]!;
          const targetSigner = targetSigners?.[i];
          const signerKey =
            targetSigner === undefined
              ? ""
              : `${targetSigner.person ?? ""}\0${targetSigner.fingerprint === undefined ? "" : normalizeFingerprint(targetSigner.fingerprint)}`;
          const key = `${refKey(ref)}\0${signerKey}`;
          if (seenRequests.has(key)) continue;
          seenRequests.add(key);
          uniqueItems.push({ ref, targetSigner });
        }
        yield* ensurePendingRechecked();
        const results: OverrideRecord[] = [];
        const seenSigHashes = new Set<string>();
        for (const item of uniqueItems) {
          yield* ensurePendingRechecked(item.ref, { skipPendingCheck: true });
          const entry = yield* loadWinningEntryForTarget(item.ref, item.targetSigner);
          if (entry !== null && !seenSigHashes.has(entry.sigHash)) {
            seenSigHashes.add(entry.sigHash);
            results.push(entry.record);
          }
        }
        return results;
      },
      Effect.mapError(mapStorageError("Overrides.ofMany")),
    ),

    holders: Effect.fn("Overrides.holders")(
      function* (ref: MessageRef) {
        if (!hasProjectionTables) return [];
        yield* ensurePendingRechecked(ref);
        const winner = yield* loadWinningActiveEntryForTarget(ref);
        const activeStatuses = ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES;
        const rows = yield* sql<HolderRow>`
          SELECT
            t.thread_id AS "threadId",
            t.title AS "title",
            CASE
              WHEN t.archived_at IS NOT NULL THEN 0
              WHEN EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs AS r
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ${sql.in(activeStatuses)}
              ) OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests AS rr
                WHERE rr.thread_id = t.thread_id
                  AND rr.status = 'pending'
              ) THEN 1
              ELSE 0
            END AS "active",
            CASE
              WHEN t.archived_at IS NOT NULL
                OR (
                  json_valid(t.payload_json)
                  AND (
                    json_extract(t.payload_json, '$.settledOverride') = 'settled'
                    OR json_extract(t.payload_json, '$.settledAt') IS NOT NULL
                  )
                )
              THEN 1
              ELSE 0
            END AS "settled",
            CASE
              WHEN ${winner?.sigHash ?? null} IS NOT NULL AND EXISTS (
                SELECT 1 FROM override_notifications AS n
                WHERE n.override_sig_hash = ${winner?.sigHash ?? ""}
                  AND n.thread_id = t.thread_id
              ) THEN 1
              ELSE 0
            END AS "alreadyNotified"
          FROM (
            SELECT DISTINCT holder_thread_id
            FROM override_quote_holders
            WHERE target_environment_id = ${ref.environmentId}
              AND target_thread_id = ${ref.threadId}
              AND target_message_id = ${ref.messageId}
          ) AS h
          INNER JOIN orchestration_v2_projection_threads AS t
            ON t.thread_id = h.holder_thread_id
          WHERE t.deleted_at IS NULL
          ORDER BY
            "active" DESC,
            "settled" ASC,
            t.updated_at DESC,
            t.thread_id ASC
        `;

        return rows.map((row): OverrideHolder => ({
          environmentId: localEnvironmentId,
          threadId: row.threadId,
          title: row.title,
          active: row.active === 1,
          settled: row.settled === 1,
          alreadyNotified: row.alreadyNotified === 1,
        }));
      },
      Effect.mapError(mapStorageError("Overrides.holders")),
    ),

    notify: Effect.fn("Overrides.notify")(function* (
      ref: MessageRef,
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      if (threadIds.length > MAX_NOTIFY_THREADS) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: `At most ${MAX_NOTIFY_THREADS} threads can be notified per call.`,
        });
      }
      yield* ensurePendingRechecked(ref).pipe(Effect.mapError(mapStorageError("Overrides.notify")));
      const winner = yield* loadWinningActiveEntryForTarget(ref).pipe(
        Effect.mapError(mapStorageError("Overrides.notify")),
      );
      if (winner === null) {
        return yield* new IdentityError({
          code: "not_found",
          message: "No active override exists for the target message.",
        });
      }

      const holderRows =
        hasProjectionTables && threadIds.length > 0
          ? yield* sql<{ readonly threadId: ThreadId }>`
              SELECT DISTINCT holder_thread_id AS "threadId"
              FROM override_quote_holders
              WHERE target_environment_id = ${ref.environmentId}
                AND target_thread_id = ${ref.threadId}
                AND target_message_id = ${ref.messageId}
                AND holder_thread_id IN ${sql.in(threadIds)}
            `.pipe(Effect.mapError(mapStorageError("Overrides.notify")))
          : [];
      const holderThreadIds = new Set(holderRows.map((row) => row.threadId));

      const notified: ThreadId[] = [];
      const alreadyNotified: ThreadId[] = [];
      const skipped: ThreadId[] = [];
      const shortHash = winner.sigHash.slice(0, 24);

      for (const threadId of threadIds) {
        if (!holderThreadIds.has(threadId)) {
          skipped.push(threadId);
          continue;
        }

        const shell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.mapError(mapStorageError("Overrides.notify")));
        if (shell === null || shell.deletedAt !== null || isPermanentNonDeliverable(shell)) {
          skipped.push(threadId);
          continue;
        }

        const outcome = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const commandId = yield* nextNotifyCommandId(shortHash, threadId).pipe(
              Effect.mapError(mapStorageError("Overrides.notify")),
            );
            const messageId = MessageId.make(
              `${OVERRIDE_NOTIFY_MESSAGE_PREFIX}${shortHash}:${threadId}`,
            );
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const settled = isSettledOrArchived(shell);
            const initialState = settled ? "waiting_next_turn" : "claiming";

            const claimed = yield* sql<{ readonly threadId: ThreadId }>`
              INSERT OR IGNORE INTO override_notifications (
                override_sig_hash,
                thread_id,
                target_environment_id,
                target_thread_id,
                target_message_id,
                state,
                command_id,
                message_id,
                created_at
              ) VALUES (
                ${winner.sigHash},
                ${threadId},
                ${winner.record.target.environmentId},
                ${winner.record.target.threadId},
                ${winner.record.target.messageId},
                ${initialState},
                ${commandId},
                ${messageId},
                ${nowIso}
              )
              RETURNING thread_id AS "threadId"
            `.pipe(Effect.mapError(mapStorageError("Overrides.notify")));

            if (claimed.length === 0) {
              return "alreadyNotified" as const;
            }

            if (settled) {
              waitingThreads.add(threadId);
              return "notified" as const;
            }

            const dispatchResult = yield* dispatchOverrideNotice(
              winner,
              threadId,
              commandId,
              messageId,
            ).pipe(Effect.result);

            if (dispatchResult._tag === "Success") {
              const dispatchedAt = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
                UPDATE override_notifications
                SET state = 'dispatched', dispatched_at = ${dispatchedAt}
                WHERE override_sig_hash = ${winner.sigHash}
                  AND thread_id = ${threadId}
              `.pipe(Effect.mapError(mapStorageError("Overrides.notify")));
              return "notified" as const;
            }

            const currentShell = yield* orchestrator
              .getThreadShell(threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (
              currentShell !== null &&
              currentShell.deletedAt === null &&
              !isPermanentNonDeliverable(currentShell) &&
              isSettledOrArchived(currentShell)
            ) {
              const freshCommandId = yield* nextNotifyCommandId(shortHash, threadId).pipe(
                Effect.mapError(mapStorageError("Overrides.notify")),
              );
              yield* sql`
                UPDATE override_notifications
                SET state = 'waiting_next_turn', command_id = ${freshCommandId}, dispatched_at = NULL
                WHERE override_sig_hash = ${winner.sigHash}
                  AND thread_id = ${threadId}
              `.pipe(Effect.mapError(mapStorageError("Overrides.notify")));
              waitingThreads.add(threadId);
              return "notified" as const;
            }

            yield* sql`
              DELETE FROM override_notifications
              WHERE override_sig_hash = ${winner.sigHash}
                AND thread_id = ${threadId}
                AND state = 'claiming'
            `.pipe(Effect.mapError(mapStorageError("Overrides.notify")));

            return "skipped" as const;
          }),
        );

        if (outcome === "notified") {
          notified.push(threadId);
        } else if (outcome === "alreadyNotified") {
          alreadyNotified.push(threadId);
        } else {
          skipped.push(threadId);
        }
      }

      return { notified, alreadyNotified, skipped };
    }),

    sync: Effect.fn("Overrides.sync")(function* (overrides: ReadonlyArray<OverrideRecord>) {
      const roster = yield* rosterService.current;
      let added = 0;
      let rejected = 0;
      let snapshotChanged = false;

      for (const incoming of overrides) {
        const expectedHow = overrideHowForStatement(incoming.statement);
        if (
          expectedHow === null ||
          incoming.statement.overrides === undefined ||
          expectedHow !== incoming.how ||
          !sameMessageRef(incoming.target, incoming.statement.overrides) ||
          incoming.by.environmentId !== incoming.statement.to.environmentId ||
          incoming.by.threadId !== incoming.statement.to.threadId ||
          incoming.by.messageId !== incoming.statement.id
        ) {
          rejected += 1;
          continue;
        }

        const result = yield* validateCandidate(
          {
            statement: incoming.statement,
            armored: incoming.armored,
            text: incoming.text,
          },
          roster,
        ).pipe(Effect.mapError(mapStorageError("Overrides.sync")));

        if (result.status === "rejected") {
          rejected += 1;
          continue;
        }
        if (result.status === "retryable_error") {
          rejected += 1;
          continue;
        }

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const effectiveAt = minIsoDate(incoming.statement.date, nowIso);
        const statementJson = yield* encodeStoredStatement(incoming.statement).pipe(
          Effect.mapError(mapStorageError("Overrides.sync")),
        );

        if (result.status === "pending_key" || result.status === "pending_target") {
          yield* parkPendingCandidate({
            sigHash: result.sigHash,
            target: result.target,
            by: result.by,
            how: result.how,
            signedAt: incoming.statement.date,
            firstSeenAt: nowIso,
            effectiveAt,
            signerFingerprint: result.fingerprint,
            text: incoming.text,
            statementJson,
            armored: incoming.armored,
            createdAt: nowIso,
          }).pipe(Effect.mapError(mapStorageError("Overrides.sync")));
          continue;
        }

        const inserted = yield* upsertVerifiedOverride({
          sigHash: result.sigHash,
          target: result.target,
          by: result.by,
          how: result.how,
          signedAt: incoming.statement.date,
          firstSeenAt: nowIso,
          effectiveAt,
          signerFingerprint: result.fingerprint,
          signerPerson: result.signerKey.person,
          text: incoming.text,
          statementJson,
          armored: incoming.armored,
          status: result.status,
        }).pipe(Effect.mapError(mapStorageError("Overrides.sync")));

        if (result.status === "unverified_target") {
          unverifiedTargets.add(refKey(result.target));
        }

        if (inserted) {
          added += 1;
          snapshotChanged = true;
        }
      }

      if (snapshotChanged) {
        yield* publishSnapshot().pipe(Effect.mapError(mapStorageError("Overrides.sync")));
      }

      return { added, rejected };
    }),

    changes: SubscriptionRef.changes(snapshotRef),
  });
});

export const layer = Layer.effect(Overrides, make);

const notAvailable = (operation: string) =>
  new IdentityError({
    code: "not_available",
    message: `${operation} is not available yet.`,
  });

export const layerStub = Layer.succeed(
  Overrides,
  Overrides.of({
    record: Effect.fn("Overrides.record")(function* () {
      return yield* notAvailable("Overrides.record");
    }),
    of: Effect.fn("Overrides.of")(function* () {
      return yield* Effect.succeed(null);
    }),
    ofMany: Effect.fn("Overrides.ofMany")(function* () {
      return yield* Effect.succeed([]);
    }),
    holders: Effect.fn("Overrides.holders")(function* () {
      return yield* Effect.succeed([]);
    }),
    notify: Effect.fn("Overrides.notify")(function* () {
      return yield* notAvailable("Overrides.notify");
    }),
    sync: Effect.fn("Overrides.sync")(function* () {
      return yield* notAvailable("Overrides.sync");
    }),
    changes: Stream.make({ overrides: [] }),
  }),
);
