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

const FocusRange = Schema.Struct({ start: NonNegativeInt, length: NonNegativeInt });

const Attempt = Schema.Struct({
  id: FireDeliveryId,
  source: ThreadId,
  environmentId: EnvironmentId,
  to: FireDeliveryTarget,
  focus: Schema.optional(FocusRange),
  note: FireDeliverInput.fields.note,
  screenshots: FireDelivery.fields.screenshots,
  show: FireDeliverInput.fields.show,
  candidates: Schema.optional(Schema.Array(ThreadPlace)),
  at: IsoDateTime,
  replaces: Schema.optional(FireDeliveryId),
  retirePrevious: Schema.optional(Schema.Boolean),
  dropHeld: Schema.optional(FireDeliveryId),
  incarnation: Schema.optional(Schema.String),
  protocol: Schema.optional(Schema.Literals(["fire", "quote", "text"])),
  received: Schema.optional(FireReceiveResult),
});
export type Attempt = typeof Attempt.Type;

export const FollowAttempt = Schema.Struct({
  id: FireDeliveryId,
  source: ThreadId,
  followThreadId: ThreadId,
  focus: Schema.optional(FocusRange),
  note: FireDeliverInput.fields.note,
  screenshots: FireDelivery.fields.screenshots,
  show: FireDeliverInput.fields.show,
  at: IsoDateTime,
  heldRecorded: Schema.optional(Schema.Boolean),
});
export type FollowAttempt = typeof FollowAttempt.Type;

const storageError = () =>
  new FireError({
    reason: "failed",
    detail: "Couldn't read or save a pending fired message.",
  });

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Attempt));
const encode = Schema.encodeEffect(Schema.fromJsonString(Attempt));
const decodeFollow = Schema.decodeUnknownEffect(Schema.fromJsonString(FollowAttempt));
const encodeFollow = Schema.encodeEffect(Schema.fromJsonString(FollowAttempt));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.sliding<void>(1);
  const followChanges = yield* PubSub.sliding<void>(1);
  const ensure = yield* Effect.cached(
    sql`
    CREATE TABLE IF NOT EXISTS fire_delivery_outbox (
      delivery_id TEXT PRIMARY KEY NOT NULL,
      payload_json TEXT NOT NULL
    )
  `.pipe(Effect.asVoid, Effect.mapError(storageError)),
  );
  const ensureFollow = yield* Effect.cached(
    sql`
    CREATE TABLE IF NOT EXISTS fire_follow_outbox (
      delivery_id TEXT PRIMARY KEY NOT NULL,
      payload_json TEXT NOT NULL
    )
  `.pipe(Effect.asVoid, Effect.mapError(storageError)),
  );
  const ensureSeen = yield* Effect.cached(
    sql`
    CREATE TABLE IF NOT EXISTS fire_prestart_seen (
      source_thread_id TEXT NOT NULL,
      seen_key TEXT NOT NULL,
      PRIMARY KEY (source_thread_id, seen_key)
    )
  `.pipe(Effect.asVoid, Effect.mapError(storageError)),
  );
  const hasTable = (name: string) =>
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${name}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );
  const waiting = Effect.gen(function* () {
    if (!(yield* hasTable("fire_delivery_outbox"))) return [];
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
  const startingNewThreads = Effect.fn("FireOutbox.startingNewThreads")(function* (
    excludeSource: ThreadId,
  ) {
    if (!(yield* hasTable("fire_delivery_outbox"))) return [];
    const rows = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM fire_delivery_outbox
      WHERE json_extract(payload_json, '$.source') != ${excludeSource}
        AND json_extract(payload_json, '$.replaces') IS NULL
        AND json_extract(payload_json, '$.received') IS NULL
        AND json_extract(payload_json, '$.to.title') IS NOT NULL
    `;
    return yield* Effect.forEach(rows, (row) => decode(row.payload_json));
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
    if (!(yield* hasTable("fire_delivery_outbox"))) return;
    yield* sql`DELETE FROM fire_delivery_outbox WHERE delivery_id = ${id}`;
  }, Effect.mapError(storageError));

  const waitingFollows = Effect.gen(function* () {
    if (!(yield* hasTable("fire_follow_outbox"))) return [];
    const rows = yield* sql<{ delivery_id: string }>`SELECT delivery_id FROM fire_follow_outbox`;
    return rows.map((row) => FireDeliveryId.make(row.delivery_id));
  }).pipe(Effect.mapError(storageError));
  const getFollow = Effect.fn("FireOutbox.getFollow")(function* (id: FireDeliveryId) {
    yield* ensureFollow;
    const [row] = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM fire_follow_outbox WHERE delivery_id = ${id}
    `;
    return row ? yield* decodeFollow(row.payload_json) : null;
  }, Effect.mapError(storageError));
  const followsOf = Effect.fn("FireOutbox.followsOf")(function* (source: ThreadId) {
    if (!(yield* hasTable("fire_follow_outbox"))) return [];
    const rows = yield* sql<{ follow_thread_id: string }>`
      SELECT json_extract(payload_json, '$.followThreadId') AS follow_thread_id
      FROM fire_follow_outbox
      WHERE json_extract(payload_json, '$.source') = ${source}
        AND json_extract(payload_json, '$.followThreadId') IS NOT NULL
    `;
    return rows.map((row) => ThreadId.make(row.follow_thread_id));
  }, Effect.mapError(storageError));
  const pendingFollowIds = Effect.fn("FireOutbox.pendingFollowIds")(function* (
    source: ThreadId | undefined,
  ) {
    if (!(yield* hasTable("fire_follow_outbox"))) return new Set<string>();
    const rows =
      source === undefined
        ? yield* sql<{ delivery_id: string }>`SELECT delivery_id FROM fire_follow_outbox`
        : yield* sql<{ delivery_id: string }>`
            SELECT delivery_id FROM fire_follow_outbox
            WHERE json_extract(payload_json, '$.source') = ${source}
          `;
    return new Set(rows.map((row) => row.delivery_id));
  }, Effect.mapError(storageError));
  const hasFollowForSource = Effect.fn("FireOutbox.hasFollowForSource")(function* (
    source: ThreadId,
  ) {
    if (!(yield* hasTable("fire_follow_outbox"))) return false;
    const [row] = yield* sql`
      SELECT 1 FROM fire_follow_outbox
      WHERE json_extract(payload_json, '$.source') = ${source} LIMIT 1
    `;
    return row !== undefined;
  }, Effect.mapError(storageError));
  const saveFollow = Effect.fn("FireOutbox.saveFollow")(function* (follow: FollowAttempt) {
    yield* ensureFollow;
    const json = yield* encodeFollow(follow);
    yield* sql`
      INSERT INTO fire_follow_outbox (delivery_id, payload_json) VALUES (${follow.id}, ${json})
      ON CONFLICT(delivery_id) DO UPDATE SET payload_json = excluded.payload_json
    `;
  }, Effect.mapError(storageError));
  const removeFollow = Effect.fn("FireOutbox.removeFollow")(function* (id: FireDeliveryId) {
    if (!(yield* hasTable("fire_follow_outbox"))) return;
    yield* sql`DELETE FROM fire_follow_outbox WHERE delivery_id = ${id}`;
  }, Effect.mapError(storageError));

  const seenKeys = Effect.fn("FireOutbox.seenKeys")(function* (source: ThreadId) {
    if (!(yield* hasTable("fire_prestart_seen"))) return new Set<string>();
    const rows = yield* sql<{ seen_key: string }>`
      SELECT seen_key FROM fire_prestart_seen WHERE source_thread_id = ${source}
    `;
    return new Set(rows.map((row) => row.seen_key));
  }, Effect.mapError(storageError));
  const markSeen = Effect.fn("FireOutbox.markSeen")(function* (
    source: ThreadId,
    keys: ReadonlyArray<string>,
  ) {
    if (keys.length === 0) return;
    yield* ensureSeen;
    for (const key of keys) {
      yield* sql`
        INSERT OR IGNORE INTO fire_prestart_seen (source_thread_id, seen_key)
        VALUES (${source}, ${key})
      `;
    }
  }, Effect.mapError(storageError));

  return {
    get,
    moving,
    startingNewThreads,
    save,
    remove,
    waiting,
    changes: PubSub.subscribe(changes),
    wake: PubSub.publish(changes, undefined),
    getFollow,
    followsOf,
    pendingFollowIds,
    hasFollowForSource,
    saveFollow,
    removeFollow,
    waitingFollows,
    followChanges: PubSub.subscribe(followChanges),
    wakeFollow: PubSub.publish(followChanges, undefined),
    seenKeys,
    markSeen,
  };
});
