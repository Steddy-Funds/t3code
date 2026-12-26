import {
  CommandId,
  messageStanding,
  IdentityError,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
  type RosterKey,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import {
  compareIsoInstants,
  inspectPublicKey,
  normalizeFingerprint,
} from "@t3tools/shared/signatureVerify";
import { sha256Hex } from "@t3tools/shared/signedText";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as SignatureCheck from "../identity/SignatureCheck.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as Overrides from "../identity/Overrides.ts";

const record = Effect.fn("AcceptedReplacement.record")(
  function* (message: OrchestrationV2ConversationMessage, recovering: boolean) {
    const { signature, text } = message;
    if (
      message.role !== "user" ||
      message.createdBy !== "user" ||
      signature?.verdict.is !== "valid" ||
      (signature.statement.kind !== "message" && signature.statement.kind !== "edit") ||
      !signature.statement.overrides ||
      signature.statement.id !== message.id ||
      signature.statement.to.threadId !== message.threadId
    )
      return;
    const roster = yield* IdentityRoster.IdentityRoster;
    const overrides = yield* Overrides.Overrides;
    if (
      messageStanding(
        message,
        yield* roster.current.pipe(Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT)),
      ) !== "person"
    )
      return;
    const { statement, armored } = signature;
    if (recovering && (yield* overrides.of(signature.statement.overrides))?.armored === armored)
      return;
    yield* overrides.record({ statement, armored, text });
  },
  Effect.catch((error) => Effect.logDebug("Replacement not recorded", { code: error.code })),
);

export const recordAccepted = Effect.fn("AcceptedReplacement.recordAccepted")(function* (result: {
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
}) {
  for (const { event } of result.storedEvents) {
    if (event.type === "message.updated" && event.payload.signature?.statement.overrides)
      yield* record(event.payload, false);
  }
});

export const bindRechecks = Effect.gen(function* () {
  const bridge = yield* SignatureCheck.SignatureAttachBridge;
  const orchestrator = yield* OrchestratorV2;
  const services = yield* Effect.context<IdentityRoster.IdentityRoster | Overrides.Overrides>();
  yield* bridge.bind(
    Effect.fn("AcceptedReplacement.attach")(
      function* (command) {
        const result = yield* orchestrator.dispatch(command);
        if (
          !result.storedEvents.length ||
          command.signature.verdict.is !== "valid" ||
          !command.signature.statement.overrides
        )
          return;
        const messages = yield* orchestrator
          .getMessagesById(command.threadId, [command.messageId])
          .pipe(Effect.option);
        const message = Option.isSome(messages) ? messages.value.get(command.messageId) : undefined;
        if (message?.signature?.armored === command.signature.armored)
          yield* record(message, false).pipe(Effect.provide(services));
      },
      Effect.mapError(
        (cause) =>
          new IdentityError({
            code: "storage_error",
            message: "Could not attach rechecked signature.",
            cause,
          }),
      ),
    ),
  );
});

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
export const recover = Effect.gen(function* () {
  const roster = yield* IdentityRoster.IdentityRoster;
  if (
    !(yield* roster.current.pipe(Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT))).keys
      .length
  )
    return;
  const sql = yield* SqlClient.SqlClient;
  let cursor = 0;
  while (true) {
    const rows = yield* sql<{ rowid: number; payload_json: string; armored: string }>`
      SELECT signed.rowid AS rowid, message.payload_json, signed.armored
      FROM signed_messages AS signed
      CROSS JOIN orchestration_v2_projection_messages AS message
      WHERE signed.rowid > ${cursor} AND signed.verdict_is = 'valid'
        AND json_valid(signed.statement_json)
        AND json_extract(signed.statement_json, '$.overrides') IS NOT NULL
        AND message.message_id = signed.message_id AND message.thread_id = signed.thread_id
      ORDER BY signed.rowid LIMIT 64`;
    for (const row of rows) {
      const message = yield* decodeMessage(row.payload_json).pipe(Effect.option);
      if (Option.isSome(message) && message.value.signature?.armored === row.armored)
        yield* record(message.value, true);
      cursor = row.rowid;
    }
    if (rows.length < 64) return;
    yield* Effect.yieldNow;
  }
}).pipe(
  Effect.catch((error) =>
    Effect.logWarning("Could not recover message replacements", { error: error._tag }),
  ),
);

export const recheckImported = Effect.fn("AcceptedReplacement.recheckImported")(function* (
  fingerprint: string,
  previous: "unknown_key" | "valid",
) {
  const normalized = normalizeFingerprint(fingerprint);
  if (!normalized) return 0;
  const roster = yield* IdentityRoster.IdentityRoster;
  const checker = yield* SignatureCheck.SignatureCheck;
  const orchestrator = yield* OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  const snapshot = yield* roster.current.pipe(
    Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT),
  );
  const key = snapshot.keys.find((entry) => entry.fingerprint === normalized);
  const ids = new Set([normalized]);
  if (previous === "unknown_key" && key) {
    const parsed = yield* Effect.tryPromise({
      try: () => inspectPublicKey(key.publicKey),
      catch: (cause) =>
        new IdentityError({
          code: "storage_error",
          message: "Could not read roster key.",
          cause,
        }),
    }).pipe(Effect.orElseSucceed(() => null));
    if (parsed) {
      for (const id of [parsed.keyId, ...parsed.signingFingerprints, ...parsed.signingKeyIds]) {
        ids.add(id);
      }
    }
  }
  const rows = yield* sql<{ readonly payload_json: string }>`
    SELECT m.payload_json
    FROM orchestration_v2_projection_messages AS m
    WHERE json_valid(m.payload_json)
      AND json_extract(m.payload_json, '$.signature.verdict.is') = ${previous}
      AND json_extract(m.payload_json, '$.signature.fingerprint') IN ${sql.in([...ids])}
      AND NOT EXISTS (
        SELECT 1 FROM signed_messages AS s
        WHERE s.thread_id = m.thread_id AND s.message_id = m.message_id
      )
  `;
  let count = 0;
  for (const row of rows) {
    const decoded = yield* decodeMessage(row.payload_json).pipe(Effect.option);
    if (Option.isNone(decoded)) continue;
    const message = decoded.value;
    const sig = message.signature;
    if (!sig || sig.verdict.is !== previous) continue;
    if (
      previous === "valid" &&
      key &&
      (!key.removedAt || compareIsoInstants(sig.checkedAt, key.removedAt) < 0)
    ) {
      continue;
    }
    const verified = yield* checker
      .check({ statement: sig.statement, armored: sig.armored }, message.text, {
        checkReplay: false,
      })
      .pipe(Effect.option);
    if (Option.isNone(verified) || verified.value.verdict.is === previous) continue;
    const result = yield* orchestrator
      .dispatch({
        type: "message.signature.attach",
        commandId: CommandId.make(
          `import-sig-attach:${sha256Hex(stableStringify([message.threadId, message.id, sig.checkedAt, previous, sig.armored, verified.value.verdict]))}`,
        ),
        threadId: message.threadId,
        messageId: message.id,
        expectedSignature: {
          statement: sig.statement,
          armored: sig.armored,
          text: message.text,
          verdict: { is: previous },
        },
        signature: verified.value,
      })
      .pipe(Effect.option);
    if (Option.isSome(result) && result.value.storedEvents.length > 0) {
      count++;
      if (verified.value.verdict.is === "valid" && verified.value.statement.overrides) {
        yield* record({ ...message, signature: verified.value }, false);
      }
    }
  }
  return count;
});

export const watchImported = Effect.gen(function* () {
  const roster = yield* IdentityRoster.IdentityRoster;
  const services = yield* Effect.context<
    | IdentityRoster.IdentityRoster
    | SignatureCheck.SignatureCheck
    | OrchestratorV2
    | SqlClient.SqlClient
    | Overrides.Overrides
  >();
  let previous = new Map<string, RosterKey>();
  yield* roster.changes.pipe(
    Stream.runForEach(
      Effect.fn("AcceptedReplacement.onRoster")(function* (snapshot) {
        const next = new Map(snapshot.keys.map((entry) => [entry.fingerprint, entry]));
        for (const [fp, key] of next) {
          const before = previous.get(fp);
          if (!before || before.removedAt !== key.removedAt || before.publicKey !== key.publicKey) {
            yield* recheckImported(fp, "unknown_key").pipe(Effect.provide(services), Effect.ignore);
            if (key.removedAt) {
              yield* recheckImported(fp, "valid").pipe(Effect.provide(services), Effect.ignore);
            }
          }
        }
        for (const fp of previous.keys()) {
          if (!next.has(fp)) {
            yield* recheckImported(fp, "valid").pipe(Effect.provide(services), Effect.ignore);
          }
        }
        previous = next;
      }),
    ),
    Effect.ignore({ log: true }),
    Effect.forkScoped,
  );
});
