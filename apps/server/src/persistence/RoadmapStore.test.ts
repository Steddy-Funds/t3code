import { describe, expect, it } from "@effect/vitest";
import { ProgressCheckpointId, ProjectId, RoadmapInitiativeId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "./Sqlite.ts";
import * as RoadmapStore from "./RoadmapStore.ts";

const layerTest = RoadmapStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

describe("RoadmapStore", () => {
  it.effect("runs schema migration idempotently and persists progress + initiatives", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* RoadmapStore.RoadmapStore;

      yield* RoadmapStore.migrateRoadmapSchema(sql);
      yield* RoadmapStore.migrateRoadmapSchema(sql);

      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");
      const initiativeId = RoadmapInitiativeId.make("init-q1");

      yield* store.upsertThreadProgress({
        threadId: threadA,
        managed: true,
        pointsTotal: 13,
        pointsCompleted: 8,
        scoreLabel: "story pts",
        status: "in_progress",
        checkpoints: [
          {
            id: ProgressCheckpointId.make("cp-1"),
            label: "API schema",
            points: 5,
            done: true,
            completedAt: "2026-12-20T12:00:00.000Z",
          },
          {
            id: ProgressCheckpointId.make("cp-2"),
            label: "UI integration",
            points: 8,
            done: false,
            completedAt: null,
          },
        ],
        startDate: "2026-12-18",
        targetDate: "2026-12-30",
        updatedAt: "2026-12-25T10:00:00.000Z",
      });

      const fetchedProgress = yield* store.getThreadProgress(threadA);
      expect(Option.isSome(fetchedProgress)).toBe(true);
      if (Option.isSome(fetchedProgress)) {
        expect(fetchedProgress.value.managed).toBe(true);
        expect(fetchedProgress.value.pointsTotal).toBe(13);
        expect(fetchedProgress.value.pointsCompleted).toBe(8);
        expect(fetchedProgress.value.scoreLabel).toBe("story pts");
        expect(fetchedProgress.value.checkpoints).toHaveLength(2);
        expect(fetchedProgress.value.checkpoints[0]?.done).toBe(true);
      }

      yield* store.upsertInitiative({
        id: initiativeId,
        title: "Q1 Checkout Rewrite",
        description: "End-to-end payment modernization",
        startDate: "2026-12-15",
        targetDate: "2027-01-20",
        status: "active",
        scoreLabel: "pts",
        registeredThreadIds: [threadA, threadB, threadA],
        createdAt: "2026-12-15T09:00:00.000Z",
        updatedAt: "2026-12-25T10:00:00.000Z",
      });

      const initiatives = yield* store.listInitiatives;
      expect(initiatives).toHaveLength(1);
      expect(initiatives[0]?.registeredThreadIds).toEqual([threadA, threadB]);

      yield* store.setInitiativeThreads(initiativeId, [threadB], "2026-12-25T11:00:00.000Z");
      const updated = yield* store.getInitiative(initiativeId);
      expect(Option.getOrNull(updated)?.registeredThreadIds).toEqual([threadB]);

      const deleted = yield* store.deleteInitiative(initiativeId);
      expect(deleted).toBe(true);
      expect(yield* store.listInitiatives).toHaveLength(0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "reads parent-child lineage from orchestration_v2_projection_threads excluding deleted rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* RoadmapStore.RoadmapStore;
        const projectId = ProjectId.make("proj-1");

        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        )
        VALUES
          (
            'root-1', ${projectId}, 'Checkout Coordinator', 'codex', 'full-access', 'default',
            NULL, '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
            '{"lineage":{"parentThreadId":null,"relationshipToParent":null}}'
          ),
          (
            'child-1', ${projectId}, 'Stripe Webhook Worker', 'codex', 'full-access', 'default',
            NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T01:00:00.000Z', NULL, NULL,
            '{"lineage":{"parentThreadId":"root-1","relationshipToParent":"subagent"}}'
          ),
          (
            'fork-1', ${projectId}, 'Exploratory Fork', 'codex', 'full-access', 'default',
            NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T01:30:00.000Z', NULL, NULL,
            '{"lineage":{"parentThreadId":"root-1","relationshipToParent":"fork"}}'
          ),
          (
            'side-1', ${projectId}, 'Side Chat', 'codex', 'full-access', 'default',
            NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T01:45:00.000Z', NULL, NULL,
            '{"lineage":{"parentThreadId":"root-1","relationshipToParent":"fork","sideChat":true}}'
          ),
          (
            'deleted-1', ${projectId}, 'Removed Draft', 'codex', 'full-access', 'default',
            NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T02:00:00.000Z', NULL, '2026-12-25T02:00:00.000Z',
            '{"lineage":{"parentThreadId":"root-1","relationshipToParent":"subagent"}}'
          )
      `;

        const nodes = yield* store.listThreadLineageNodes;
        expect(nodes.map((node) => ({ id: node.threadId, parent: node.parentThreadId }))).toEqual([
          { id: ThreadId.make("root-1"), parent: null },
          { id: ThreadId.make("child-1"), parent: ThreadId.make("root-1") },
          { id: ThreadId.make("fork-1"), parent: null },
          { id: ThreadId.make("side-1"), parent: null },
        ]);
      }).pipe(Effect.provide(layerTest)),
  );
});
