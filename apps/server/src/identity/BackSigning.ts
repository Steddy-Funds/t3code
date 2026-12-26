import {
  CommandId,
  IdentityError,
  MessageId,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ConversationMessage,
  type IdentityConfirmMessageInput,
  type IdentityConfirmMessageResult,
  type IdentityConfirmPayloadInput,
  type IdentityConfirmPayloadResult,
  type IdentityRosterSnapshot,
  type RosterKey,
  type Sha256Hex,
  type SignedFileRef,
  type ThreadId,
  type UnsignedMessageSummary,
  type UnsignedMessagesFilter,
  type UnsignedMessagesPage,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { compareIsoInstants, normalizeFingerprint } from "@t3tools/shared/signatureVerify";
import { computeContextSha256, extractSignatureBody, sha256Hex } from "@t3tools/shared/signedText";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentPath, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as SignatureCheck from "./SignatureCheck.ts";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;

const decodeStoredMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const ESCAPED_BOOTSTRAP_PROMPT = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''");
export const LEGACY_PLAN_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:";

function unsignedMessageWhereSql(alias = ""): string {
  const col = (name: string) => (alias.length === 0 ? name : `${alias}.${name}`);
  const payload = col("payload_json");
  return [
    `${col("role")} = 'user'`,
    `${col("streaming")} = 0`,
    `json_valid(${payload})`,
    `COALESCE(json_extract(${payload}, '$.createdBy'), 'user') = 'user'`,
    `json_extract(${payload}, '$.creationSource') IN ('web', 'mobile')`,
    `json_extract(${payload}, '$.signature') IS NULL`,
    `json_extract(${payload}, '$.scheduledTaskId') IS NULL`,
    `json_extract(${payload}, '$.notification') IS NULL`,
    `json_extract(${payload}, '$.delegatedCompletion') IS NULL`,
    `json_extract(${payload}, '$.idleCompaction') IS NULL`,
    `COALESCE(json_extract(${payload}, '$.workflowScript'), 0) != 1`,
    `json_extract(${payload}, '$.senderThreadId') IS NULL`,
    `json_extract(${payload}, '$.linkedSender') IS NULL`,
    `json_extract(${payload}, '$.context.guest') IS NULL`,
    `json_extract(${payload}, '$.context.quickAction') IS NULL`,
    `COALESCE(json_extract(${payload}, '$.context.typedLength'), -1) != 0`,
    `COALESCE(json_extract(${payload}, '$.context.editedByAgent'), 0) != 1`,
    `json_extract(${payload}, '$.text') <> '${ESCAPED_BOOTSTRAP_PROMPT}'`,
    `json_extract(${payload}, '$.text') NOT LIKE '${LEGACY_PLAN_PROMPT_PREFIX}%'`,
    `${col("message_id")} NOT LIKE 'async-answer:%'`,
    `${col("message_id")} NOT LIKE 'approval:%'`,
    `${col("message_id")} NOT LIKE 'approval-feedback:%'`,
    `${col("message_id")} NOT LIKE 'mail-reply:%'`,
  ].join(" AND ");
}

const CursorPayload = Schema.Struct({
  c: Schema.String.check(Schema.isMinLength(1)),
  id: Schema.String.check(Schema.isMinLength(1)),
});
const decodeCursorJson = Schema.decodeUnknownSync(Schema.fromJsonString(CursorPayload));

function encodeCursor(createdAt: string, messageId: MessageId): string {
  return Buffer.from(JSON.stringify({ c: createdAt, id: messageId }), "utf8").toString("base64url");
}

function decodeCursor(
  cursor: string,
): { readonly createdAt: string; readonly messageId: string } | null {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = decodeCursorJson(raw);
    return { createdAt: parsed.c, messageId: parsed.id };
  } catch {
    return null;
  }
}

function sameInstant(a: string, b: string): boolean {
  return (
    Option.isSome(DateTime.make(a)) &&
    Option.isSome(DateTime.make(b)) &&
    compareIsoInstants(a, b) === 0
  );
}

function isEligibleUserUnsignedMessage(message: OrchestrationV2ConversationMessage): boolean {
  return (
    message.role === "user" &&
    !message.streaming &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.signature === undefined &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.context?.guest === undefined &&
    message.context?.quickAction === undefined &&
    (message.context?.typedLength === undefined ||
      message.context.typedLength >= message.text.length) &&
    message.context?.editedByAgent !== true &&
    message.text !== ATTACHMENT_ONLY_BOOTSTRAP_PROMPT &&
    !message.text.startsWith(LEGACY_PLAN_PROMPT_PREFIX) &&
    !message.id.startsWith("async-answer:") &&
    !message.id.startsWith("approval:") &&
    !message.id.startsWith("approval-feedback:") &&
    !message.id.startsWith("mail-reply:")
  );
}

function findRosterKey(roster: IdentityRosterSnapshot, fingerprint: string): RosterKey | undefined {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return undefined;
  return roster.keys.find((key) => normalizeFingerprint(key.fingerprint) === normalized);
}

function compareFileRefs(a: SignedFileRef, b: SignedFileRef): number {
  if (a.sha256 !== b.sha256) return a.sha256 < b.sha256 ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function sameFileRefs(a: ReadonlyArray<SignedFileRef>, b: ReadonlyArray<SignedFileRef>): boolean {
  if (a.length !== b.length) return false;
  const sortedA = a.toSorted(compareFileRefs);
  const sortedB = b.toSorted(compareFileRefs);
  for (let i = 0; i < sortedA.length; i += 1) {
    if (sortedA[i]!.sha256 !== sortedB[i]!.sha256 || sortedA[i]!.name !== sortedB[i]!.name) {
      return false;
    }
  }
  return true;
}

function computeSigHash(armored: string): string {
  try {
    return sha256Hex(extractSignatureBody(armored));
  } catch {
    return sha256Hex(armored);
  }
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

interface UnsignedMessageRow {
  readonly createdAt: string;
  readonly messageId: MessageId;
  readonly threadTitle: string;
  readonly payloadJson: string;
}

export class BackSigning extends Context.Service<
  BackSigning,
  {
    readonly unsigned: (
      filter: UnsignedMessagesFilter,
      cursor?: string,
    ) => Effect.Effect<UnsignedMessagesPage, IdentityError>;
    readonly confirmPayload: (
      input: IdentityConfirmPayloadInput,
    ) => Effect.Effect<IdentityConfirmPayloadResult, IdentityError>;
    readonly confirm: (
      input: IdentityConfirmMessageInput,
    ) => Effect.Effect<IdentityConfirmMessageResult, IdentityError>;
  }
>()("t3/identity/BackSigning") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const rosterService = yield* IdentityRoster.IdentityRoster;
  const signatureCheck = yield* SignatureCheck.SignatureCheck;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const localEnvironmentId = yield* serverEnvironment.getEnvironmentId;

  const projectionMessagesTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_projection_messages'
  `;
  const hasProjectionTables = projectionMessagesTable.length > 0;

  if (hasProjectionTables) {
    const bareWhere = unsignedMessageWhereSql();
    const existingIndexes = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'index'
        AND name IN ('back_signing_unsigned_messages_idx', 'back_signing_unsigned_messages_thread_idx')
    `;
    for (const idx of existingIndexes) {
      if (
        idx.sql === null ||
        !idx.sql.includes("editedByAgent") ||
        !idx.sql.includes("quickAction") ||
        !idx.sql.includes(LEGACY_PLAN_PROMPT_PREFIX) ||
        !idx.sql.includes("approval:") ||
        !idx.sql.includes("approval-feedback:")
      ) {
        yield* sql.unsafe(`DROP INDEX IF EXISTS ${idx.name}`);
      }
    }
    yield* sql.unsafe(`
      CREATE INDEX IF NOT EXISTS back_signing_unsigned_messages_idx
      ON orchestration_v2_projection_messages (created_at DESC, message_id DESC)
      WHERE ${bareWhere}
    `);
    yield* sql.unsafe(`
      CREATE INDEX IF NOT EXISTS back_signing_unsigned_messages_thread_idx
      ON orchestration_v2_projection_messages (thread_id, created_at DESC, message_id DESC)
      WHERE ${bareWhere}
    `);
  }

  const loadStoredMessage = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
    if (!hasProjectionTables) {
      return yield* new IdentityError({
        code: "not_found",
        message: `Message ${messageId} was not found.`,
      });
    }
    const rows = yield* sql<{ readonly payloadJson: string }>`
      SELECT m.payload_json AS "payloadJson"
      FROM orchestration_v2_projection_messages AS m
      INNER JOIN orchestration_v2_projection_threads AS t
        ON t.thread_id = m.thread_id
      WHERE m.message_id = ${messageId}
        AND m.thread_id = ${threadId}
        AND t.deleted_at IS NULL
    `.pipe(Effect.mapError(mapStorageError("BackSigning.loadStoredMessage")));
    const row = rows[0];
    if (row === undefined) {
      return yield* new IdentityError({
        code: "not_found",
        message: `Message ${messageId} was not found on thread ${threadId}.`,
      });
    }
    return yield* decodeStoredMessage(row.payloadJson).pipe(
      Effect.mapError(mapStorageError("BackSigning.loadStoredMessage")),
    );
  });

  const isMessageRunQueued = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    const rows = yield* sql<{ readonly runId: string }>`
      SELECT run_id AS "runId"
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND status = 'queued'
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.userMessageId') = ${messageId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStorageError("BackSigning.isMessageRunQueued")));
    return rows.length > 0;
  });

  const assertConfirmEligible = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
  ) {
    if (message.signature !== undefined) {
      return yield* new IdentityError({
        code: "invalid_input",
        message: "Message already carries a signature.",
      });
    }
    if (!isEligibleUserUnsignedMessage(message)) {
      return yield* new IdentityError({
        code: "permission_denied",
        message: "Only the user's own unsigned messages can be signed.",
      });
    }
    if (yield* isMessageRunQueued(message.threadId, message.id)) {
      return yield* new IdentityError({
        code: "invalid_input",
        message: "Message cannot be signed while its run is still queued.",
      });
    }
  });

  const hashAttachmentFile = Effect.fnUntraced(function* (
    attachmentId: string,
    resolvedPath: string | null,
  ) {
    const filePath =
      resolvedPath ??
      resolveAttachmentPathById({
        attachmentsDir: serverConfig.attachmentsDir,
        attachmentId,
      });
    if (filePath === null) {
      return yield* new IdentityError({
        code: "not_found",
        message: `Stored attachment "${attachmentId}" could not be found on disk.`,
      });
    }
    const bytes = yield* fileSystem.readFile(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new IdentityError({
            code: "storage_error",
            message: `Failed to read stored attachment "${attachmentId}".`,
            cause,
          }),
      ),
    );
    return sha256Hex(bytes);
  });

  const computeFilesAndContext = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
  ) {
    const files: SignedFileRef[] = [];
    const attachmentHashes = new Map<string, Sha256Hex>();

    for (const attachment of message.attachments) {
      const preferredPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      const digest = yield* hashAttachmentFile(attachment.id, preferredPath);
      files.push({ sha256: digest, name: attachment.name });
      attachmentHashes.set(attachment.id, digest);
    }

    const records = message.context?.records ?? [];
    for (const record of records) {
      if (
        (record.kind === "image" || record.kind === "file") &&
        "attachmentId" in record &&
        !attachmentHashes.has(record.attachmentId)
      ) {
        const digest = yield* hashAttachmentFile(record.attachmentId, null);
        attachmentHashes.set(record.attachmentId, digest);
      }
    }

    const contextSha256 = yield* Effect.try({
      try: () => computeContextSha256(records, attachmentHashes),
      catch: (cause) =>
        new IdentityError({
          code: "storage_error",
          message: "Failed to hash stored composer context records.",
          cause,
        }),
    });

    return { files, contextSha256 };
  });

  return BackSigning.of({
    unsigned: Effect.fn("BackSigning.unsigned")(function* (
      filter: UnsignedMessagesFilter,
      cursorArg?: string,
    ) {
      if (!hasProjectionTables) {
        return { items: [], nextCursor: null };
      }
      const rawCursor = cursorArg ?? filter.cursor;
      const decodedCursor = rawCursor === undefined ? null : decodeCursor(rawCursor);
      if (rawCursor !== undefined && decodedCursor === null) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "Invalid pagination cursor.",
        });
      }

      const limit = Math.min(Math.max(filter.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
      const aliasedWhere = sql.literal(unsignedMessageWhereSql("m"));

      const items: UnsignedMessageSummary[] = [];
      let scanCursor = decodedCursor;
      let lastItemRow: UnsignedMessageRow | undefined;
      let hasMore = false;

      while (items.length <= limit) {
        const batchSize = limit + 1 - items.length;
        const rows = yield* sql<UnsignedMessageRow>`
          SELECT
            m.created_at AS "createdAt",
            m.message_id AS "messageId",
            t.title AS "threadTitle",
            m.payload_json AS "payloadJson"
          FROM orchestration_v2_projection_messages AS m
          INNER JOIN orchestration_v2_projection_threads AS t
            ON t.thread_id = m.thread_id
          WHERE ${aliasedWhere}
            AND t.deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS r
              WHERE r.thread_id = m.thread_id
                AND r.status = 'queued'
                AND json_valid(r.payload_json)
                AND json_extract(r.payload_json, '$.userMessageId') = m.message_id
            )
            ${filter.threadId === undefined ? sql`` : sql`AND m.thread_id = ${filter.threadId}`}
            ${filter.projectId === undefined ? sql`` : sql`AND t.project_id = ${filter.projectId}`}
            ${
              scanCursor === null
                ? sql``
                : sql`AND (m.created_at, m.message_id) < (${scanCursor.createdAt}, ${scanCursor.messageId})`
            }
          ORDER BY m.created_at DESC, m.message_id DESC
          LIMIT ${batchSize}
        `.pipe(Effect.mapError(mapStorageError("BackSigning.unsigned")));

        if (rows.length === 0) break;

        for (const row of rows) {
          scanCursor = { createdAt: row.createdAt, messageId: row.messageId };
          const message = yield* decodeStoredMessage(row.payloadJson).pipe(
            Effect.mapError(mapStorageError("BackSigning.unsigned")),
          );
          if (!isEligibleUserUnsignedMessage(message)) continue;
          if (items.length === limit) {
            hasMore = true;
            break;
          }
          items.push({
            environmentId: localEnvironmentId,
            threadId: message.threadId,
            threadTitle: row.threadTitle,
            messageId: message.id,
            text: message.text,
            sentAt: DateTime.formatIso(message.createdAt),
            ...(message.clientSurface === undefined
              ? {}
              : { clientSurface: message.clientSurface }),
            creationSource: message.creationSource,
            attachmentCount: message.attachments.length,
          });
          lastItemRow = row;
        }

        if (hasMore || rows.length < batchSize) break;
      }

      const nextCursor =
        hasMore && lastItemRow !== undefined
          ? encodeCursor(lastItemRow.createdAt, lastItemRow.messageId)
          : null;

      return { items, nextCursor };
    }),

    confirmPayload: Effect.fn("BackSigning.confirmPayload")(function* (
      input: IdentityConfirmPayloadInput,
    ) {
      const message = yield* loadStoredMessage(input.threadId, input.messageId);
      yield* assertConfirmEligible(message);
      const { files, contextSha256 } = yield* computeFilesAndContext(message);

      return {
        environmentId: localEnvironmentId,
        threadId: message.threadId,
        messageId: message.id,
        text: message.text,
        sentAt: DateTime.formatIso(message.createdAt),
        files,
        ...(contextSha256 === undefined ? {} : { contextSha256 }),
      };
    }),

    confirm: Effect.fn("BackSigning.confirm")(function* (input: IdentityConfirmMessageInput) {
      const { statement, armored, text } = input;
      if (statement.kind !== "confirm") {
        return yield* new IdentityError({
          code: "invalid_input",
          message: 'Sign this requires a statement of kind "confirm".',
        });
      }
      if (statement.to.environmentId !== localEnvironmentId) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Signed statement targets a different environment.",
        });
      }
      if (statement.sent === undefined) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: 'A "confirm" statement must include the original sentAt timestamp.',
        });
      }

      const message = yield* loadStoredMessage(statement.to.threadId, statement.id);
      yield* assertConfirmEligible(message);

      if (text !== message.text) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Signed text does not match the stored message.",
        });
      }

      const storedSentAt = DateTime.formatIso(message.createdAt);
      if (!sameInstant(statement.sent, storedSentAt)) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Signed sentAt does not match the stored message timestamp.",
        });
      }

      const { files: storedFiles, contextSha256: storedContextSha256 } =
        yield* computeFilesAndContext(message);
      if (!sameFileRefs(statement.files, storedFiles)) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Signed file references do not match the stored attachments.",
        });
      }
      if (statement.contextSha256 !== storedContextSha256) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Signed context hash does not match the stored chips.",
        });
      }

      const checked = yield* signatureCheck.check({ statement, armored }, text, {
        expectedTo: {
          environmentId: localEnvironmentId,
          threadId: statement.to.threadId,
        },
        expectedMessageId: statement.id,
        files: storedFiles,
        ...(storedContextSha256 === undefined ? {} : { contextSha256: storedContextSha256 }),
        sentAt: storedSentAt,
        checkReplay: true,
      });

      if (checked.verdict.is !== "valid") {
        return yield* new IdentityError({
          code: "verification_failed",
          message:
            checked.verdict.is === "unknown_key"
              ? "Signing key is not in the roster."
              : `Signature failed verification (${checked.verdict.why}).`,
        });
      }

      const roster = yield* rosterService.current;
      const signerKey = findRosterKey(roster, checked.fingerprint);
      if (signerKey === undefined) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Signing key is not in the roster.",
        });
      }
      if (signerKey.removedAt !== undefined) {
        return yield* new IdentityError({
          code: "verification_failed",
          message: "Message cannot be confirmed with a removed key.",
        });
      }
      if (signerKey.role !== "person") {
        return yield* new IdentityError({
          code: "permission_denied",
          message: "Only a person's key can confirm a user message.",
        });
      }

      const sigHash = computeSigHash(armored);
      yield* orchestrator
        .dispatch({
          type: "message.signature.attach",
          commandId: CommandId.make(
            `server:backsign:${statement.to.threadId}:${statement.id}:${sigHash.slice(0, 16)}`,
          ),
          threadId: statement.to.threadId,
          messageId: statement.id,
          signature: checked,
        })
        .pipe(Effect.mapError(mapStorageError("BackSigning.confirm")));

      return { signature: checked };
    }),
  });
});

export const layer = Layer.effect(BackSigning, make);
