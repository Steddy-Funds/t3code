import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { ProgressCheckpointId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { RoadmapSnapshot } from "@t3tools/contracts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RoadmapService from "./RoadmapService.ts";

const layerTest = RoadmapService.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

describe("RoadmapService", () => {
  it.effect("toggles checkpoints, propagates rollups upward, and streams live updates", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* RoadmapService.RoadmapService;

      const projectId = ProjectId.make("proj-acme");
      const rootId = ThreadId.make("root-checkout");
      const childId = ThreadId.make("child-stripe");

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        )
        VALUES
          (
            ${rootId}, ${projectId}, 'Checkout Rewrite', 'codex', 'full-access', 'default',
            NULL, '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
            '{"lineage":{"parentThreadId":null,"relationshipToParent":null}}'
          ),
          (
            ${childId}, ${projectId}, 'Stripe Webhooks', 'codex', 'full-access', 'default',
            NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
            '{"lineage":{"parentThreadId":"root-checkout","relationshipToParent":"subagent"}}'
          )
      `;

      const updates = yield* Queue.unbounded<RoadmapSnapshot>();
      const subscribed = yield* Deferred.make<void>();
      yield* service.changes.pipe(
        Stream.runForEach((snapshot) =>
          Queue.offer(updates, snapshot).pipe(
            Effect.andThen(Deferred.succeed(subscribed, undefined)),
          ),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const initial = yield* Queue.take(updates);
      expect(initial.initiatives).toHaveLength(0);

      yield* service.updateThreadProgress({
        threadId: childId,
        checkpoints: [
          { id: "cp-1", label: "Verify signatures", points: 3, done: true },
          { id: "cp-2", label: "Retry queue", points: 5, done: false },
        ],
        startDate: "2026-12-19",
        targetDate: "2026-12-29",
      });
      const afterProgress = yield* Queue.take(updates);
      expect(
        afterProgress.threadProgress.find((item) => item.threadId === rootId)?.pointsTotal,
      ).toBe(8);

      const initiative = yield* service.upsertInitiative({
        title: "Q1 Checkout",
        startDate: "2026-12-15",
        targetDate: "2027-01-15",
        registeredThreadIds: [rootId],
      });
      expect(initiative.pointsTotal).toBe(8);
      expect(initiative.pointsCompleted).toBe(3);
      expect(initiative.percent).toBe(38);
      const afterInitiative = yield* Queue.take(updates);
      expect(afterInitiative.initiatives[0]?.percent).toBe(38);

      const toggled = yield* service.toggleCheckpoint({
        threadId: childId,
        checkpointId: ProgressCheckpointId.make("cp-2"),
        done: true,
      });
      expect(toggled.pointsCompleted).toBe(8);
      expect(toggled.percent).toBe(100);
      expect(toggled.status).toBe("completed");

      const rootRollup = yield* service.getThreadProgress(rootId);
      expect(rootRollup?.pointsCompleted).toBe(8);
      expect(rootRollup?.pointsTotal).toBe(8);
      expect(rootRollup?.percent).toBe(100);

      const snapshot = yield* service.getSnapshot;
      expect(snapshot.initiatives[0]?.percent).toBe(100);
      const afterToggle = yield* Queue.take(updates);
      expect(afterToggle.initiatives[0]?.percent).toBe(100);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects inverted date ranges and unknown checkpoints", () =>
    Effect.gen(function* () {
      const service = yield* RoadmapService.RoadmapService;

      const badRange = yield* service
        .upsertInitiative({
          title: "Broken Dates",
          startDate: "2027-01-20",
          targetDate: "2027-01-10",
        })
        .pipe(Effect.flip);
      expect(badRange.reason).toBe("invalid");

      const missingCheckpoint = yield* service
        .toggleCheckpoint({
          threadId: ThreadId.make("missing"),
          checkpointId: ProgressCheckpointId.make("cp-99"),
          done: true,
        })
        .pipe(Effect.flip);
      expect(missingCheckpoint.reason).toBe("not-found");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "adds checkpoints safely without wiping direct points, enforces point bounds, preserves checkpoint labels, and avoids broadcasting on reads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* RoadmapService.RoadmapService;
        const projectId = ProjectId.make("proj-acme");
        const directThread = ThreadId.make("thread-direct");
        const labelThread = ThreadId.make("thread-labels");

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          )
          VALUES
            (
              ${directThread}, ${projectId}, 'Direct Points Thread', 'codex', 'full-access', 'default',
              NULL, '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
              '{"lineage":{"parentThreadId":null,"relationshipToParent":null}}'
            ),
            (
              ${labelThread}, ${projectId}, 'Label Checkpoints Thread', 'codex', 'full-access', 'default',
              NULL, '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
              '{"lineage":{"parentThreadId":null,"relationshipToParent":null}}'
            )
        `;

        yield* service.updateThreadProgress({
          threadId: directThread,
          pointsTotal: 13,
          pointsCompleted: 5,
        });

        const afterAdd = yield* service.addCheckpoint({
          threadId: directThread,
          label: "Smoke test",
          points: 2,
        });
        expect(afterAdd.pointsCompleted).toBe(5);
        expect(afterAdd.pointsTotal).toBe(13);
        expect(afterAdd.checkpoints.map((cp) => cp.label)).toEqual(["Smoke test"]);

        const overflowErr = yield* service
          .updateThreadProgress({
            threadId: directThread,
            pointsTotal: 10,
            pointsCompleted: 20,
          })
          .pipe(Effect.flip);
        expect(overflowErr.reason).toBe("invalid");

        const lowered = yield* service.updateThreadProgress({
          threadId: directThread,
          pointsTotal: 3,
        });
        expect(lowered.pointsTotal).toBe(3);
        expect(lowered.pointsCompleted).toBe(3);

        yield* service.updateThreadProgress({
          threadId: directThread,
          pointsTotal: 8,
          pointsCompleted: 0,
          status: "in_progress",
        });
        const completed = yield* service.updateThreadProgress({
          threadId: directThread,
          status: "completed",
        });
        expect(completed.pointsCompleted).toBe(8);
        expect(completed.percent).toBe(100);

        const seededLabels = yield* service.updateThreadProgress({
          threadId: labelThread,
          checkpoints: [
            { label: "Alpha", points: 3, done: true },
            { label: "Beta", points: 5, done: false },
          ],
        });
        const alphaId = seededLabels.checkpoints[0]?.id;
        const prepended = yield* service.updateThreadProgress({
          threadId: labelThread,
          checkpoints: [
            { label: "Prep", points: 2 },
            { label: "Alpha", points: 3 },
            { label: "Beta", points: 5 },
          ],
        });
        expect(prepended.checkpoints.map((cp) => ({ label: cp.label, done: cp.done }))).toEqual([
          { label: "Prep", done: false },
          { label: "Alpha", done: true },
          { label: "Beta", done: false },
        ]);
        expect(prepended.checkpoints[1]?.id).toBe(alphaId);

        const updates = yield* Queue.unbounded<RoadmapSnapshot>();
        const subscribed = yield* Deferred.make<void>();
        yield* service.changes.pipe(
          Stream.runForEach((snapshot) =>
            Queue.offer(updates, snapshot).pipe(
              Effect.andThen(Deferred.succeed(subscribed, undefined)),
            ),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);
        yield* Queue.take(updates);

        yield* service.getSnapshot;
        yield* service.getThreadProgress(directThread);
        const queuedAfterReads = yield* Queue.size(updates);
        expect(queuedAfterReads).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "enforces self-loop and transitive cycle refusal for thread and initiative dependencies, allows diamonds, deletes checkpoints cleanly, and keeps schedule-only updates unmanaged",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* RoadmapService.RoadmapService;
        const projectId = ProjectId.make("proj-acme");
        const threadA = ThreadId.make("thread-a");
        const threadB = ThreadId.make("thread-b");
        const threadC = ThreadId.make("thread-c");
        const parentUnscored = ThreadId.make("thread-parent");
        const childDone = ThreadId.make("thread-child-done");

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          )
          VALUES
            (${threadA}, ${projectId}, 'Thread A', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
            (${threadB}, ${projectId}, 'Thread B', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
            (${threadC}, ${projectId}, 'Thread C', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
            (${parentUnscored}, ${projectId}, 'Parent Rollup', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
            (${childDone}, ${projectId}, 'Completed Child', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":"thread-parent","relationshipToParent":"subagent"}}')
        `;

        yield* service.updateThreadProgress({
          threadId: threadA,
          pointsTotal: 5,
          pointsCompleted: 2,
          startDate: "2026-12-18",
          targetDate: "2026-12-28",
        });
        yield* service.updateThreadProgress({
          threadId: threadB,
          pointsTotal: 5,
          pointsCompleted: 0,
          startDate: "2026-12-25",
          targetDate: "2027-01-04",
          dependsOnThreadIds: [threadA],
        });
        yield* service.updateThreadProgress({
          threadId: threadC,
          pointsTotal: 8,
          pointsCompleted: 0,
          startDate: "2027-01-01",
          targetDate: "2027-01-12",
          dependsOnThreadIds: [threadB, threadA],
        });

        const threadSelfLoop = yield* service
          .updateThreadProgress({ threadId: threadA, dependsOnThreadIds: [threadA] })
          .pipe(Effect.flip);
        expect(threadSelfLoop.reason).toBe("invalid");

        const threadTransitiveCycle = yield* service
          .updateThreadProgress({ threadId: threadA, dependsOnThreadIds: [threadC] })
          .pipe(Effect.flip);
        expect(threadTransitiveCycle.reason).toBe("invalid");
        expect(threadTransitiveCycle.detail).toContain("Circular");

        const init1 = yield* service.upsertInitiative({
          title: "Phase 1",
          startDate: "2026-12-15",
          targetDate: "2026-12-30",
        });
        const init2 = yield* service.upsertInitiative({
          title: "Phase 2",
          startDate: "2026-12-28",
          targetDate: "2027-01-10",
          dependsOnInitiativeIds: [init1.id],
        });
        const init3 = yield* service.upsertInitiative({
          title: "Phase 3",
          startDate: "2027-01-08",
          targetDate: "2027-01-20",
          dependsOnInitiativeIds: [init2.id, init1.id],
        });
        expect(init2.slip?.maxSlipDays).toBe(2);
        expect([...init3.dependsOnInitiativeIds].toSorted()).toEqual(
          [init1.id, init2.id].toSorted(),
        );

        const initSelfLoop = yield* service
          .upsertInitiative({
            id: init1.id,
            title: init1.title,
            startDate: init1.startDate,
            targetDate: init1.targetDate,
            dependsOnInitiativeIds: [init1.id],
          })
          .pipe(Effect.flip);
        expect(initSelfLoop.reason).toBe("invalid");

        const initTransitiveCycle = yield* service
          .upsertInitiative({
            id: init1.id,
            title: init1.title,
            startDate: init1.startDate,
            targetDate: init1.targetDate,
            dependsOnInitiativeIds: [init3.id],
          })
          .pipe(Effect.flip);
        expect(initTransitiveCycle.reason).toBe("invalid");
        expect(initTransitiveCycle.detail).toContain("Circular");

        const withCheckpoints = yield* service.updateThreadProgress({
          threadId: threadB,
          checkpoints: [
            { id: "cp-a", label: "First", points: 3, done: true },
            { id: "cp-b", label: "Second", points: 5, done: false },
          ],
        });
        expect(withCheckpoints.dependsOnThreadIds).toEqual([threadA]);
        const afterDelete = yield* service.deleteCheckpoint({
          threadId: threadB,
          checkpointId: ProgressCheckpointId.make("cp-b"),
        });
        expect(afterDelete.checkpoints.map((cp) => cp.label)).toEqual(["First"]);
        expect(afterDelete.pointsTotal).toBe(3);
        expect(afterDelete.pointsCompleted).toBe(3);
        expect(afterDelete.status).toBe("completed");
        expect(afterDelete.dependsOnThreadIds).toEqual([threadA]);

        yield* service.updateThreadProgress({
          threadId: childDone,
          pointsTotal: 5,
          pointsCompleted: 5,
          status: "completed",
        });
        const rescheduledParent = yield* service.updateThreadProgress({
          threadId: parentUnscored,
          startDate: "2026-12-16",
          targetDate: "2026-12-27",
        });
        expect(rescheduledParent.managed).toBe(false);
        expect(rescheduledParent.status).toBe("completed");
        expect(rescheduledParent.startDate).toBe("2026-12-16");
        expect(rescheduledParent.targetDate).toBe("2026-12-27");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "promotes previously scheduled/linked threads to managed on agent score report, respects explicit opt-out, and preserves 0-point completed status on drag/link",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* RoadmapService.RoadmapService;
        const projectId = ProjectId.make("proj-acme");
        const scheduledFirst = ThreadId.make("thread-scheduled-first");
        const zeroDone = ThreadId.make("thread-zero-done");
        const downstream = ThreadId.make("thread-downstream-zero");

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          )
          VALUES
            (${scheduledFirst}, ${projectId}, 'Scheduled First', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
            (${zeroDone}, ${projectId}, 'Zero Point Done', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
            (${downstream}, ${projectId}, 'Downstream Thread', 'codex', 'full-access', 'default', NULL, '2026-12-15T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL, '{"lineage":{"parentThreadId":null}}')
        `;

        const scheduled = yield* service.updateThreadProgress({
          threadId: scheduledFirst,
          startDate: "2026-12-18",
          targetDate: "2026-12-29",
        });
        expect(scheduled.managed).toBe(false);
        expect(scheduled.hasScore).toBe(false);

        const promoted = yield* service.updateThreadProgress({
          threadId: scheduledFirst,
          pointsTotal: 8,
          pointsCompleted: 3,
          checkpoints: [{ label: "Spec", points: 3, done: true }],
        });
        expect(promoted.managed).toBe(true);
        expect(promoted.hasScore).toBe(true);
        expect(promoted.pointsTotal).toBe(8);

        const stopped = yield* service.updateThreadProgress({
          threadId: scheduledFirst,
          managed: false,
        });
        expect(stopped.managed).toBe(false);
        expect(stopped.hasScore).toBe(false);

        const completedZero = yield* service.updateThreadProgress({
          threadId: zeroDone,
          pointsTotal: 0,
          pointsCompleted: 0,
          status: "completed",
          startDate: "2026-12-15",
          targetDate: "2026-12-20",
        });
        expect(completedZero.status).toBe("completed");
        expect(completedZero.percent).toBe(100);

        yield* service.updateThreadProgress({
          threadId: downstream,
          pointsTotal: 5,
          pointsCompleted: 0,
          startDate: "2026-12-18",
          targetDate: "2026-12-28",
          dependsOnThreadIds: [zeroDone],
        });

        const movedZero = yield* service.updateThreadProgress({
          threadId: zeroDone,
          startDate: "2026-12-16",
          targetDate: "2026-12-21",
        });
        expect(movedZero.status).toBe("completed");
        expect(movedZero.percent).toBe(100);

        const linkedZero = yield* service.updateThreadProgress({
          threadId: zeroDone,
          dependsOnThreadIds: [scheduledFirst],
        });
        expect(linkedZero.status).toBe("completed");
        expect(linkedZero.percent).toBe(100);

        const downstreamRollup = yield* service.getThreadProgress(downstream);
        expect(downstreamRollup?.slip).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
