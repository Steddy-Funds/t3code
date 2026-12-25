import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  IdentityError,
  MessageId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  OrchestrationV2ConversationMessage,
  SignedStatement,
  ThreadId,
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
import { extractSignatureBody, sha256Hex } from "@t3tools/shared/signedText";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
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

const ISO_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const decodeStoredStatement = Schema.decodeUnknownEffect(Schema.fromJsonString(SignedStatement));
const encodeStoredStatement = Schema.encodeEffect(Schema.fromJsonString(SignedStatement));
const decodeStoredMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessage),
);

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
  readonly status: "active" | "pending_key";
}

interface StoredOverrideEntry {
  readonly sigHash: string;
  readonly record: OverrideRecord;
  readonly signedAt: IsoDateTime;
  readonly firstSeenAt: IsoDateTime;
  readonly signerFingerprint: string;
  readonly signerPerson: string | null;
}

interface HolderRow {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly active: number;
  readonly settled: number;
  readonly alreadyNotified: number;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function parseIsoDateNanoseconds(value: string): bigint | null {
  const match = ISO_DATE_PATTERN.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const tzSign = match[9];
  const tzHour = match[10] !== undefined ? Number(match[10]) : 0;
  const tzMin = match[11] !== undefined ? Number(match[11]) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMin > 59
  ) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const tzOffsetMs =
    (tzHour * 60 + tzMin) * 60_000 * (tzSign === "-" ? 1 : tzSign === "+" ? -1 : 0);
  const fracNs = BigInt(fracRaw.padEnd(9, "0"));
  return BigInt(utcMs + tzOffsetMs) * 1_000_000n + fracNs;
}

function minIsoDate(a: IsoDateTime, b: IsoDateTime): IsoDateTime {
  const aNs = parseIsoDateNanoseconds(a);
  const bNs = parseIsoDateNanoseconds(b);
  if (aNs === null || bNs === null) {
    return a <= b ? a : b;
  }
  return aNs <= bNs ? a : b;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIsoDates(a: IsoDateTime, b: IsoDateTime): number {
  const aNs = parseIsoDateNanoseconds(a);
  const bNs = parseIsoDateNanoseconds(b);
  if (aNs !== null && bNs !== null) {
    return aNs < bNs ? -1 : aNs > bNs ? 1 : 0;
  }
  return compareStrings(a, b);
}

function compareOverrideEntries(a: StoredOverrideEntry, b: StoredOverrideEntry): number {
  const byEffective = compareIsoDates(a.record.at, b.record.at);
  if (byEffective !== 0) return byEffective;
  const bySigned = compareIsoDates(a.signedAt, b.signedAt);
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

function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.trim().toUpperCase();
}

function findRosterKey(roster: IdentityRosterSnapshot, fingerprint: string): RosterKey | undefined {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return undefined;
  return roster.keys.find((key) => normalizeFingerprint(key.fingerprint) === normalized);
}

function rosterFingerprintTag(roster: IdentityRosterSnapshot): string {
  return roster.keys
    .map(
      (key) =>
        `${normalizeFingerprint(key.fingerprint)}:${key.person}:${key.role}:${key.removedAt ?? ""}`,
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
    readonly of: (ref: MessageRef) => Effect.Effect<OverrideRecord | null, IdentityError>;
    readonly ofMany: (
      refs: ReadonlyArray<MessageRef>,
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
      status TEXT NOT NULL CHECK (status IN ('active', 'pending_key'))
    )
  `;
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
    yield* sql.unsafe(`
      CREATE TRIGGER IF NOT EXISTS override_quote_holders_ai
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN NEW.payload_json LIKE '%"quote"%'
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
      CREATE TRIGGER IF NOT EXISTS override_quote_holders_au
      AFTER UPDATE OF payload_json ON orchestration_v2_projection_messages
      WHEN OLD.payload_json LIKE '%"quote"%' OR NEW.payload_json LIKE '%"quote"%'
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
            WHEN json_valid(NEW.payload_json)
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
      CREATE TRIGGER IF NOT EXISTS override_quote_holders_ad
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN OLD.payload_json LIKE '%"quote"%'
      BEGIN
        DELETE FROM override_quote_holders WHERE holder_message_id = OLD.message_id;
      END
    `);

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
            WHERE m.payload_json LIKE '%"quote"%'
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
      },
    };
    return entry;
  });

  const pickWinnersByTarget = (
    entries: ReadonlyArray<StoredOverrideEntry>,
  ): ReadonlyMap<string, StoredOverrideEntry> => {
    const winners = new Map<string, StoredOverrideEntry>();
    for (const entry of entries) {
      const key = refKey(entry.record.target);
      const current = winners.get(key);
      if (current === undefined || compareOverrideEntries(current, entry) < 0) {
        winners.set(key, entry);
      }
    }
    return winners;
  };

  const loadAllActiveWinners = Effect.fnUntraced(function* () {
    const rows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE status = 'active'
    `;
    const entries = yield* Effect.forEach(rows, decodeRow);
    const winners = Array.from(pickWinnersByTarget(entries).values()).toSorted((a, b) =>
      compareStrings(refKey(a.record.target), refKey(b.record.target)),
    );
    return winners.map((entry) => entry.record);
  });

  const loadWinningEntryForTarget = Effect.fnUntraced(function* (ref: MessageRef) {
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
    let best = entries[0]!;
    for (let i = 1; i < entries.length; i += 1) {
      const candidate = entries[i]!;
      if (compareOverrideEntries(best, candidate) < 0) {
        best = candidate;
      }
    }
    return best;
  });

  const loadEntryBySigHash = Effect.fnUntraced(function* (sigHash: string) {
    const rows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE sig_hash = ${sigHash} AND status = 'active'
    `;
    const row = rows[0];
    if (row === undefined) return null;
    return yield* decodeRow(row);
  });

  const initialWinners = yield* loadAllActiveWinners().pipe(
    Effect.mapError(mapStorageError("Overrides.init")),
  );
  const snapshotRef = yield* SubscriptionRef.make<IdentityOverridesSnapshot>({
    overrides: initialWinners,
  });

  const publishSnapshot = Effect.fnUntraced(function* () {
    const winners = yield* loadAllActiveWinners();
    yield* SubscriptionRef.set(snapshotRef, { overrides: winners });
  });

  const verifyTargetOwnership = Effect.fnUntraced(function* (
    target: MessageRef,
    signerKey: RosterKey,
    roster: IdentityRosterSnapshot,
  ) {
    if (!hasProjectionTables) {
      if (target.environmentId === localEnvironmentId) {
        return {
          ok: false as const,
          code: "not_found" as const,
          message: "Target message was not found on this server.",
        };
      }
      return { ok: true as const };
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
          ok: false as const,
          code: "not_found" as const,
          message: "Target message was not found on this server.",
        };
      }
      const message = yield* decodeStoredMessage(row.payloadJson);
      if (message.role !== "user" || message.signature === undefined) {
        return {
          ok: false as const,
          code: "permission_denied" as const,
          message: "Only a signed message written by the same person can be taken back.",
        };
      }
      if (message.signature.verdict.is !== "valid") {
        return {
          ok: false as const,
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
          ok: false as const,
          code: "permission_denied" as const,
          message: "Only a key of the same person can take back this message.",
        };
      }
      return { ok: true as const };
    }

    const quotedRows = yield* sql<{ readonly payloadJson: string }>`
      SELECT m.payload_json AS "payloadJson"
      FROM override_quote_holders AS h
      INNER JOIN orchestration_v2_projection_messages AS m
        ON m.message_id = h.holder_message_id
      WHERE h.target_environment_id = ${target.environmentId}
        AND h.target_thread_id = ${target.threadId}
        AND h.target_message_id = ${target.messageId}
      LIMIT 1
    `;
    const quotedRow = quotedRows[0];
    if (quotedRow === undefined) return { ok: true as const };

    const holderMessage = yield* decodeStoredMessage(quotedRow.payloadJson).pipe(
      Effect.orElseSucceed(() => null),
    );
    const matchingQuote = holderMessage?.context?.records.find(
      (record): record is QuoteContextRecord =>
        record.kind === "quote" &&
        "quote" in record &&
        record.quote !== undefined &&
        record.quote.found !== "not_found" &&
        sameMessageRef(record.quote.source, target),
    );
    const quoteSig =
      matchingQuote?.quote !== undefined && matchingQuote.quote.found !== "not_found"
        ? matchingQuote.quote.signature
        : undefined;
    if (quoteSig !== undefined && quoteSig.verdict.is === "valid") {
      const targetKey = findRosterKey(roster, quoteSig.fingerprint);
      if (
        targetKey !== undefined &&
        (targetKey.role !== "person" || targetKey.person !== signerKey.person)
      ) {
        return {
          ok: false as const,
          code: "permission_denied" as const,
          message: "Only a key of the same person can take back this message.",
        };
      }
    }
    return { ok: true as const };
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
    if (parseIsoDateNanoseconds(input.statement.date) === null) {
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
    if (!ownership.ok) {
      return {
        status: "rejected" as const,
        code: ownership.code,
        message: ownership.message,
      };
    }

    return {
      status: "valid" as const,
      sigHash,
      target,
      by,
      how,
      signerKey,
      fingerprint: normalizeFingerprint(signerKey.fingerprint),
    };
  });

  let lastPendingRosterTag = "";

  const recheckPendingWithRoster = Effect.fnUntraced(function* (roster: IdentityRosterSnapshot) {
    const tag = rosterFingerprintTag(roster);
    const pendingRows = yield* sql<StoredOverrideRow>`
      SELECT ${overrideColumns}
      FROM overrides
      WHERE status = 'pending_key'
    `;
    lastPendingRosterTag = tag;
    if (pendingRows.length === 0) return false;

    let changed = false;
    for (const row of pendingRows) {
      const statementResult = yield* decodeStoredStatement(row.statementJson).pipe(Effect.result);
      if (statementResult._tag === "Failure") {
        yield* sql`DELETE FROM overrides WHERE sig_hash = ${row.sigHash}`;
        continue;
      }
      const outcome = yield* validateCandidate(
        { statement: statementResult.success, armored: row.armored, text: row.text },
        roster,
      );
      if (outcome.status === "pending_key") continue;
      if (outcome.status === "rejected") {
        yield* sql`DELETE FROM overrides WHERE sig_hash = ${row.sigHash}`;
        continue;
      }
      yield* sql`
        UPDATE overrides
        SET status = 'active',
          signer_fingerprint = ${outcome.fingerprint},
          signer_person = ${outcome.signerKey.person}
        WHERE sig_hash = ${row.sigHash} AND status = 'pending_key'
      `;
      changed = true;
    }

    if (changed) {
      yield* publishSnapshot();
    }
    return changed;
  });

  const ensurePendingRechecked = Effect.fnUntraced(function* () {
    const pendingCount = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM overrides WHERE status = 'pending_key'
    `;
    if ((pendingCount[0]?.count ?? 0) === 0) return;
    const roster = yield* rosterService.current;
    if (rosterFingerprintTag(roster) === lastPendingRosterTag) return;
    yield* recheckPendingWithRoster(roster);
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

  const flushWaitingNoticesForThread = Effect.fn("Overrides.flushWaitingNoticesForThread")(
    function* (threadId: ThreadId) {
      const shell = yield* orchestrator
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null) {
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
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const claimed = yield* sql<{ readonly overrideSigHash: string }>`
          UPDATE override_notifications
          SET state = 'dispatched', dispatched_at = ${nowIso}
          WHERE override_sig_hash = ${row.overrideSigHash}
            AND thread_id = ${threadId}
            AND state = 'waiting_next_turn'
          RETURNING override_sig_hash AS "overrideSigHash"
        `;
        if (claimed.length === 0) continue;

        const entry = yield* loadEntryBySigHash(row.overrideSigHash);
        if (entry === null) continue;

        const dispatched = yield* dispatchOverrideNotice(
          entry,
          threadId,
          row.commandId,
          row.messageId,
        ).pipe(Effect.result);
        if (dispatched._tag === "Failure") {
          yield* sql`
            UPDATE override_notifications
            SET state = 'waiting_next_turn', dispatched_at = NULL
            WHERE override_sig_hash = ${row.overrideSigHash}
              AND thread_id = ${threadId}
              AND state = 'dispatched'
          `;
        }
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

      yield* sql`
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
          ${result.sigHash},
          ${result.target.environmentId},
          ${result.target.threadId},
          ${result.target.messageId},
          ${result.by.environmentId},
          ${result.by.threadId},
          ${result.by.messageId},
          ${result.how},
          ${input.statement.date},
          ${nowIso},
          ${effectiveAt},
          ${result.fingerprint},
          ${result.signerKey.person},
          ${input.text},
          ${statementJson},
          ${input.armored},
          'active'
        )
        ON CONFLICT (sig_hash) DO UPDATE SET
          status = 'active',
          signer_fingerprint = excluded.signer_fingerprint,
          signer_person = excluded.signer_person
        WHERE overrides.status = 'pending_key'
      `.pipe(Effect.mapError(mapStorageError("Overrides.record")));

      const stored = yield* loadEntryBySigHash(result.sigHash).pipe(
        Effect.mapError(mapStorageError("Overrides.record")),
      );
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
      function* (ref: MessageRef) {
        yield* ensurePendingRechecked();
        const entry = yield* loadWinningEntryForTarget(ref);
        return entry?.record ?? null;
      },
      Effect.mapError(mapStorageError("Overrides.of")),
    ),

    ofMany: Effect.fn("Overrides.ofMany")(
      function* (refs: ReadonlyArray<MessageRef>) {
        if (refs.length === 0) return [];
        yield* ensurePendingRechecked();
        const uniqueRefs: MessageRef[] = [];
        const seen = new Set<string>();
        for (const ref of refs) {
          const key = refKey(ref);
          if (seen.has(key)) continue;
          seen.add(key);
          uniqueRefs.push(ref);
        }
        const results: OverrideRecord[] = [];
        for (const ref of uniqueRefs) {
          const entry = yield* loadWinningEntryForTarget(ref);
          if (entry !== null) {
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
        yield* ensurePendingRechecked();
        const winner = yield* loadWinningEntryForTarget(ref);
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
      yield* ensurePendingRechecked().pipe(Effect.mapError(mapStorageError("Overrides.notify")));
      const winner = yield* loadWinningEntryForTarget(ref).pipe(
        Effect.mapError(mapStorageError("Overrides.notify")),
      );
      if (winner === null) {
        return yield* new IdentityError({
          code: "not_found",
          message: "No active override exists for the target message.",
        });
      }

      const notified: ThreadId[] = [];
      const alreadyNotified: ThreadId[] = [];
      const skipped: ThreadId[] = [];
      const shortHash = winner.sigHash.slice(0, 24);

      for (const threadId of threadIds) {
        const shell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.mapError(mapStorageError("Overrides.notify")));
        if (shell === null || shell.deletedAt !== null) {
          skipped.push(threadId);
          continue;
        }

        const commandId = CommandId.make(`server:override-notify:${shortHash}:${threadId}`);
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
          alreadyNotified.push(threadId);
          continue;
        }

        if (settled) {
          waitingThreads.add(threadId);
          notified.push(threadId);
          continue;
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
          notified.push(threadId);
          continue;
        }

        const currentShell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          currentShell !== null &&
          currentShell.deletedAt === null &&
          isSettledOrArchived(currentShell)
        ) {
          yield* sql`
            UPDATE override_notifications
            SET state = 'waiting_next_turn'
            WHERE override_sig_hash = ${winner.sigHash}
              AND thread_id = ${threadId}
          `.pipe(Effect.mapError(mapStorageError("Overrides.notify")));
          waitingThreads.add(threadId);
          notified.push(threadId);
          continue;
        }

        yield* sql`
          DELETE FROM override_notifications
          WHERE override_sig_hash = ${winner.sigHash}
            AND thread_id = ${threadId}
            AND state = 'claiming'
        `.pipe(Effect.mapError(mapStorageError("Overrides.notify")));

        if (currentShell === null || currentShell.deletedAt !== null) {
          skipped.push(threadId);
          continue;
        }

        return yield* new IdentityError({
          code: "storage_error",
          message: `Failed to deliver override notice to thread ${threadId}.`,
          cause: dispatchResult.failure,
        });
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

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const effectiveAt = minIsoDate(incoming.statement.date, nowIso);
        const statementJson = yield* encodeStoredStatement(incoming.statement).pipe(
          Effect.mapError(mapStorageError("Overrides.sync")),
        );

        if (result.status === "pending_key") {
          const pendingCount = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM overrides WHERE status = 'pending_key'
          `.pipe(Effect.mapError(mapStorageError("Overrides.sync")));
          if ((pendingCount[0]?.count ?? 0) >= MAX_PENDING_OVERRIDES) {
            rejected += 1;
            continue;
          }
          yield* sql`
            INSERT OR IGNORE INTO overrides (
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
              ${result.sigHash},
              ${result.target.environmentId},
              ${result.target.threadId},
              ${result.target.messageId},
              ${result.by.environmentId},
              ${result.by.threadId},
              ${result.by.messageId},
              ${result.how},
              ${incoming.statement.date},
              ${nowIso},
              ${effectiveAt},
              ${result.fingerprint},
              ${null},
              ${incoming.text},
              ${statementJson},
              ${incoming.armored},
              'pending_key'
            )
          `.pipe(Effect.mapError(mapStorageError("Overrides.sync")));
          continue;
        }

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
            ${result.sigHash},
            ${result.target.environmentId},
            ${result.target.threadId},
            ${result.target.messageId},
            ${result.by.environmentId},
            ${result.by.threadId},
            ${result.by.messageId},
            ${result.how},
            ${incoming.statement.date},
            ${nowIso},
            ${effectiveAt},
            ${result.fingerprint},
            ${result.signerKey.person},
            ${incoming.text},
            ${statementJson},
            ${incoming.armored},
            'active'
          )
          ON CONFLICT (sig_hash) DO UPDATE SET
            status = 'active',
            signer_fingerprint = excluded.signer_fingerprint,
            signer_person = excluded.signer_person
          WHERE overrides.status = 'pending_key'
          RETURNING sig_hash AS "sigHash"
        `.pipe(Effect.mapError(mapStorageError("Overrides.sync")));

        if (inserted.length > 0) {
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
