import {
  CommandId,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  IdentityError,
  IsoDateTime,
  MessageId,
  type MessageSignature,
  type OrchestrationV2InternalCommand,
  Sha256Hex,
  SignatureVerdict,
  SignedFileRef,
  type SignedMessageSubmission,
  SignedStatement,
  ThreadId,
} from "@t3tools/contracts";
import { sha256Hex } from "@t3tools/shared/signedText";
import { stableStringify } from "@t3tools/shared/relaySigning";
import {
  compareIsoInstants,
  inspectPublicKey,
  normalizeFingerprint,
  verifyMessageSignature,
} from "@t3tools/shared/signatureVerify";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as IdentityRoster from "./IdentityRoster.ts";

export interface SignatureCheckContext {
  readonly expectedTo?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  };
  readonly expectedMessageId?: MessageId;
  readonly files?: ReadonlyArray<SignedFileRef>;
  readonly contextSha256?: Sha256Hex | undefined;
  readonly hasContextExpectation?: boolean;
  readonly previousDate?: IsoDateTime;
  readonly sentAt?: IsoDateTime;
  readonly checkReplay?: boolean;
  readonly pendingAdmission?: boolean;
}

export type MessageSignatureAttachCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "message.signature.attach" }
>;

class SignatureAttachDispatcher extends Context.Service<
  SignatureAttachDispatcher,
  {
    readonly attach: (command: MessageSignatureAttachCommand) => Effect.Effect<void, IdentityError>;
  }
>()("t3/identity/SignatureCheck/SignatureAttachDispatcher") {}

export class SignatureAttachBridge extends Context.Service<
  SignatureAttachBridge,
  {
    readonly bind: (
      attach: (command: MessageSignatureAttachCommand) => Effect.Effect<void, IdentityError>,
    ) => Effect.Effect<void>;
  }
>()("t3/identity/SignatureCheck/SignatureAttachBridge") {}

export const layerAttachBridge = Layer.effectContext(
  Effect.gen(function* () {
    const handlerRef = yield* Ref.make<
      ((command: MessageSignatureAttachCommand) => Effect.Effect<void, IdentityError>) | null
    >(null);

    const dispatcher = SignatureAttachDispatcher.of({
      attach: Effect.fn("SignatureAttachDispatcher.attach")(function* (command) {
        const handler = yield* Ref.get(handlerRef);
        if (handler === null)
          return yield* new IdentityError({
            code: "not_available",
            message: "Signature attachment is not bound.",
          });
        yield* handler(command);
      }),
    });

    const bridge = SignatureAttachBridge.of({
      bind: Effect.fn("SignatureAttachBridge.bind")(function* (attach) {
        yield* Ref.set(handlerRef, attach);
      }),
    });

    return Context.make(SignatureAttachDispatcher, dispatcher).pipe(
      Context.add(SignatureAttachBridge, bridge),
    );
  }),
);

const StoredCheckContext = Schema.Struct({
  expectedTo: Schema.optional(
    Schema.Struct({
      environmentId: EnvironmentId,
      threadId: ThreadId,
    }),
  ),
  expectedMessageId: Schema.optional(MessageId),
  files: Schema.optional(Schema.Array(SignedFileRef)),
  contextSha256: Schema.optional(Sha256Hex),
  hasContextExpectation: Schema.optional(Schema.Boolean),
  previousDate: Schema.optional(IsoDateTime),
  sentAt: Schema.optional(IsoDateTime),
});
type StoredCheckContext = typeof StoredCheckContext.Type;

const encodeStatement = Schema.encodeEffect(Schema.fromJsonString(SignedStatement));
const decodeStatement = Schema.decodeUnknownEffect(Schema.fromJsonString(SignedStatement));
const encodeVerdict = Schema.encodeEffect(Schema.fromJsonString(SignatureVerdict));
const encodeStoredContext = Schema.encodeEffect(Schema.fromJsonString(StoredCheckContext));
const decodeStoredContext = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredCheckContext));

interface SignedMessageRow {
  readonly signature_hash: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly message_id: string;
  readonly fingerprint: string;
  readonly statement_json: string;
  readonly armored: string;
  readonly text: string;
  readonly context_json: string | null;
  readonly verdict_is: string;
  readonly verdict_json: string;
  readonly checked_at: string;
  readonly verified_at: string | null;
}

const toStorageError = (message: string) => (cause: unknown) =>
  new IdentityError({
    code: "storage_error",
    message,
    cause,
  });

export class SignatureCheck extends Context.Service<
  SignatureCheck,
  {
    readonly check: (
      signature: SignedMessageSubmission,
      text: string,
      context?: SignatureCheckContext,
    ) => Effect.Effect<MessageSignature, IdentityError>;
    readonly recheckUnknown: (fingerprint: string) => Effect.Effect<number, IdentityError>;
    readonly recheckRemoved: (fingerprint: string) => Effect.Effect<number, IdentityError>;
  }
>()("t3/identity/SignatureCheck") {}

function toStoredContext(context?: SignatureCheckContext): StoredCheckContext | null {
  if (context === undefined) return null;
  const stored: {
    expectedTo?: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    expectedMessageId?: MessageId;
    files?: ReadonlyArray<SignedFileRef>;
    contextSha256?: Sha256Hex;
    hasContextExpectation?: boolean;
    previousDate?: IsoDateTime;
    sentAt?: IsoDateTime;
  } = {};
  if (context.expectedTo !== undefined) stored.expectedTo = context.expectedTo;
  if (context.expectedMessageId !== undefined) stored.expectedMessageId = context.expectedMessageId;
  if (context.files !== undefined) stored.files = context.files;
  if (context.hasContextExpectation || "contextSha256" in context)
    stored.hasContextExpectation = true;
  if (context.contextSha256 !== undefined) stored.contextSha256 = context.contextSha256;
  if (context.previousDate !== undefined) stored.previousDate = context.previousDate;
  if (context.sentAt !== undefined) stored.sentAt = context.sentAt;
  return Object.keys(stored).length > 0 ? stored : null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const identityRoster = yield* IdentityRoster.IdentityRoster;
  const dispatcher = yield* SignatureAttachDispatcher;
  const recheckLock = yield* Semaphore.make(1);

  yield* sql`
    CREATE TABLE IF NOT EXISTS signed_messages (
      signature_hash TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      statement_json TEXT NOT NULL,
      armored TEXT NOT NULL,
      text TEXT NOT NULL,
      context_json TEXT,
      verdict_is TEXT NOT NULL,
      verdict_json TEXT NOT NULL,
      checked_at TEXT NOT NULL,
      verified_at TEXT,
      PRIMARY KEY (signature_hash, environment_id, thread_id, message_id)
    )
  `.pipe(Effect.mapError(toStorageError("Could not initialize signed_messages table.")));

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS signed_messages_verified_signature
    ON signed_messages (signature_hash) WHERE verified_at IS NOT NULL
  `.pipe(Effect.mapError(toStorageError("Could not initialize verified signature index.")));

  yield* sql`
    CREATE INDEX IF NOT EXISTS signed_messages_fingerprint_verdict
    ON signed_messages (fingerprint, verdict_is)
  `.pipe(Effect.mapError(toStorageError("Could not initialize signed_messages index.")));

  const readBySignatureHash = (signatureHash: string) =>
    sql<SignedMessageRow>`
      SELECT *
      FROM signed_messages
      WHERE signature_hash = ${signatureHash}
      ORDER BY verified_at IS NOT NULL DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(toStorageError("Could not read signed_messages row.")),
    );

  const verifyOptionsFromContext = (
    context: SignatureCheckContext | StoredCheckContext | undefined,
    checkedAt: IsoDateTime,
    priorValidCheckedAt?: IsoDateTime,
  ) => ({
    ...(context?.expectedTo !== undefined ? { expectedTo: context.expectedTo } : {}),
    ...(context?.expectedMessageId !== undefined
      ? { expectedMessageId: context.expectedMessageId }
      : {}),
    ...(context?.files !== undefined ? { files: context.files } : {}),
    hasContextExpectation:
      context?.hasContextExpectation === true ||
      (context !== undefined && "contextSha256" in context),
    ...(context?.contextSha256 !== undefined ? { contextSha256: context.contextSha256 } : {}),
    ...(context?.previousDate !== undefined ? { previousDate: context.previousDate } : {}),
    ...(context?.sentAt !== undefined ? { sentAt: context.sentAt } : {}),
    checkedAt,
    ...(priorValidCheckedAt !== undefined ? { priorValidCheckedAt } : {}),
  });

  const check: SignatureCheck["Service"]["check"] = Effect.fn("SignatureCheck.check")(
    function* (signature, text, context) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const roster = yield* identityRoster.current.pipe(
        Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT),
      );
      const ownerEnvId = context?.expectedTo?.environmentId ?? signature.statement.to.environmentId;
      const ownerThreadId = context?.expectedTo?.threadId ?? signature.statement.to.threadId;
      const claimMessageId = context?.expectedMessageId ?? signature.statement.id;

      let verified = yield* Effect.tryPromise({
        try: () =>
          verifyMessageSignature(
            signature,
            text,
            roster,
            verifyOptionsFromContext(context, checkedAt),
          ),
        catch: (cause) =>
          new IdentityError({
            code: "verification_failed",
            message: "Could not verify message signature.",
            cause,
          }),
      });

      if (
        verified.verdict.is === "bad" &&
        verified.verdict.why === "key_removed" &&
        verified.signatureHash !== null
      ) {
        const existing = yield* readBySignatureHash(verified.signatureHash);
        if (
          existing !== null &&
          existing.verified_at !== null &&
          existing.environment_id === ownerEnvId &&
          existing.thread_id === ownerThreadId &&
          existing.message_id === claimMessageId &&
          verified.signerKey?.removedAt !== undefined &&
          compareIsoInstants(existing.verified_at, verified.signerKey.removedAt) < 0
        ) {
          const prior = existing.verified_at;
          verified = yield* Effect.tryPromise({
            try: () =>
              verifyMessageSignature(
                signature,
                text,
                roster,
                verifyOptionsFromContext(context, checkedAt, prior),
              ),
            catch: (cause) =>
              new IdentityError({
                code: "verification_failed",
                message: "Could not re-verify message signature against prior check time.",
                cause,
              }),
          });
        }
      }

      if (
        context?.checkReplay !== false &&
        verified.verdict.is === "bad" &&
        verified.verdict.why === "wrong_address" &&
        verified.signatureHash !== null
      ) {
        const existing = yield* readBySignatureHash(verified.signatureHash);
        if (
          existing !== null &&
          (existing.environment_id !== ownerEnvId ||
            existing.thread_id !== ownerThreadId ||
            existing.message_id !== claimMessageId)
        ) {
          return {
            statement: signature.statement,
            armored: signature.armored,
            fingerprint: verified.fingerprint,
            checkedAt: verified.checkedAt,
            verdict: { is: "bad", why: "reused" },
          };
        }
      }

      if (
        context?.checkReplay !== false &&
        verified.signatureHash !== null &&
        (verified.verdict.is === "valid" || verified.verdict.is === "unknown_key")
      ) {
        const statementJson = yield* encodeStatement(signature.statement).pipe(
          Effect.mapError(toStorageError("Could not encode signed statement.")),
        );
        const verdictJson = yield* encodeVerdict(verified.verdict).pipe(
          Effect.mapError(toStorageError("Could not encode signature verdict.")),
        );
        const storedCtx = toStoredContext(context);
        const contextJson =
          storedCtx === null
            ? null
            : yield* encodeStoredContext(storedCtx).pipe(
                Effect.mapError(toStorageError("Could not encode signature check context.")),
              );

        const claimed = yield* sql`
          INSERT INTO signed_messages (
            signature_hash, environment_id, thread_id, message_id, fingerprint,
            statement_json, armored, text, context_json, verdict_is, verdict_json, checked_at, verified_at
          ) VALUES (
            ${verified.signatureHash}, ${ownerEnvId}, ${ownerThreadId}, ${claimMessageId},
            ${verified.fingerprint}, ${statementJson}, ${signature.armored}, ${text},
            ${contextJson}, ${verified.verdict.is}, ${verdictJson}, ${verified.checkedAt},
            ${verified.verdict.is === "valid" ? verified.checkedAt : null}
          )
          ON CONFLICT (signature_hash, environment_id, thread_id, message_id) DO UPDATE SET
            statement_json = excluded.statement_json, armored = excluded.armored, text = excluded.text,
            context_json = excluded.context_json, fingerprint = excluded.fingerprint,
            checked_at = excluded.checked_at, verified_at = excluded.verified_at,
            verdict_is = CASE WHEN verdict_is = 'unknown_key' AND ${context?.pendingAdmission ? 0 : 1}
              THEN verdict_is ELSE excluded.verdict_is END,
            verdict_json = CASE WHEN verdict_is = 'unknown_key' AND ${context?.pendingAdmission ? 0 : 1}
              THEN verdict_json ELSE excluded.verdict_json END
          WHERE verified_at IS NULL
          ON CONFLICT DO NOTHING
          RETURNING signature_hash
        `.pipe(Effect.mapError(toStorageError("Could not record signed message claim.")));

        if (claimed.length === 0) {
          const existing = yield* readBySignatureHash(verified.signatureHash);
          if (
            existing === null ||
            existing.environment_id !== ownerEnvId ||
            existing.thread_id !== ownerThreadId ||
            existing.message_id !== claimMessageId
          ) {
            return {
              statement: signature.statement,
              armored: signature.armored,
              fingerprint: verified.fingerprint,
              checkedAt: verified.checkedAt,
              verdict: { is: "bad", why: "reused" },
            };
          }
        }
        if (verified.verdict.is === "unknown_key") {
          const latest = yield* identityRoster.current.pipe(
            Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT),
          );
          if (latest !== roster) return yield* check(signature, text, context);
        }
      }

      return {
        statement: signature.statement,
        armored: signature.armored,
        fingerprint: verified.fingerprint,
        checkedAt: verified.checkedAt,
        verdict: verified.verdict,
      };
    },
  );

  const recheck = Effect.fn("SignatureCheck.recheck")(function* (
    fingerprint: string,
    previous: "unknown_key" | "valid",
  ) {
    const normalized = normalizeFingerprint(fingerprint);
    if (!normalized) return 0;
    const roster = yield* identityRoster.current;
    const key = roster.keys.find((k) => k.fingerprint === normalized);
    const ids = new Set([normalized]);
    if (previous === "unknown_key" && key) {
      const parsed = yield* Effect.tryPromise({
        try: () => inspectPublicKey(key.publicKey),
        catch: toStorageError("Could not read roster key."),
      });
      if (parsed)
        for (const id of [parsed.keyId, ...parsed.signingFingerprints, ...parsed.signingKeyIds])
          ids.add(id);
    }
    const rows =
      yield* sql<SignedMessageRow>`SELECT * FROM signed_messages WHERE verdict_is=${previous} AND fingerprint IN ${sql.in([...ids])}`.pipe(
        Effect.mapError(toStorageError("Could not load signatures to recheck.")),
      );
    let count = 0;
    let failure: IdentityError | undefined;
    for (const row of rows) {
      if (
        previous === "valid" &&
        key &&
        (!key.removedAt || compareIsoInstants(row.verified_at ?? row.checked_at, key.removedAt) < 0)
      )
        continue;
      const result = yield* Effect.gen(function* () {
        const statement = yield* decodeStatement(row.statement_json).pipe(
          Effect.mapError(toStorageError("Could not decode stored statement.")),
        );
        const context =
          row.context_json === null
            ? undefined
            : yield* decodeStoredContext(row.context_json).pipe(
                Effect.mapError(toStorageError("Could not decode stored context.")),
              );
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const verified = yield* Effect.tryPromise({
          try: () =>
            verifyMessageSignature(
              { statement, armored: row.armored },
              row.text,
              roster,
              verifyOptionsFromContext(context, checkedAt, row.verified_at ?? undefined),
            ),
          catch: toStorageError("Could not recheck signature."),
        });
        if (verified.verdict.is === previous) return false;
        const verdictJson = yield* encodeVerdict(verified.verdict).pipe(
          Effect.mapError(toStorageError("Could not encode verdict.")),
        );
        yield* dispatcher.attach({
          type: "message.signature.attach",
          commandId: CommandId.make(
            `sig-attach:${sha256Hex(stableStringify([row.signature_hash, row.environment_id, row.thread_id, row.message_id, row.checked_at, previous, row.statement_json, row.context_json, row.text, verdictJson]))}`,
          ),
          threadId: ThreadId.make(row.thread_id),
          messageId: MessageId.make(row.message_id),
          expectedSignature: {
            statement,
            armored: row.armored,
            text: row.text,
            verdict: { is: previous },
          },
          signature: {
            statement,
            armored: row.armored,
            ...(statement.kind === "mail-reply" ? { signedText: row.text } : {}),
            checkedAt,
            fingerprint: verified.fingerprint,
            verdict: verified.verdict,
          },
        });
        yield* sql`UPDATE signed_messages
          SET fingerprint=${verified.fingerprint},verdict_is=${verified.verdict.is},verdict_json=${verdictJson},checked_at=${checkedAt},
              verified_at=${verified.verdict.is === "valid" ? (row.verified_at ?? checkedAt) : null}
          WHERE signature_hash=${row.signature_hash} AND environment_id=${row.environment_id}
            AND thread_id=${row.thread_id} AND message_id=${row.message_id}
            AND verdict_is=${previous} AND checked_at=${row.checked_at} AND statement_json=${row.statement_json}
            AND text=${row.text} AND context_json IS ${row.context_json}`.pipe(
          Effect.mapError(toStorageError("Could not save rechecked verdict.")),
        );
        return true;
      }).pipe(Effect.result);
      if (Result.isFailure(result)) {
        yield* Effect.logWarning("Signature recheck failed.", {
          signatureHash: row.signature_hash,
          code: result.failure.code,
        });
        failure = result.failure;
      } else if (result.success) count++;
    }
    if (failure) return yield* failure;
    return count;
  }, recheckLock.withPermits(1));
  return SignatureCheck.of({
    check,
    recheckUnknown: Effect.fn("SignatureCheck.recheckUnknown")((fp) => recheck(fp, "unknown_key")),
    recheckRemoved: Effect.fn("SignatureCheck.recheckRemoved")((fp) => recheck(fp, "valid")),
  });
});
export const layer = Layer.effect(SignatureCheck, make);
