import {
  EnvironmentId,
  FireDeliverInput,
  FireDeliveryId,
  FireDelivery,
  FireDeliveryTarget,
  FireError,
  FireReceiveResult,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  ThreadPlace,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const Attempt = Schema.Struct({
  id: FireDeliveryId,
  source: ThreadId,
  environmentId: EnvironmentId,
  to: FireDeliveryTarget,
  focus: Schema.optional(Schema.Struct({ start: NonNegativeInt, length: NonNegativeInt })),
  note: FireDeliverInput.fields.note,
  screenshots: FireDelivery.fields.screenshots,
  show: FireDeliverInput.fields.show,
  candidates: Schema.optional(Schema.Array(ThreadPlace)),
  at: IsoDateTime,
  replaces: Schema.optional(FireDeliveryId),
  incarnation: Schema.optional(Schema.String),
  protocol: Schema.optional(Schema.Literals(["fire", "quote", "text"])),
  received: Schema.optional(FireReceiveResult),
});
export type Attempt = typeof Attempt.Type;

const storageError = () =>
  new FireError({
    reason: "failed",
    detail: "Couldn't read or save a pending fired message.",
  });

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Attempt));
const encode = Schema.encodeEffect(Schema.fromJsonString(Attempt));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.sliding<void>(1);
  const ensure = yield* Effect.cached(
    sql`
    CREATE TABLE IF NOT EXISTS fire_delivery_outbox (
      delivery_id TEXT PRIMARY KEY NOT NULL,
      payload_json TEXT NOT NULL
    )
  `.pipe(Effect.asVoid, Effect.mapError(storageError)),
  );
  const waiting = Effect.gen(function* () {
    const present =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fire_delivery_outbox'`;
    if (!present.length) return [];
    const rows = yield* sql<{ delivery_id: string }>`SELECT delivery_id FROM fire_delivery_outbox`;
    return rows.map((row) => FireDeliveryId.make(row.delivery_id));
  }).pipe(Effect.mapError(storageError));
  const get = Effect.fn("FireOutbox.get")(function* (id: FireDeliveryId) {
    yield* ensure;
    const [row] = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM fire_delivery_outbox WHERE delivery_id = ${id}
    `;
    return row ? yield* decode(row.payload_json) : null;
  }, Effect.mapError(storageError));
  const moving = Effect.fn("FireOutbox.moving")(function* (deliveryId: FireDeliveryId) {
    yield* ensure;
    const [row] = yield* sql`
      SELECT 1 FROM fire_delivery_outbox
      WHERE json_extract(payload_json, '$.replaces') = ${deliveryId} LIMIT 1
    `;
    return row !== undefined;
  }, Effect.mapError(storageError));
  const save = Effect.fn("FireOutbox.save")(function* (attempt: Attempt) {
    yield* ensure;
    const json = yield* encode(attempt);
    yield* sql`
      INSERT INTO fire_delivery_outbox (delivery_id, payload_json) VALUES (${attempt.id}, ${json})
      ON CONFLICT(delivery_id) DO UPDATE SET payload_json = excluded.payload_json
    `;
  }, Effect.mapError(storageError));
  const remove = Effect.fn("FireOutbox.remove")(function* (id: FireDeliveryId) {
    yield* sql`DELETE FROM fire_delivery_outbox WHERE delivery_id = ${id}`;
  }, Effect.mapError(storageError));
  return {
    get,
    moving,
    save,
    remove,
    waiting,
    changes: PubSub.subscribe(changes),
    wake: PubSub.publish(changes, undefined),
  };
});
