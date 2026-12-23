import {
  ComputeAdapter,
  type ComputeAdapterId,
  ComputeBindingStatus,
  ComputeBudget,
  ComputeDelegation,
  ComputeDigest,
  ComputeGrant,
  type ComputeGrantId,
  ComputeHold,
  type ComputeHoldId,
  ComputeJob,
  type ComputeJobId,
  type ComputeOperationId,
  ComputeRunRecord,
  ComputeSandboxTarget,
  ComputeSkillBundle,
  ComputeSnapshotManifest,
  type ComputeTargetId,
  ComputeWorkspace,
  type ComputeWorkspaceId,
  RunAttemptId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import {
  type PersistenceDecodeError,
  type PersistenceSqlError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
} from "../persistence/Errors.ts";
import { ComputeReceipt, type ComputeReceiptKey, ComputeSettlement } from "./ComputeReceipt.ts";
import { ensureComputeTables } from "./ComputeTables.ts";
import { LONGEST } from "./Limits.ts";

export type ComputeStoreError = PersistenceDecodeError | PersistenceSqlError;

export interface Stored<A> {
  readonly version: number;
  readonly value: A;
}

type Read<A> = Effect.Effect<Stored<A> | null, ComputeStoreError>;
type Rows<A> = Effect.Effect<ReadonlyArray<Stored<A>>, ComputeStoreError>;
type Written = Effect.Effect<boolean, ComputeStoreError>;

interface Immutable<K, A> {
  readonly get: (key: K) => Read<A>;
  readonly insert: (value: A) => Written;
}

interface Mutable<K, A> extends Immutable<K, A> {
  readonly replace: (value: A, expectedVersion: number) => Written;
}

interface Active<A> {
  readonly active: () => Rows<A>;
  readonly forThread: (threadId: ThreadId) => Rows<A>;
  readonly forTarget: (targetId: ComputeTargetId) => Rows<A>;
}

const KeptRun = Schema.Struct({
  attemptId: RunAttemptId,
  threadId: ThreadId,
  endedAtMs: Schema.NullOr(Schema.Number),
  /** What each of its starts got. */
  snapshots: Schema.fromJsonString(Schema.Array(ComputeDigest)),
});
type KeptRun = typeof KeptRun.Type;
const decodeKeptRuns = Schema.decodeUnknownEffect(Schema.Array(KeptRun));

export class ComputeStore extends Context.Service<
  ComputeStore,
  {
    readonly transaction: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PersistenceSqlError, R>;
    readonly adapters: Mutable<ComputeAdapterId, ComputeAdapter> & {
      readonly all: () => Rows<ComputeAdapter>;
    };
    readonly targets: Mutable<ComputeTargetId, ComputeSandboxTarget> & {
      readonly all: () => Rows<ComputeSandboxTarget>;
      readonly forAdapter: (adapterId: ComputeAdapterId) => Rows<ComputeSandboxTarget>;
    };
    /** Lists leave out those whose files there were deleted. */
    readonly bindings: Mutable<ThreadId, ComputeBindingStatus> & {
      readonly active: () => Rows<ComputeBindingStatus>;
      readonly forTarget: (targetId: ComputeTargetId) => Rows<ComputeBindingStatus>;
    };
    readonly delegations: Immutable<ThreadId, ComputeDelegation> & {
      /** What the thread started and what that started, without forks. */
      readonly below: (threadId: ThreadId) => Rows<ComputeDelegation>;
    };
    readonly grants: Mutable<ComputeGrantId, ComputeGrant> & {
      readonly forThread: (threadId: ThreadId) => Rows<ComputeGrant>;
      /** Those to the sandboxes the setting made, until they end. */
      readonly bySetting: (nowMs: number) => Rows<ComputeGrant>;
      /** Those given with a start (`MachineAccess.startWithMachine`) whose run still waits for it. */
      readonly beforeStart: () => Rows<ComputeGrant>;
    };
    readonly budget: Mutable<1, ComputeBudget>;
    readonly operations: Mutable<ComputeOperationId, ComputeReceipt> & {
      readonly byRequest: (key: ComputeReceiptKey) => Read<ComputeReceipt>;
      readonly pending: () => Rows<ComputeReceipt>;
      /** Creates whose sandboxes may still run. */
      readonly provisions: (nowMs: number) => Rows<ComputeReceipt>;
      /** Creates since then whose start cost money beyond the plan. */
      readonly paidStarts: (adapterId: ComputeAdapterId, sinceMs: number) => Rows<ComputeReceipt>;
      readonly unsettled: () => Rows<ComputeReceipt>;
      /** Creates that came over a link, whose sandboxes may still run. */
      readonly lent: (adapterId: ComputeAdapterId, nowMs: number) => Rows<ComputeReceipt>;
      /** Commands and changes the thread sent since then, and those still on their way. */
      readonly sentSince: (threadId: ThreadId, sinceMs: number) => Rows<ComputeReceipt>;
      /** Its create and its stops, the newest first. */
      readonly ofTarget: (targetId: ComputeTargetId) => Rows<ComputeReceipt>;
    };
    /** When the last run or job on a sandbox, or in one workspace there, ended. Zero when none has. */
    readonly lastEnded: (
      targetId: ComputeTargetId,
      workspaceId?: ComputeWorkspaceId,
    ) => Effect.Effect<number, PersistenceSqlError>;
    readonly holds: Mutable<ComputeHoldId, ComputeHold> &
      Active<ComputeHold> & {
        readonly expired: (nowMs: number) => Rows<ComputeHold>;
      };
    readonly jobs: Mutable<ComputeJobId, ComputeJob> &
      Active<ComputeJob> & {
        readonly forHold: (holdId: ComputeHoldId) => Rows<ComputeJob>;
        /** What was cut off since the last run that reached the thread's agent began. */
        readonly cutOff: (threadId: ThreadId) => Rows<ComputeJob>;
        /** Those of a sandbox that ended, or that T3 took as ended, from then on. */
        readonly closedSince: (targetId: ComputeTargetId, atMs: number) => Rows<ComputeJob>;
        readonly forGrant: (grantId: ComputeGrantId) => Rows<ComputeJob>;
        /** Those sent there with a copy of a thread's files, ended ones too, the newest first. */
        readonly offloaded: (targetId: ComputeTargetId, threadId?: ThreadId) => Rows<ComputeJob>;
        /** The thread's last one, in whichever sandbox. */
        readonly lastOffload: (threadId: ThreadId) => Read<ComputeJob>;
        /** The thread's last one that ran out of memory. */
        readonly lastOutOfMemory: (threadId: ThreadId) => Read<ComputeJob>;
        /** Ended ones whose files the thread never asked for, the newest first. */
        readonly unbrought: (threadId: ThreadId) => Rows<ComputeJob>;
      };
    readonly settlements: Mutable<ThreadId, ComputeSettlement>;
    readonly workspaces: Mutable<ComputeWorkspaceId, ComputeWorkspace>;
    readonly snapshots: Immutable<ComputeDigest, ComputeSnapshotManifest> & {
      /** Those whose content is kept: any since `sinceMs`, and what a binding or unfinished run names. */
      readonly inUse: (sinceMs: number) => Rows<ComputeSnapshotManifest>;
      /** Those from before `beforeMs` that no binding or run names. */
      readonly removeUnused: (beforeMs: number) => Effect.Effect<void, ComputeStoreError>;
    };
    readonly skillBundles: Immutable<ComputeDigest, ComputeSkillBundle> & {
      readonly all: () => Rows<ComputeSkillBundle>;
    };
    readonly runs: Mutable<RunAttemptId, ComputeRunRecord> & {
      /** The thread's newest run that has not ended. */
      readonly active: (threadId: ThreadId) => Read<ComputeRunRecord>;
      /** The last one that reached its agent. */
      readonly latest: (threadId: ThreadId) => Read<ComputeRunRecord>;
      /** The attempts of one run, the newest first. */
      readonly attempts: (threadId: ThreadId, runId: RunId) => Rows<ComputeRunRecord>;
      /** Those of the thread and of the threads that do a task for it, the newest first. */
      readonly family: (
        threadId: ThreadId,
        beforeMs: number,
        limit: number,
      ) => Rows<ComputeRunRecord>;
      /** Whether any thread that still exists has one. */
      readonly some: () => Effect.Effect<boolean, PersistenceSqlError>;
      /** Every attempt in a thread that still exists: first those that go on, then the last to end. */
      readonly kept: () => Effect.Effect<ReadonlyArray<KeptRun>, ComputeStoreError>;
      /** Every instruction text a run started with. */
      readonly instructions: () => Effect.Effect<ReadonlyArray<ComputeDigest>, ComputeStoreError>;
    };
  }
>()("t3/compute/ComputeStore") {}

/**
 * Of how many offloaded jobs that may have changed files a thread's last saves are kept. Those of a
 * job that left nothing stay only while it is one of the last so many jobs of any kind.
 */
export const OFFLOADS_KEPT = 10;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureComputeTables.pipe(Effect.orDie);

  const table = <A, I, K extends string | number>(
    name: string,
    keyColumn: string,
    schema: Schema.Codec<A, I>,
    keyOf: (value: A) => K,
    canReplace: (json: string) => Statement.Fragment = () => sql`1`,
  ) => {
    const relation = sql(name);
    const column = sql(keyColumn);
    const record = Schema.fromJsonString(schema);
    const decode = Schema.decodeUnknownEffect(record);
    const encode = Schema.encodeEffect(record);
    const decodeFailure = toPersistenceDecodeError(name);
    const sqlFailure = toPersistenceSqlError(name);

    const select = Effect.fn("ComputeStore.select")(function* (predicate: Statement.Fragment) {
      const rows = yield* sql<{ readonly version: number; readonly record_json: string }>`
        SELECT version, record_json FROM ${relation} WHERE ${predicate}
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlFailure));
      return yield* Effect.forEach(rows, (row) =>
        decode(row.record_json).pipe(
          Effect.map((value) => ({ version: row.version, value })),
          Effect.mapError(decodeFailure),
        ),
      );
    });

    const one = (predicate: Statement.Fragment) =>
      select(predicate).pipe(Effect.map((rows) => rows[0] ?? null));

    const get = (key: K) => one(sql`${column} = ${key}`);

    const insert = Effect.fn("ComputeStore.insert")(function* (value: A) {
      const json = yield* encode(value).pipe(Effect.mapError(decodeFailure));
      const inserted = yield* sql`
        INSERT INTO ${relation} (record_json) VALUES (${json})
        ON CONFLICT DO NOTHING RETURNING version
      `.pipe(Effect.mapError(sqlFailure));
      return inserted.length === 1;
    });

    const replace = Effect.fn("ComputeStore.replace")(function* (
      value: A,
      expectedVersion: number,
    ) {
      const json = yield* encode(value).pipe(Effect.mapError(decodeFailure));
      const updated = yield* sql`
        UPDATE ${relation} SET record_json = ${json}, version = version + 1
        WHERE ${column} = ${keyOf(value)} AND version = ${expectedVersion}
          AND ${canReplace(json)}
        RETURNING version
      `.pipe(Effect.mapError(sqlFailure));
      return updated.length === 1;
    });

    const immutable = { get, insert };
    return { select, one, immutable, mutable: { ...immutable, replace } };
  };

  const adapters = table("compute_adapters", "adapter_id", ComputeAdapter, (a) => a.adapterId);
  const targets = table("compute_targets", "target_id", ComputeSandboxTarget, (t) => t.targetId);
  const bindings = table("compute_bindings", "thread_id", ComputeBindingStatus, (b) => b.threadId);
  const delegations = table(
    "compute_delegations",
    "thread_id",
    ComputeDelegation,
    (d) => d.threadId,
  );
  const grants = table("compute_grants", "grant_id", ComputeGrant, (g) => g.grantId);
  const budget = table("compute_budgets", "budget_id", ComputeBudget, () => 1 as const);
  const operations = table(
    "compute_operations",
    "operation_id",
    ComputeReceipt,
    (o) => o.operationId,
  );
  const holds = table("compute_holds", "hold_id", ComputeHold, (h) => h.holdId);
  const jobs = table("compute_jobs", "job_id", ComputeJob, (j) => j.jobId);
  const settlements = table(
    "compute_settlements",
    "thread_id",
    ComputeSettlement,
    (s) => s.threadId,
  );
  const workspaces = table(
    "compute_workspaces",
    "workspace_id",
    ComputeWorkspace,
    (w) => w.workspaceId,
  );
  const snapshots = table("compute_snapshots", "digest", ComputeSnapshotManifest, (s) => s.digest);
  const leftNothing = sql`(json_extract(job.record_json, '$.exit') IS NULL
    OR json_extract(workspace.record_json, '$.unchanged') IS NOT NULL)`;
  const notAsked = sql`json_extract(workspace.record_json, '$.brought') IS NULL
    AND json_extract(workspace.record_json, '$.unchanged') IS NULL`;
  const boundSnapshots = (sinceMs: number) => sql`SELECT
      json_extract(record_json, '$.binding.snapshotDigest')
    FROM compute_bindings
    WHERE json_extract(record_json, '$.binding.snapshotDigest') IS NOT NULL
    UNION SELECT json_extract(record_json, '$.onMachine.snapshotDigest')
    FROM compute_bindings
    WHERE json_extract(record_json, '$.onMachine.snapshotDigest') IS NOT NULL
    UNION SELECT json_extract(workspace.record_json, '$.parentSnapshot')
    FROM compute_bindings AS bound JOIN compute_workspaces AS workspace
      ON workspace.workspace_id = json_extract(bound.record_json, '$.binding.workspaceId')
    WHERE json_extract(workspace.record_json, '$.parentSnapshot') IS NOT NULL
    UNION SELECT named.value
    FROM (
      SELECT job.active, json_array(json_extract(job.record_json, '$.sourceSnapshotDigest'),
          json_extract(workspace.record_json, '$.snapshotDigest')) AS digests,
        -- A job that never started or changed nothing takes no place from the others.
        iif(${leftNothing}, row_number() OVER newest,
          count(*) FILTER (WHERE NOT ${leftNothing}) OVER newest) AS place
      FROM compute_jobs AS job JOIN compute_targets AS target ON target.target_id = job.target_id
        LEFT JOIN compute_workspaces AS workspace
          ON workspace.workspace_id = json_extract(job.record_json, '$.workspaceId')
      WHERE json_extract(job.record_json, '$.sourceSnapshotDigest') IS NOT NULL
        AND (target.status NOT IN ('stopped', 'deleted')
            AND json_extract(target.record_json, '$.generation')
              = json_extract(job.record_json, '$.target.generation')
          -- The thread can still ask for them, though their sandbox has ended.
          OR ${notAsked} AND json_extract(job.record_json, '$.startedAtMs') > ${sinceMs - LONGEST})
        AND job.thread_id NOT IN (
          SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL)
      WINDOW newest AS (PARTITION BY job.thread_id
        ORDER BY json_extract(job.record_json, '$.startedAtMs') DESC, job.rowid DESC)
    ) AS left_behind JOIN json_each(left_behind.digests) AS named
    WHERE named.value IS NOT NULL AND (place <= ${OFFLOADS_KEPT} OR active = 1)`;
  const runSnapshots = sql`SELECT named.value
    FROM compute_runs, json_tree(compute_runs.record_json) AS named
    WHERE named.key = 'snapshotDigest' AND named.value IS NOT NULL`;
  const inThread = sql`json_extract(compute_runs.record_json, '$.threadId') NOT IN (
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL)`;
  const reachedAgent = sql`json_extract(record_json, '$.outcome') NOT IN ('admitted', 'denied')`;
  const sent = (path: string) => sql`(SELECT json_extract(record_json, ${path})
    FROM compute_operations WHERE operation_id = compute_jobs.operation_id)`;
  const skills = table("compute_skill_bundles", "digest", ComputeSkillBundle, (b) => b.digest);
  // What an attempt was admitted with is fixed; only its progress may change.
  const admitted = (json: string | Statement.Fragment) => sql`json_remove(${json},
    '$.jobs', '$.endedAtMs', '$.costMicros', '$.outcome', '$.failureCode', '$.checkpointId', '$.restarts',
    '$.savedValues')`;
  const runs = table(
    "compute_runs",
    "attempt_id",
    ComputeRunRecord,
    (r) => r.attemptId,
    (json) => sql`${admitted(sql`record_json`)} = ${admitted(json)}
      AND coalesce(json_extract(record_json, '$.checkpointId') = json_extract(${json}, '$.checkpointId'),
        json_extract(record_json, '$.checkpointId') IS NULL)`,
  );

  return ComputeStore.of({
    transaction: Effect.fn("ComputeStore.transaction")(<A, E, R>(effect: Effect.Effect<A, E, R>) =>
      sql
        .withTransaction(effect)
        .pipe(
          Effect.mapError((error) =>
            SqlError.isSqlError(error)
              ? toPersistenceSqlError("ComputeStore.transaction")(error)
              : error,
          ),
        ),
    ),
    adapters: {
      ...adapters.mutable,
      all: () => adapters.select(sql`1 ORDER BY adapter_id`),
    },
    targets: {
      ...targets.mutable,
      all: () => targets.select(sql`status <> 'deleted' ORDER BY target_id`),
      forAdapter: (id) => targets.select(sql`adapter_id = ${id} AND status <> 'deleted'`),
    },
    bindings: {
      ...bindings.mutable,
      active: () =>
        bindings.select(sql`target_id IS NOT NULL
          AND json_extract(record_json, '$.binding.emptiedAtMs') IS NULL`),
      forTarget: (id) => bindings.select(sql`target_id = ${id}`),
    },
    delegations: {
      ...delegations.immutable,
      below: (id) =>
        delegations.select(sql`thread_id IN (
          WITH RECURSIVE below(id) AS (
            SELECT thread_id FROM compute_delegations
            WHERE parent_id = ${id} AND coalesce(json_extract(record_json, '$.fork'), 0) = 0
            UNION
            SELECT thread_id FROM compute_delegations JOIN below ON parent_id = below.id
            WHERE coalesce(json_extract(record_json, '$.fork'), 0) = 0)
          SELECT id FROM below)`),
    },
    grants: {
      ...grants.mutable,
      forThread: (id) => grants.select(sql`thread_id = ${id} ORDER BY rowid`),
      bySetting: (now) =>
        grants.select(sql`json_extract(record_json, '$.issuer') = 'setting'
          AND json_extract(record_json, '$.expiresAtMs') > ${now}`),
      beforeStart: () =>
        grants.select(sql`json_extract(record_json, '$.revokedAtMs') IS NULL AND grant_id IN (
          SELECT json_extract(given.record_json, '$.grantId') FROM compute_operations AS given
          JOIN orchestration_v2_projection_turn_items AS card
            ON card.turn_item_id = 'turn-item:machine-request:' || given.request_id
          JOIN orchestration_v2_projection_runs AS run ON run.run_id = card.run_id
          WHERE given.verb = 'grant' AND run.status = 'preparing')`),
    },
    budget: budget.mutable,
    operations: {
      ...operations.mutable,
      byRequest: (key) =>
        operations.one(sql`
        namespace = ${key.namespace} AND thread_id = ${key.threadId ?? ""}
        AND verb = ${key.verb} AND request_id = ${key.clientRequestId}
      `),
      pending: () => operations.select(sql`state IN ('reserved', 'dispatched', 'unknown')`),
      provisions: (now) =>
        operations.select(sql`
        verb = 'create' AND state <> 'failed'
        AND json_extract(record_json, '$.peerSession') IS NULL
        AND (json_extract(record_json, '$.quote.validUntilMs') > ${now}
          OR json_extract(record_json, '$.unsettled') = 1)`),
      paidStarts: (id, sinceMs) =>
        operations.select(sql`
        verb = 'create' AND json_extract(record_json, '$.adapterId') = ${id}
        AND json_extract(record_json, '$.quote.start.atMs') >= ${sinceMs}`),
      unsettled: () => operations.select(sql`json_extract(record_json, '$.unsettled') = 1`),
      lent: (id, now) =>
        operations.select(sql`
        verb = 'create' AND state <> 'failed'
        AND json_extract(record_json, '$.lentTo.adapterId') = ${id}
        AND (json_extract(record_json, '$.lentTo.validUntilMs') > ${now}
          OR json_extract(record_json, '$.createdTarget.targetId') IN (
            SELECT target_id FROM compute_targets WHERE adapter_id = ${id}
            AND status IN ('starting', 'running', 'stopping', 'unknown')))`),
      sentSince: (id, sinceMs) =>
        operations.select(sql`
        thread_id = ${id} AND verb IN ('dispatch', 'offload')
        AND json_extract(record_json, '$.peerSession') IS NULL
        AND (json_extract(record_json, '$.createdAtMs') >= ${sinceMs}
          OR (state = 'dispatched' AND json_extract(record_json, '$.jobId') IS NULL))`),
      ofTarget: (id) =>
        operations.select(sql`
        verb IN ('create', 'stop') AND json_extract(record_json, '$.target.targetId') = ${id}
        ORDER BY json_extract(record_json, '$.updatedAtMs') DESC`),
    },
    lastEnded: Effect.fn("ComputeStore.lastEnded")(function* (targetId, workspaceId) {
      const there =
        workspaceId === undefined
          ? sql`1`
          : sql`json_extract(record_json, '$.workspaceId') = ${workspaceId}`;
      const [row] = yield* sql<{ readonly at: number }>`
        SELECT coalesce(max(at), 0) AS at FROM (
          SELECT json_extract(record_json, '$.endedAtMs') AS at FROM compute_runs
          WHERE json_extract(record_json, '$.target.targetId') = ${targetId} AND ${there}
          UNION ALL
          SELECT json_extract(record_json, '$.exit.confirmedAtMs') FROM compute_jobs
          WHERE target_id = ${targetId} AND ${there}
        )
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(toPersistenceSqlError("compute_jobs")));
      return row?.at ?? 0;
    }),
    holds: {
      ...holds.mutable,
      active: () => holds.select(sql`state <> 'released'`),
      forThread: (id) => holds.select(sql`thread_id = ${id} AND state <> 'released'`),
      forTarget: (id) => holds.select(sql`target_id = ${id} AND state <> 'released'`),
      expired: (now) => holds.select(sql`state = 'held' AND expires_at_ms <= ${now}`),
    },
    jobs: {
      ...jobs.mutable,
      active: () => jobs.select(sql`active = 1`),
      forThread: (id) => jobs.select(sql`thread_id = ${id} AND active = 1`),
      forTarget: (id) => jobs.select(sql`target_id = ${id} AND active = 1`),
      forHold: (id) => jobs.select(sql`hold_id = ${id} AND active = 1`),
      // A command that failed while the last turn still ran had given its result there.
      cutOff: (id) =>
        jobs.select(sql`thread_id = ${id}
          AND (state = 'failed' AND (${sent("$.foreground")} IS NULL
              OR json_extract(record_json, '$.exit.confirmedAtMs') > coalesce((
                SELECT json_extract(record_json, '$.endedAtMs') FROM compute_runs
                WHERE json_extract(record_json, '$.threadId') = ${id} AND ${reachedAgent}
                ORDER BY json_extract(record_json, '$.startedAtMs') DESC LIMIT 1), 0))
            OR state = 'cancelled' AND ${sent("$.endedWithTurn")})
          AND json_extract(record_json, '$.kind') <> 'terminal'
          AND json_extract(record_json, '$.exit.kind') = 'terminated'
          AND NOT EXISTS (
            SELECT 1 FROM compute_operations AS sent
            WHERE sent.operation_id = compute_jobs.operation_id
              AND json_extract(sent.record_json, '$.byUser'))
          AND json_extract(record_json, '$.exit.confirmedAtMs') > (
            SELECT max(json_extract(record_json, '$.startedAtMs')) FROM compute_runs
            WHERE json_extract(record_json, '$.threadId') = ${id} AND ${reachedAgent})
          ORDER BY json_extract(record_json, '$.exit.confirmedAtMs') DESC LIMIT 20`),
      closedSince: (id, atMs) =>
        jobs.select(sql`target_id = ${id} AND active = 0
          AND json_extract(record_json, '$.exit.confirmedAtMs') >= ${atMs}`),
      forGrant: (id) =>
        jobs.select(sql`active = 1 AND operation_id IN (
          SELECT operation_id FROM compute_operations
          WHERE json_extract(record_json, '$.grantId') = ${id})`),
      offloaded: (targetId, threadId) =>
        jobs.select(sql`target_id = ${targetId}
          AND ${threadId === undefined ? sql`1` : sql`thread_id = ${threadId}`}
          AND json_extract(record_json, '$.sourceSnapshotDigest') IS NOT NULL
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC, rowid DESC`),
      lastOffload: (id) =>
        jobs.one(sql`thread_id = ${id}
          AND json_extract(record_json, '$.sourceSnapshotDigest') IS NOT NULL
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC, rowid DESC LIMIT 1`),
      lastOutOfMemory: (id) =>
        jobs.one(sql`thread_id = ${id}
          AND json_extract(record_json, '$.exit.outOfMemory') IS NOT NULL
          AND ${sent("$.byUser")} IS NULL
          ORDER BY json_extract(record_json, '$.exit.confirmedAtMs') DESC, rowid DESC LIMIT 1`),
      unbrought: (id) =>
        jobs.select(sql`thread_id = ${id}
          AND json_extract(record_json, '$.sourceSnapshotDigest') IS NOT NULL
          AND json_extract(record_json, '$.exit') IS NOT NULL
          AND EXISTS (SELECT 1 FROM compute_workspaces AS workspace
            WHERE workspace.workspace_id = json_extract(compute_jobs.record_json, '$.workspaceId')
              AND ${notAsked})
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC, rowid DESC
          LIMIT ${OFFLOADS_KEPT}`),
    },
    settlements: settlements.mutable,
    workspaces: workspaces.mutable,
    snapshots: {
      ...snapshots.immutable,
      inUse: (sinceMs) =>
        snapshots.select(sql`json_extract(record_json, '$.verifiedAtMs') >= ${sinceMs}
          OR digest IN (${boundSnapshots(sinceMs)} UNION ${runSnapshots}
            AND json_extract(compute_runs.record_json, '$.endedAtMs') IS NULL)`),
      removeUnused: Effect.fn("ComputeStore.removeUnusedSnapshots")(function* (beforeMs) {
        yield* sql`
          DELETE FROM compute_snapshots
          WHERE json_extract(record_json, '$.verifiedAtMs') < ${beforeMs}
            AND digest NOT IN (${boundSnapshots(beforeMs)} UNION ${runSnapshots})
        `.pipe(Effect.mapError(toPersistenceSqlError("compute_snapshots")));
      }),
    },
    skillBundles: { ...skills.immutable, all: () => skills.select(sql`1`) },
    runs: {
      ...runs.mutable,
      active: (id) =>
        runs.one(sql`json_extract(record_json, '$.threadId') = ${id} AND json_extract(record_json, '$.endedAtMs') IS NULL
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC LIMIT 1`),
      latest: (id) =>
        runs.one(sql`json_extract(record_json, '$.threadId') = ${id}
          AND ${reachedAgent}
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC LIMIT 1`),
      attempts: (threadId, runId) =>
        runs.select(sql`json_extract(record_json, '$.threadId') = ${threadId}
          AND json_extract(record_json, '$.runId') = ${runId} AND ${inThread}
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC`),
      family: (threadId, beforeMs, limit) =>
        runs.select(sql`json_extract(record_json, '$.threadId') IN (
            WITH RECURSIVE family(id) AS (
              SELECT ${threadId} UNION
              SELECT thread_id FROM compute_delegations JOIN family ON parent_id = family.id
              WHERE coalesce(json_extract(record_json, '$.fork'), 0) = 0)
            SELECT id FROM family)
          AND json_extract(record_json, '$.startedAtMs') < ${beforeMs} AND ${inThread}
          ORDER BY json_extract(record_json, '$.startedAtMs') DESC LIMIT ${limit}`),
      some: Effect.fn("ComputeStore.someRun")(function* () {
        const rows = yield* sql`SELECT 1 FROM compute_runs WHERE ${inThread} LIMIT 1`.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(toPersistenceSqlError("compute_runs")),
        );
        return rows.length > 0;
      }),
      kept: Effect.fn("ComputeStore.keptRuns")(function* () {
        const rows = yield* sql`
          SELECT attempt_id AS attemptId, json_extract(record_json, '$.threadId') AS threadId,
            json_extract(record_json, '$.endedAtMs') AS endedAtMs,
            (SELECT json_group_array(named.value) FROM json_tree(record_json) AS named
              WHERE named.key = 'snapshotDigest' AND named.value IS NOT NULL) AS snapshots
          FROM compute_runs WHERE ${inThread} ORDER BY endedAtMs IS NOT NULL, endedAtMs DESC
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(toPersistenceSqlError("compute_runs")));
        return yield* decodeKeptRuns(rows).pipe(
          Effect.mapError(toPersistenceDecodeError("compute_runs")),
        );
      }),
      instructions: Effect.fn("ComputeStore.runInstructions")(function* () {
        const rows = yield* sql<{ readonly digest: ComputeDigest }>`
          SELECT DISTINCT named.value AS digest
          FROM compute_runs, json_tree(compute_runs.record_json) AS named
          WHERE named.key = 'instructionsDigest' AND named.value IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(toPersistenceSqlError("compute_runs")));
        return rows.map((row) => row.digest);
      }),
    },
  });
});

export const layer = Layer.effect(ComputeStore, make);
