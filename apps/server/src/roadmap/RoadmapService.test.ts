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
});
