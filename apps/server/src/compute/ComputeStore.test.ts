import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  ComputeHoldId,
  ComputeJobId,
  ComputeOperationId,
  ComputeTargetId,
  ComputeWorkspaceId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ComputeBudget,
  type ComputeHold,
  type ComputeJob,
  type ComputeRunRecord,
  type ComputeSnapshotManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import * as ComputeStore from "./ComputeStore.ts";

const threadId = ThreadId.make("thread:a");
const target = { targetId: ComputeTargetId.make("worker"), generation: 1 };
const resources = { cpuMillicores: 500, memoryBytes: 1024, diskBytes: 2048 };
const receipt: ComputeReceipt = {
  operationId: ComputeOperationId.make("a"),
  namespace: "a".repeat(64),
  threadId,
  verb: "lease",
  clientRequestId: "request",
  requestDigest: "b".repeat(64),
  state: "dispatched",
  createdAtMs: 1,
  updatedAtMs: 1,
};

const layer = it.layer(ComputeStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)));

layer("ComputeStore", (it) => {
  it.effect("keeps ambiguous dispatches idempotent across request and caller namespaces", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const original = { ...receipt, state: "unknown" as const };
      const otherId = ComputeOperationId.make("second");
      assert.isTrue(yield* store.operations.insert(original));
      assert.isFalse(yield* store.operations.insert({ ...receipt, operationId: otherId }));
      const other = { ...receipt, namespace: "c".repeat(64), operationId: otherId };
      assert.isTrue(yield* store.operations.insert(other));
      assert.deepStrictEqual((yield* store.operations.byRequest(receipt))?.value, original);
      assert.deepStrictEqual((yield* store.operations.byRequest(other))?.value, other);
      assert.isTrue(yield* store.operations.replace({ ...other, state: "succeeded" }, 1));
      assert.isFalse(yield* store.operations.replace(other, 1));
      assert.deepStrictEqual(
        (yield* store.operations.pending()).map((r) => r.value),
        [original],
      );
    }),
  );

  it.effect("a failed reservation unwinds the receipt and budget together", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const budget: ComputeBudget = {
        policy: {
          revision: 1,
          capMicros: 10,
          startsAtMs: 1,
          endsAtMs: 5000,
          maxTtlSeconds: 3,
          quota: resources,
          rates: [],
        },
        reservedMicros: 0,
        committedMicros: 4,
      };
      const reserve = {
        ...receipt,
        clientRequestId: "reserve",
        operationId: ComputeOperationId.make("reserve"),
      };
      assert.isTrue(yield* store.budget.insert(budget));
      const failed = yield* store
        .transaction(
          Effect.gen(function* () {
            assert.isTrue(yield* store.operations.insert(reserve));
            assert.isNotNull(yield* store.operations.byRequest(reserve));
            yield* store.budget.replace({ ...budget, reservedMicros: 7 }, 1);
          }),
        )
        .pipe(Effect.flip);
      assert.equal(failed._tag, "PersistenceSqlError");
      assert.isNull(yield* store.operations.byRequest(reserve));
      assert.deepStrictEqual(yield* store.budget.get(1), { value: budget, version: 1 });
    }),
  );

  it.effect("one exclusive owner wins and a draining lease still blocks a second owner", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const first: ComputeHold = {
        holdId: ComputeHoldId.make("first"),
        threadId,
        target,
        resources,
        kind: "exclusive",
        state: "held",
        reservedMicros: 0,
        operationId: receipt.operationId,
        createdAtMs: 0,
        expiresAtMs: 100,
      };
      const second = {
        ...first,
        holdId: ComputeHoldId.make("second"),
        threadId: ThreadId.make("thread:b"),
        operationId: ComputeOperationId.make("other"),
      };
      const results = yield* Effect.all([store.holds.insert(first), store.holds.insert(second)], {
        concurrency: "unbounded",
      });
      assert.equal(results.filter(Boolean).length, 1);
      const [owner, waiting] = results[0] ? [first, second] : [second, first];
      assert.isTrue(yield* store.holds.replace({ ...owner, state: "draining" }, 1));
      assert.isFalse(yield* store.holds.insert(waiting));
      assert.deepStrictEqual(yield* store.holds.expired(101), []);
      assert.isTrue(yield* store.holds.replace({ ...owner, state: "released" }, 2));
      assert.isTrue(yield* store.holds.insert(waiting));
      assert.deepStrictEqual(yield* store.holds.forThread(owner.threadId), []);
      assert.deepStrictEqual(
        (yield* store.holds.forTarget(target.targetId)).map((r) => r.value),
        [waiting],
      );
    }),
  );

  it.effect("keeps unknown jobs active until confirmed exit and fences stale callbacks", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const holdId = ComputeHoldId.make("job-hold");
      const job: ComputeJob = {
        jobId: ComputeJobId.make("job"),
        threadId,
        target,
        bindingRevision: 1,
        workspaceId: ComputeWorkspaceId.make("workspace"),
        holdId,
        operationId: ComputeOperationId.make("job-start"),
        kind: "terminal",
        state: "unknown",
        handle: "process",
        startedAtMs: 100,
        expiresAtMs: 200,
        exit: null,
      };
      assert.isTrue(yield* store.jobs.insert(job));
      assert.equal((yield* store.jobs.forThread(threadId)).length, 1);
      const rejected = yield* store.jobs.replace({ ...job, state: "failed" }, 1).pipe(Effect.flip);
      assert.equal(rejected._tag, "PersistenceDecodeError");
      assert.equal((yield* store.jobs.forHold(holdId)).length, 1);
      assert.isTrue(
        yield* store.jobs.replace(
          {
            ...job,
            state: "succeeded",
            exit: { kind: "exited", confirmedAtMs: 150, exitCode: 0, signal: null },
          },
          1,
        ),
      );
      assert.isFalse(yield* store.jobs.replace(job, 1));
      assert.deepStrictEqual(yield* store.jobs.forTarget(target.targetId), []);
      assert.equal((yield* store.jobs.get(job.jobId))?.value.exit?.confirmedAtMs, 150);
    }),
  );

  it.effect("publishes a single verified snapshot per workspace revision", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const snapshot: ComputeSnapshotManifest = {
        digest: "1".repeat(64),
        workspaceId: ComputeWorkspaceId.make("capture"),
        revision: 2,
        policyRevision: 1,
        bases: [{ root: "/work", commit: null, treeDigest: "a".repeat(64) }],
        entries: [
          {
            root: 0,
            path: "old",
            layer: "worktree",
            value: { kind: "deleted" },
            approval: "policy",
          },
        ],
        withheld: [],
        withheldCount: 0,
        verifiedAtMs: 100,
      };
      assert.isTrue(yield* store.snapshots.insert(snapshot));
      assert.isFalse(yield* store.snapshots.insert({ ...snapshot, digest: "2".repeat(64) }));
      assert.deepStrictEqual((yield* store.snapshots.get(snapshot.digest))?.value, snapshot);
    }),
  );

  it.effect("never interprets a corrupt binding as an unbound thread", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const sql = yield* SqlClient.SqlClient;
      const corrupt = ThreadId.make("corrupt");
      assert.isNull(yield* store.bindings.get(corrupt));
      yield* sql`INSERT INTO compute_bindings (record_json) VALUES (${JSON.stringify({
        threadId: corrupt,
        revision: 3,
        binding: { threadId: corrupt, revision: 3, target: { targetId: target.targetId } },
      })})`;
      const failure = yield* store.bindings.get(corrupt).pipe(Effect.flip);
      assert.equal(failure._tag, "PersistenceDecodeError");
    }),
  );

  it.effect("a run record takes progress but never a different admission", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const record: ComputeRunRecord = {
        threadId,
        runId: RunId.make("run"),
        attemptId: RunAttemptId.make("attempt"),
        target,
        bindingRevision: 1,
        workspaceId: ComputeWorkspaceId.make("workspace"),
        workspaceRevision: 3,
        checkpointId: null,
        snapshotDigest: null,
        instructionsDigest: null,
        skills: null,
        runtime: {
          provider: "sbx",
          adapterVersion: "1",
          driver: ProviderDriverKind.make("fixture"),
          instanceId: ProviderInstanceId.make("fixture"),
          harnessVersion: "1",
        },
        policy: {
          revision: 1,
          runtimeMode: "auto",
          interactionMode: "default",
          grantRevisions: [],
          digest: "a".repeat(64),
        },
        jobs: [],
        startedAtMs: 1,
        endedAtMs: null,
        costMicros: null,
        outcome: "admitted",
      };
      assert.isTrue(yield* store.runs.insert(record));
      assert.isFalse(yield* store.runs.insert({ ...record, threadId: ThreadId.make("other") }));
      for (const changed of [
        { threadId: ThreadId.make("other") },
        { runId: RunId.make("other") },
        { target: { ...target, generation: 2 } },
        { policy: { ...record.policy, revision: 2 } },
        { startedAtMs: 2 },
      ])
        assert.isFalse(yield* store.runs.replace({ ...record, ...changed }, 1));
      const done: ComputeRunRecord = {
        ...record,
        jobs: [ComputeJobId.make("run-job")],
        endedAtMs: 10,
        costMicros: 5,
        outcome: "failed",
        failureCode: "outcome_unknown",
        checkpointId: CheckpointId.make("checkpoint"),
      };
      assert.isTrue(yield* store.runs.replace(done, 1));
      assert.isFalse(yield* store.runs.replace(done, 1));
      assert.isFalse(yield* store.runs.replace({ ...done, checkpointId: null }, 2));
      assert.isFalse(
        yield* store.runs.replace({ ...done, checkpointId: CheckpointId.make("later") }, 2),
      );
      assert.isTrue(yield* store.runs.replace({ ...done, costMicros: 6 }, 2));
      assert.deepStrictEqual(yield* store.runs.get(record.attemptId), {
        version: 3,
        value: { ...done, costMicros: 6 },
      });

      // Another try of the same run, and what a task of this thread ran.
      const digest = "b".repeat(64);
      const second: ComputeRunRecord = {
        ...record,
        attemptId: RunAttemptId.make("second"),
        startedAtMs: 20,
        snapshotDigest: digest,
      };
      const child = ThreadId.make("child");
      const childRun: ComputeRunRecord = {
        ...record,
        threadId: child,
        runId: RunId.make("child-run"),
        attemptId: RunAttemptId.make("child-attempt"),
        startedAtMs: 30,
      };
      yield* store.runs.insert(second);
      yield* store.runs.insert(childRun);
      const ids = (rows: ReadonlyArray<{ readonly value: ComputeRunRecord }>) =>
        rows.map(({ value }) => String(value.attemptId));
      assert.deepStrictEqual(ids(yield* store.runs.attempts(threadId, record.runId)), [
        "second",
        "attempt",
      ]);
      assert.deepStrictEqual(ids(yield* store.runs.family(threadId, 100, 5)), [
        "second",
        "attempt",
      ]);
      yield* store.delegations.insert({
        threadId: child,
        parentThreadId: threadId,
        runtimeMode: "auto",
        interactionMode: "default",
        inheritedGrantIds: [],
        createdAtMs: 1,
      });
      assert.deepStrictEqual(ids(yield* store.runs.family(threadId, 100, 2)), [
        "child-attempt",
        "second",
      ]);
      assert.deepStrictEqual(ids(yield* store.runs.family(threadId, 20, 5)), ["attempt"]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
          updated_at, deleted_at, payload_json)
        VALUES (${child}, 'p', 't', 'codex', 'auto', 'default', '', '', 'now', '{}')`;
      assert.deepStrictEqual(yield* store.runs.attempts(child, childRun.runId), []);
      const kept = (yield* store.runs.kept()).filter(
        ({ attemptId }) => attemptId !== childRun.attemptId,
      );
      assert.deepStrictEqual(kept, yield* store.runs.kept());
      assert.deepStrictEqual(kept, [
        { attemptId: second.attemptId, threadId, endedAtMs: null, snapshots: [digest] },
        { attemptId: record.attemptId, threadId, endedAtMs: 10, snapshots: [] },
      ]);
    }),
  );

  it.effect("opening the store again keeps its rows", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const kept = {
        ...receipt,
        clientRequestId: "kept",
        operationId: ComputeOperationId.make("kept"),
      };
      assert.isTrue(yield* store.operations.insert(kept));
      const reopened = yield* ComputeStore.make;
      assert.deepStrictEqual((yield* reopened.operations.get(kept.operationId))?.value, kept);
    }),
  );
});
