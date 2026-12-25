import {
  CommandId,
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
import * as Option from "effect/Option";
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
  readonly contextSha256?: Sha256Hex;
  readonly previousDate?: IsoDateTime;
  readonly sentAt?: IsoDateTime;
  readonly checkReplay?: boolean;
  readonly allowReuseForMessageId?: MessageId;
}

export type MessageSignatureAttachCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "message.signature.attach" }
>;

export class SignatureAttachDispatcher extends Context.Service<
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
        if (handler !== null) {
          yield* handler(command);
        }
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
    readonly recheckRemoved?: (fingerprint: string) => Effect.Effect<number, IdentityError>;
  }
>()("t3/identity/SignatureCheck") {}

function toStoredContext(context?: SignatureCheckContext): StoredCheckContext | null {
  if (context === undefined) return null;
  const stored: {
    expectedTo?: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    expectedMessageId?: MessageId;
    files?: ReadonlyArray<SignedFileRef>;
    contextSha256?: Sha256Hex;
    previousDate?: IsoDateTime;
    sentAt?: IsoDateTime;
  } = {};
  if (context.expectedTo !== undefined) stored.expectedTo = context.expectedTo;
  if (context.expectedMessageId !== undefined) stored.expectedMessageId = context.expectedMessageId;
  if (context.files !== undefined) stored.files = context.files;
  if (context.contextSha256 !== undefined) stored.contextSha256 = context.contextSha256;
  if (context.previousDate !== undefined) stored.previousDate = context.previousDate;
  if (context.sentAt !== undefined) stored.sentAt = context.sentAt;
  return Object.keys(stored).length > 0 ? stored : null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const identityRoster = yield* IdentityRoster.IdentityRoster;
  const dispatcherOption = yield* Effect.serviceOption(SignatureAttachDispatcher);
  const recheckLock = yield* Semaphore.make(1);

  yield* sql`
    CREATE TABLE IF NOT EXISTS signed_messages (
      signature_hash TEXT PRIMARY KEY,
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
      checked_at TEXT NOT NULL
    )
  `.pipe(Effect.mapError(toStorageError("Could not initialize signed_messages table.")));

  yield* sql`
    CREATE INDEX IF NOT EXISTS signed_messages_fingerprint_verdict
    ON signed_messages (fingerprint, verdict_is)
  `.pipe(Effect.mapError(toStorageError("Could not initialize signed_messages index.")));

  const readBySignatureHash = (signatureHash: string) =>
    sql<SignedMessageRow>`
      SELECT
        signature_hash, environment_id, thread_id, message_id, fingerprint,
        statement_json, armored, text, context_json, verdict_is, verdict_json, checked_at
      FROM signed_messages
      WHERE signature_hash = ${signatureHash}
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(toStorageError("Could not read signed_messages row.")),
    );

  const dispatchAttach = (
    row: {
      readonly signature_hash: string;
      readonly thread_id: string;
      readonly message_id: string;
    },
    signature: MessageSignature,
  ) =>
    Option.match(dispatcherOption, {
      onNone: () => Effect.void,
      onSome: (dispatcher) =>
        dispatcher
          .attach({
            type: "message.signature.attach",
            commandId: CommandId.make(`sig-attach:${row.signature_hash}:${signature.checkedAt}`),
            threadId: ThreadId.make(row.thread_id),
            messageId: MessageId.make(row.message_id),
            signature,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not attach rechecked signature to message.", {
                threadId: row.thread_id,
                messageId: row.message_id,
                cause,
              }),
            ),
          ),
    });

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
    ...(context?.contextSha256 !== undefined
      ? { hasContextExpectation: true, contextSha256: context.contextSha256 }
      : {}),
    ...(context?.previousDate !== undefined ? { previousDate: context.previousDate } : {}),
    ...(context?.sentAt !== undefined ? { sentAt: context.sentAt } : {}),
    checkedAt,
    ...(priorValidCheckedAt !== undefined ? { priorValidCheckedAt } : {}),
  });

  const check: SignatureCheck["Service"]["check"] = Effect.fn("SignatureCheck.check")(
    function* (signature, text, context) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const roster = yield* identityRoster.current;
      const ownerEnvId = context?.expectedTo?.environmentId ?? signature.statement.to.environmentId;
      const ownerThreadId = context?.expectedTo?.threadId ?? signature.statement.to.threadId;
      const claimMessageId =
        context?.allowReuseForMessageId ?? context?.expectedMessageId ?? signature.statement.id;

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
          existing.verdict_is === "valid" &&
          existing.environment_id === ownerEnvId &&
          existing.thread_id === ownerThreadId &&
          existing.message_id === claimMessageId &&
          verified.signerKey?.removedAt !== undefined &&
          compareIsoInstants(existing.checked_at, verified.signerKey.removedAt) < 0
        ) {
          verified = yield* Effect.tryPromise({
            try: () =>
              verifyMessageSignature(
                signature,
                text,
                roster,
                verifyOptionsFromContext(context, checkedAt, existing.checked_at),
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
        verified.signatureHash !== null &&
        (context?.expectedTo === undefined ||
          (signature.statement.to.environmentId === context.expectedTo.environmentId &&
            signature.statement.to.threadId === context.expectedTo.threadId))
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

        const claimed = yield* sql<{ readonly signature_hash: string }>`
        INSERT INTO signed_messages (
          signature_hash, environment_id, thread_id, message_id, fingerprint,
          statement_json, armored, text, context_json, verdict_is, verdict_json, checked_at
        ) VALUES (
          ${verified.signatureHash}, ${ownerEnvId}, ${ownerThreadId}, ${claimMessageId},
          ${verified.fingerprint}, ${statementJson}, ${signature.armored}, ${text},
          ${contextJson}, ${verified.verdict.is}, ${verdictJson}, ${verified.checkedAt}
        )
        ON CONFLICT (signature_hash) DO NOTHING
        RETURNING signature_hash
      `.pipe(Effect.mapError(toStorageError("Could not record signed message claim.")));

        if (claimed.length === 0) {
          const existing = yield* readBySignatureHash(verified.signatureHash);
          const sameOwner =
            existing !== null &&
            existing.environment_id === ownerEnvId &&
            existing.thread_id === ownerThreadId &&
            existing.message_id === claimMessageId;

          if (!sameOwner) {
            return {
              statement: signature.statement,
              armored: signature.armored,
              fingerprint: verified.fingerprint,
              checkedAt: verified.checkedAt,
              verdict: { is: "bad", why: "reused" },
            };
          }

          if (existing.verdict_is === "unknown_key" && verified.verdict.is === "valid") {
            yield* sql`
            UPDATE signed_messages
            SET fingerprint = ${verified.fingerprint},
                verdict_is = ${verified.verdict.is},
                verdict_json = ${verdictJson},
                checked_at = ${verified.checkedAt}
            WHERE signature_hash = ${verified.signatureHash}
          `.pipe(Effect.mapError(toStorageError("Could not update signed message verdict.")));
          }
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

  const recheckUnknown: SignatureCheck["Service"]["recheckUnknown"] = Effect.fn(
    "SignatureCheck.recheckUnknown",
  )(function* (fingerprint) {
    return yield* recheckLock.withPermits(1)(
      Effect.gen(function* () {
        const normalized = normalizeFingerprint(fingerprint);
        if (normalized.length === 0) return 0;

        const roster = yield* identityRoster.current;
        const matchIds = new Set<string>([normalized]);
        const rosterKey = roster.keys.find(
          (candidate) => normalizeFingerprint(candidate.fingerprint) === normalized,
        );
        if (rosterKey !== undefined) {
          const parsed = yield* Effect.tryPromise({
            try: () => inspectPublicKey(rosterKey.publicKey),
            catch: (cause) =>
              new IdentityError({
                code: "verification_failed",
                message: "Could not inspect roster key for recheck.",
                cause,
              }),
          });
          if (parsed !== null) {
            matchIds.add(parsed.fingerprint);
            matchIds.add(parsed.keyId);
            for (const fp of parsed.signingFingerprints) matchIds.add(fp);
            for (const keyId of parsed.signingKeyIds) matchIds.add(keyId);
          }
        }

        const unknownRows = yield* sql<SignedMessageRow>`
          SELECT
            signature_hash, environment_id, thread_id, message_id, fingerprint,
            statement_json, armored, text, context_json, verdict_is, verdict_json, checked_at
          FROM signed_messages
          WHERE verdict_is = 'unknown_key'
        `.pipe(Effect.mapError(toStorageError("Could not read unknown signed messages.")));

        const matchingRows = unknownRows.filter((row) =>
          matchIds.has(normalizeFingerprint(row.fingerprint)),
        );
        if (matchingRows.length === 0) return 0;

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        let updated = 0;

        for (const row of matchingRows) {
          const statement = yield* decodeStatement(row.statement_json).pipe(
            Effect.mapError(toStorageError("Could not decode stored signed statement.")),
          );
          const storedCtx =
            row.context_json === null
              ? undefined
              : yield* decodeStoredContext(row.context_json).pipe(
                  Effect.mapError(toStorageError("Could not decode stored check context.")),
                );

          const verified = yield* Effect.tryPromise({
            try: () =>
              verifyMessageSignature(
                { statement, armored: row.armored },
                row.text,
                roster,
                verifyOptionsFromContext(storedCtx, nowIso),
              ),
            catch: (cause) =>
              new IdentityError({
                code: "verification_failed",
                message: "Could not re-verify stored unknown message.",
                cause,
              }),
          });

          if (verified.verdict.is === "unknown_key") continue;

          const verdictJson = yield* encodeVerdict(verified.verdict).pipe(
            Effect.mapError(toStorageError("Could not encode rechecked verdict.")),
          );
          yield* sql`
            UPDATE signed_messages
            SET fingerprint = ${verified.fingerprint},
                verdict_is = ${verified.verdict.is},
                verdict_json = ${verdictJson},
                checked_at = ${verified.checkedAt}
            WHERE signature_hash = ${row.signature_hash}
          `.pipe(Effect.mapError(toStorageError("Could not persist rechecked verdict.")));

          const messageSignature: MessageSignature = {
            statement,
            armored: row.armored,
            fingerprint: verified.fingerprint,
            checkedAt: verified.checkedAt,
            verdict: verified.verdict,
          };
          yield* dispatchAttach(row, messageSignature);
          updated += 1;
        }

        return updated;
      }),
    );
  });

  const recheckRemoved: NonNullable<SignatureCheck["Service"]["recheckRemoved"]> = Effect.fn(
    "SignatureCheck.recheckRemoved",
  )(function* (fingerprint) {
    return yield* recheckLock.withPermits(1)(
      Effect.gen(function* () {
        const normalized = normalizeFingerprint(fingerprint);
        if (normalized.length === 0) return 0;

        const roster = yield* identityRoster.current;
        const rosterKey = roster.keys.find(
          (candidate) => normalizeFingerprint(candidate.fingerprint) === normalized,
        );

        const rows = yield* sql<SignedMessageRow>`
          SELECT
            signature_hash, environment_id, thread_id, message_id, fingerprint,
            statement_json, armored, text, context_json, verdict_is, verdict_json, checked_at
          FROM signed_messages
          WHERE fingerprint = ${normalized} AND verdict_is = 'valid'
        `.pipe(
          Effect.mapError(toStorageError("Could not read signed messages for removal recheck.")),
        );

        if (rows.length === 0) return 0;

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        let updated = 0;

        for (const row of rows) {
          if (
            rosterKey !== undefined &&
            (rosterKey.removedAt === undefined ||
              compareIsoInstants(row.checked_at, rosterKey.removedAt) < 0)
          ) {
            continue;
          }

          const statement = yield* decodeStatement(row.statement_json).pipe(
            Effect.mapError(toStorageError("Could not decode stored signed statement.")),
          );
          const storedCtx =
            row.context_json === null
              ? undefined
              : yield* decodeStoredContext(row.context_json).pipe(
                  Effect.mapError(toStorageError("Could not decode stored check context.")),
                );

          const verified = yield* Effect.tryPromise({
            try: () =>
              verifyMessageSignature(
                { statement, armored: row.armored },
                row.text,
                roster,
                verifyOptionsFromContext(storedCtx, nowIso),
              ),
            catch: (cause) =>
              new IdentityError({
                code: "verification_failed",
                message: "Could not re-verify stored message after key removal.",
                cause,
              }),
          });

          if (verified.verdict.is === "valid") continue;

          const verdictJson = yield* encodeVerdict(verified.verdict).pipe(
            Effect.mapError(toStorageError("Could not encode rechecked verdict.")),
          );
          yield* sql`
            UPDATE signed_messages
            SET fingerprint = ${verified.fingerprint},
                verdict_is = ${verified.verdict.is},
                verdict_json = ${verdictJson},
                checked_at = ${verified.checkedAt}
            WHERE signature_hash = ${row.signature_hash}
          `.pipe(Effect.mapError(toStorageError("Could not persist removal recheck verdict.")));

          const messageSignature: MessageSignature = {
            statement,
            armored: row.armored,
            fingerprint: verified.fingerprint,
            checkedAt: verified.checkedAt,
            verdict: verified.verdict,
          };
          yield* dispatchAttach(row, messageSignature);
          updated += 1;
        }

        return updated;
      }),
    );
  });

  return SignatureCheck.of({
    check,
    recheckUnknown,
    recheckRemoved,
  });
});

export const layer = Layer.effect(SignatureCheck, make);
