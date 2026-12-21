import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Index the schema-encoded records directly so an update cannot leave stale routing keys.
  yield* sql`
    CREATE TABLE compute_adapters (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      adapter_id TEXT AS (json_extract(record_json, '$.adapterId')) NOT NULL UNIQUE,
      environment_id TEXT AS (json_extract(record_json, '$.environmentId')) NOT NULL,
      provider TEXT AS (json_extract(record_json, '$.provider')) NOT NULL,
      UNIQUE (environment_id, provider)
    )
  `;
  yield* sql`
    CREATE TABLE compute_targets (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      target_id TEXT AS (json_extract(record_json, '$.targetId')) NOT NULL UNIQUE,
      adapter_id TEXT AS (json_extract(record_json, '$.adapterId')) NOT NULL,
      resource_id TEXT AS (json_extract(record_json, '$.resourceId')) NOT NULL,
      generation INTEGER AS (json_extract(record_json, '$.generation')) NOT NULL,
      status TEXT AS (json_extract(record_json, '$.status')) NOT NULL,
      UNIQUE (adapter_id, resource_id)
    )
  `;
  yield* sql`
    CREATE TABLE compute_bindings (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL UNIQUE,
      revision INTEGER AS (json_extract(record_json, '$.revision')) NOT NULL,
      target_id TEXT AS (json_extract(record_json, '$.binding.target.targetId')),
      CHECK (json_type(record_json, '$.binding') IS 'null' OR (
        thread_id IS json_extract(record_json, '$.binding.threadId') AND
        revision IS json_extract(record_json, '$.binding.revision') AND target_id IS NOT NULL
      ))
    )
  `;
  yield* sql`CREATE INDEX compute_bindings_target ON compute_bindings (target_id, thread_id) WHERE target_id IS NOT NULL`;
  yield* sql`
    CREATE TABLE compute_delegations (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL UNIQUE,
      parent_id TEXT AS (json_extract(record_json, '$.parentThreadId')) NOT NULL,
      CHECK (thread_id <> parent_id)
    )
  `;
  yield* sql`CREATE INDEX compute_delegations_parent ON compute_delegations (parent_id)`;
  yield* sql`
    CREATE TABLE compute_grants (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      grant_id TEXT AS (json_extract(record_json, '$.grantId')) NOT NULL UNIQUE,
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL,
      revoked_at_ms INTEGER AS (json_extract(record_json, '$.revokedAtMs')),
      expires_at_ms INTEGER AS (json_extract(record_json, '$.expiresAtMs')) NOT NULL
    )
  `;
  yield* sql`CREATE INDEX compute_grants_owner ON compute_grants (thread_id, revoked_at_ms, expires_at_ms)`;
  yield* sql`
    CREATE TABLE compute_budgets (
      budget_id INTEGER NOT NULL UNIQUE DEFAULT 1 CHECK (budget_id = 1),
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      cap INTEGER AS (json_extract(record_json, '$.policy.capMicros')) NOT NULL,
      reserved INTEGER AS (json_extract(record_json, '$.reservedMicros')) NOT NULL,
      committed INTEGER AS (json_extract(record_json, '$.committedMicros')) NOT NULL,
      CHECK (reserved >= 0 AND committed >= 0 AND reserved + committed <= cap)
    )
  `;
  yield* sql`
    CREATE TABLE compute_operations (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      operation_id TEXT AS (json_extract(record_json, '$.operationId')) NOT NULL UNIQUE,
      namespace TEXT AS (json_extract(record_json, '$.namespace')) NOT NULL,
      thread_id TEXT AS (coalesce(json_extract(record_json, '$.threadId'), '')) NOT NULL,
      verb TEXT AS (json_extract(record_json, '$.verb')) NOT NULL,
      request_id TEXT AS (json_extract(record_json, '$.clientRequestId')) NOT NULL,
      state TEXT AS (json_extract(record_json, '$.state')) NOT NULL,
      UNIQUE (namespace, thread_id, verb, request_id)
    )
  `;
  yield* sql`CREATE INDEX compute_operations_reconcile ON compute_operations (state, operation_id)
    WHERE state IN ('reserved', 'dispatched', 'unknown')`;
  yield* sql`CREATE INDEX compute_operations_provisions ON compute_operations (state)
    WHERE verb = 'create'`;
  yield* sql`
    CREATE TABLE compute_holds (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      hold_id TEXT AS (json_extract(record_json, '$.holdId')) NOT NULL UNIQUE,
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL,
      target_id TEXT AS (json_extract(record_json, '$.target.targetId')) NOT NULL,
      kind TEXT AS (json_extract(record_json, '$.kind')) NOT NULL,
      state TEXT AS (json_extract(record_json, '$.state')) NOT NULL,
      expires_at_ms INTEGER AS (json_extract(record_json, '$.expiresAtMs')) NOT NULL
    )
  `;
  yield* sql`CREATE UNIQUE INDEX compute_holds_exclusive ON compute_holds (target_id)
    WHERE kind = 'exclusive' AND state <> 'released'`;
  yield* sql`CREATE INDEX compute_holds_owner ON compute_holds (thread_id) WHERE state <> 'released'`;
  yield* sql`CREATE INDEX compute_holds_target ON compute_holds (target_id) WHERE state <> 'released'`;
  yield* sql`CREATE INDEX compute_holds_deadline ON compute_holds (expires_at_ms) WHERE state = 'held'`;
  yield* sql`
    CREATE TABLE compute_jobs (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      job_id TEXT AS (json_extract(record_json, '$.jobId')) NOT NULL UNIQUE,
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL,
      target_id TEXT AS (json_extract(record_json, '$.target.targetId')) NOT NULL,
      hold_id TEXT AS (json_extract(record_json, '$.holdId')),
      operation_id TEXT AS (json_extract(record_json, '$.operationId')) NOT NULL UNIQUE,
      state TEXT AS (json_extract(record_json, '$.state')) NOT NULL,
      active INTEGER AS (state NOT IN ('succeeded', 'failed', 'cancelled', 'not_started')) NOT NULL,
      CHECK (json_type(record_json, '$.exit') IS
        CASE WHEN active OR state = 'not_started' THEN 'null' ELSE 'object' END)
    )
  `;
  yield* sql`CREATE INDEX compute_jobs_owner ON compute_jobs (thread_id) WHERE active = 1`;
  yield* sql`CREATE INDEX compute_jobs_target ON compute_jobs (target_id) WHERE active = 1`;
  yield* sql`CREATE INDEX compute_jobs_hold ON compute_jobs (hold_id) WHERE active = 1`;
  yield* sql`
    CREATE TABLE compute_settlements (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL UNIQUE,
      sequence INTEGER AS (json_extract(record_json, '$.sequence')) NOT NULL,
      pending INTEGER AS (json_extract(record_json, '$.pending')) NOT NULL
    )
  `;
  yield* sql`CREATE INDEX compute_settlements_pending ON compute_settlements (sequence) WHERE pending = 1`;
  yield* sql`
    CREATE TABLE compute_workspaces (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      workspace_id TEXT AS (json_extract(record_json, '$.workspaceId')) NOT NULL UNIQUE,
      target_id TEXT AS (json_extract(record_json, '$.target.targetId')) NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE compute_snapshots (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      digest TEXT AS (json_extract(record_json, '$.digest')) NOT NULL UNIQUE,
      workspace_id TEXT AS (json_extract(record_json, '$.workspaceId')) NOT NULL,
      revision INTEGER AS (json_extract(record_json, '$.revision')) NOT NULL
    )
  `;
  yield* sql`CREATE UNIQUE INDEX compute_snapshots_workspace ON compute_snapshots (workspace_id, revision DESC)`;
  yield* sql`
    CREATE TABLE compute_skill_bundles (
      version INTEGER NOT NULL DEFAULT 1,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      digest TEXT AS (json_extract(record_json, '$.digest')) NOT NULL UNIQUE
    )
  `;
  yield* sql`
    CREATE TABLE compute_runs (
      version INTEGER NOT NULL,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      attempt_id TEXT AS (json_extract(record_json, '$.attemptId')) NOT NULL,
      thread_id TEXT AS (json_extract(record_json, '$.threadId')) NOT NULL,
      run_id TEXT AS (json_extract(record_json, '$.runId')) NOT NULL,
      UNIQUE (attempt_id, version)
    )
  `;
  yield* sql`CREATE INDEX compute_runs_owner ON compute_runs (thread_id, run_id, attempt_id)`;
});
