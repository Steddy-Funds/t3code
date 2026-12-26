import {
  messageStanding,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as Overrides from "../identity/Overrides.ts";

const record = Effect.fn("AcceptedReplacement.record")(
  function* (message: OrchestrationV2ConversationMessage, recovering: boolean) {
    const { signature, text } = message;
    if (
      message.role !== "user" ||
      message.createdBy !== "user" ||
      signature?.verdict.is !== "valid" ||
      signature.statement.kind !== "message" ||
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
