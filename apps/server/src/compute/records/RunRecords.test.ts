import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  ComputeAdapterId,
  ComputeGrantId,
  ComputeJobId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ComputeGrant,
  type ComputeSandboxTarget,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ComputeStore from "../ComputeStore.ts";
import { digest } from "../Core.ts";
import { addRunJob, admitRun, recordAttempt, setRunCheckpoint } from "./RunRecords.ts";

const threadId = ThreadId.make("thread-a");
const target = { targetId: ComputeTargetId.make("target"), generation: 1 };
const workspaceId = ComputeWorkspaceId.make("workspace");
const environmentId = EnvironmentId.make("main");
const bundle = {
  repository: "https://example.test/approved/skills.git",
  commit: "c".repeat(40),
  selection: ["build"],
  digest: "d".repeat(64),
  files: [],
  homes: { codex: ".codex/skills", claude: ".claude/skills", antigravity: ".gemini/AGENTS.md" },
};
const binding = {
  threadId,
  workspaceId,
  target,
  roots: ["/work"],
  revision: 4,
  state: "bound" as const,
  provider: "boat" as const,
  environmentId,
  policyRevision: 2,
  skillDigest: bundle.digest,
  snapshotDigest: "e".repeat(64),
};
const grant = { grantId: ComputeGrantId.make("grant"), revision: 3, scope: {} } as ComputeGrant;
const metered: ComputeSandboxTarget = {
  ...target,
  kind: "sandbox",
  adapterId: ComputeAdapterId.make("adapter"),
  environmentId,
  provider: "boat",
  resourceId: "resource",
  product: "small",
  name: "name",
  status: "running",
  channelReady: true,
  managed: true,
  lastPingAtMs: null,
  expiresAtMs: null,
  sample: null,
  cost: { kind: "metered", hourlyMicros: 3_600_000, rateRevision: 1, validUntilMs: 1e12 },
};
const admission = (id: string) => ({
  attempt: { id: RunAttemptId.make(id), runId: RunId.make(`run-${id}`) },
  binding,
  context: {
    binding,
    grants: [grant],
    instructions: "Worker rules.",
    skillIndex: "",
  },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  runtime: {
    adapterVersion: "1",
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    harnessVersion: "2",
  },
  startedAtMs: 1_000,
});
const at = (ms: number) => DateTime.makeUnsafe(ms);

it.layer(ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory)))("run records", (it) => {
  it.effect("keep what an attempt started from through every later change", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      yield* store.targets.insert(metered);
      yield* store.skillBundles.insert(bundle);
      yield* store.workspaces.insert({
        workspaceId,
        target,
        roots: ["/work"],
        revision: 7,
        snapshotDigest: binding.snapshotDigest,
      });
      const first = admission("a");
      const { id } = first.attempt;
      const record = store.runs.get(id).pipe(Effect.map((row) => row?.value));
      yield* admitRun(store, first);
      const admitted = yield* record;
      assert.deepInclude(admitted, {
        workspaceRevision: 7,
        bindingRevision: 4,
        snapshotDigest: binding.snapshotDigest,
        instructionsDigest: digest("Worker rules."),
        outcome: "admitted",
      });
      assert.deepStrictEqual(admitted?.skills, {
        repository: bundle.repository,
        commit: bundle.commit,
        selection: bundle.selection,
        digest: bundle.digest,
      });

      yield* admitRun(store, { ...first, startedAtMs: 1_200 });
      assert.deepStrictEqual(yield* record, admitted);

      yield* recordAttempt(store, { id, status: "running", completedAt: null }, at(1_500));
      const jobs = ["one", "two", "one"].map((name) => ComputeJobId.make(name));
      yield* Effect.forEach(jobs, (job) => addRunJob(store, threadId, job), { concurrency: 3 });
      yield* setRunCheckpoint(store, id, CheckpointId.make("own"));
      yield* setRunCheckpoint(store, id, CheckpointId.make("later"));
      yield* recordAttempt(store, { id, status: "completed", completedAt: at(3_000) }, at(9_000));
      yield* recordAttempt(store, { id, status: "failed", completedAt: at(4_000) }, at(9_000));
      yield* admitRun(store, { ...first, runtimeMode: "approval-required" });
      const ended = yield* record;
      assert.sameMembers([...(ended?.jobs ?? [])], jobs.slice(0, 2));
      assert.deepStrictEqual(ended, {
        ...admitted,
        jobs: ended?.jobs,
        checkpointId: CheckpointId.make("own"),
        outcome: "succeeded",
        endedAtMs: 3_000,
        costMicros: 2_000,
      } as typeof ended);
    }),
  );

  it.effect("keep both setups of an attempt that a crash cut and a restart started again", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const first = admission("crashed");
      const { id } = first.attempt;
      const record = store.runs.get(id).pipe(Effect.map((row) => row?.value));
      yield* admitRun(store, first);
      yield* recordAttempt(store, { id, status: "running", completedAt: null }, at(1_500));
      const before = yield* record;
      yield* recordAttempt(store, { id, status: "pending", completedAt: null }, at(2_000));
      assert.deepStrictEqual(yield* record, before);

      const runtime = { ...first.runtime, adapterVersion: "2" };
      const context = { ...first.context, grants: [{ ...grant, revision: 4 }] };
      const again = { ...first, context, runtime, startedAtMs: 5_000 };
      yield* admitRun(store, again);
      yield* admitRun(store, { ...again, startedAtMs: 5_100 });
      yield* recordAttempt(store, { id, status: "cancelled", completedAt: at(8_200) }, at(9_000));
      const ended = yield* record;
      assert.deepStrictEqual(ended, {
        ...before,
        outcome: "cancelled",
        endedAtMs: 8_200,
        costMicros: ended?.costMicros,
        restarts: ended?.restarts,
      } as typeof ended);
      const [restart, ...others] = ended?.restarts ?? [];
      assert.lengthOf(others, 0);
      assert.equal(restart?.startedAtMs, 5_000);
      assert.deepEqual(restart?.runtime, { ...runtime, provider: "boat" });
      assert.deepEqual(restart?.policy.grantRevisions, [{ grantId: grant.grantId, revision: 4 }]);
    }),
  );

  it.effect("record a refused start, and leave a run without a sandbox alone", () =>
    Effect.gen(function* () {
      const store = yield* ComputeStore.ComputeStore;
      const refused = { ...admission("b"), context: null, denied: "stale_binding" as const };
      yield* admitRun(store, refused);
      const { id } = refused.attempt;
      yield* recordAttempt(store, { id, status: "failed", completedAt: at(5_000) }, at(5_000));
      assert.deepInclude((yield* store.runs.get(id))?.value, {
        outcome: "denied",
        failureCode: "stale_binding",
        instructionsDigest: null,
        endedAtMs: 1_000,
        costMicros: 0,
      });
      const local = RunAttemptId.make("local");
      yield* recordAttempt(store, { id: local, status: "completed", completedAt: null }, at(1));
      yield* addRunJob(store, ThreadId.make("local"), ComputeJobId.make("job"));
      assert.isNull(yield* store.runs.get(local));
    }),
  );
});
