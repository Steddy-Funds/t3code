import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep this predicate aligned with ProjectionStore's waiting card queries. Migration 072's index
  // stays: a server from before this one names it, and can't list threads without it.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_waiting_card_idx
    ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type IN ('link_request', 'machine_request') AND status = 'waiting'
  `;
});
