import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  ProgressCheckpointId,
  ProjectId,
  ProviderInstanceId,
  RoadmapInitiativeId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as RoadmapService from "../../../roadmap/RoadmapService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell, liveThreads } from "../../McpToolAccess.testkit.ts";
import * as RoadmapHandlers from "./handlers.ts";
import { RoadmapToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("env:roadmap");
const projectId = ProjectId.make("proj:roadmap");
const callerThreadId = ThreadId.make("thread:roadmap-caller");
const peerThreadId = ThreadId.make("thread:roadmap-peer");
const deletedThreadId = ThreadId.make("thread:roadmap-deleted");
const missingThreadId = ThreadId.make("thread:roadmap-missing");

const makeLayer = (options?: {
  readonly callerLinkOrigin?: OrchestrationV2LinkOrigin;
  readonly shells?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell | null>;
}) => {
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-roadmap-mcp-",
    name: "mcp-roadmap-handlers",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false, roadmapProgress: true },
    },
  });
  const defaultShells = new Map<ThreadId, OrchestrationV2ThreadShell | null>([
    [
      callerThreadId,
      {
        ...liveThreadShell(callerThreadId),
        ...(options?.callerLinkOrigin !== undefined
          ? { linkOrigin: options.callerLinkOrigin }
          : {}),
      },
    ],
    [peerThreadId, liveThreadShell(peerThreadId)],
    [
      deletedThreadId,
      {
        ...liveThreadShell(deletedThreadId),
        deletedAt: DateTime.makeUnsafe("2026-12-25T10:00:00.000Z"),
      },
    ],
  ]);
  const shells = options?.shells ?? defaultShells;
  const withThreads = Layer.provideMerge(
    liveThreads({
      getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
    }),
    base,
  );
  const deps = Layer.mergeAll(
    RoadmapService.layer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:roadmap",
      thread: {
        threadId: callerThreadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "session:roadmap",
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(withThreads, NodeCrypto.layer)));

  return Layer.mergeAll(
    deps,
    McpToolAccess.HandlersLayer.layer(RoadmapHandlers.layer).pipe(Layer.provide(deps)),
  );
};

describe("Roadmap MCP toolkit", () => {
  it.effect(
    "lets agents self-report scores, toggle checkpoints, and register shared initiatives",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          )
          VALUES
            (
              ${callerThreadId}, ${projectId}, 'Checkout API', 'codex', 'full-access', 'default',
              NULL, '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
              '{"lineage":{"parentThreadId":null}}'
            ),
            (
              ${peerThreadId}, ${projectId}, 'Checkout UI', 'codex', 'full-access', 'default',
              NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
              '{"lineage":{"parentThreadId":null}}'
            )
        `;

        const toolkit = yield* RoadmapToolkit;

        const updatedItems = yield* toolkit
          .handle("t3_thread_progress_update", {
            checkpoints: [
              { id: "cp-schema", label: "Contracts & SQLite", points: 5, done: true },
              { id: "cp-ui", label: "Gantt UI", points: 8, done: false },
            ],
            scoreLabel: "pts",
            startDate: "2026-12-20",
            targetDate: "2027-01-05",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(updatedItems.at(-1)?.isFailure).toBe(false);
        expect(updatedItems.at(-1)?.result).toMatchObject({
          threadId: callerThreadId,
          pointsTotal: 13,
          pointsCompleted: 5,
        });

        yield* toolkit
          .handle("t3_thread_progress_update", {
            threadId: peerThreadId,
            pointsTotal: 8,
            pointsCompleted: 8,
            status: "completed",
          })
          .pipe(Stream.unwrap, Stream.runCollect);

        const createdItems = yield* toolkit
          .handle("t3_roadmap_manage", {
            action: "create",
            initiativeId: RoadmapInitiativeId.make("init-q1-launch"),
            title: "Q1 Platform Launch",
            description: "Multi-thread coordinated rollout",
            startDate: "2026-12-15",
            targetDate: "2027-01-20",
            threadIds: [callerThreadId],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(createdItems.at(-1)?.isFailure).toBe(false);
        expect(createdItems.at(-1)?.result).toMatchObject({
          initiative: {
            id: RoadmapInitiativeId.make("init-q1-launch"),
            pointsTotal: 13,
            pointsCompleted: 5,
          },
        });

        const registeredItems = yield* toolkit
          .handle("t3_roadmap_manage", {
            action: "register_threads",
            initiativeId: RoadmapInitiativeId.make("init-q1-launch"),
            threadIds: [peerThreadId],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(registeredItems.at(-1)?.isFailure).toBe(false);
        expect(registeredItems.at(-1)?.result).toMatchObject({
          initiative: {
            pointsTotal: 21,
            pointsCompleted: 13,
            percent: 62,
          },
        });

        const toggledItems = yield* toolkit
          .handle("t3_thread_progress_update", {
            toggleCheckpointId: ProgressCheckpointId.make("cp-ui"),
            toggleCheckpointDone: true,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(toggledItems.at(-1)?.isFailure).toBe(false);
        expect(toggledItems.at(-1)?.result).toMatchObject({
          pointsCompleted: 13,
          percent: 100,
        });

        const fetchedItems = yield* toolkit
          .handle("t3_thread_progress_get", {})
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(fetchedItems.at(-1)?.isFailure).toBe(false);
        expect(fetchedItems.at(-1)?.result).toMatchObject({
          progress: { percent: 100 },
          initiatives: [
            expect.objectContaining({
              id: RoadmapInitiativeId.make("init-q1-launch"),
              percent: 100,
            }),
          ],
        });

        const depUpdated = yield* toolkit
          .handle("t3_thread_progress_update", {
            dependsOnThreadIds: [peerThreadId],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(depUpdated.at(-1)?.isFailure).toBe(false);
        expect(depUpdated.at(-1)?.result).toMatchObject({
          dependsOnThreadIds: [peerThreadId],
        });

        const threadCycleRefused = yield* toolkit
          .handle("t3_thread_progress_update", {
            threadId: peerThreadId,
            dependsOnThreadIds: [callerThreadId],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(threadCycleRefused.at(-1)?.isFailure).toBe(true);

        const missingDepRefused = yield* toolkit
          .handle("t3_thread_progress_update", {
            dependsOnThreadIds: [missingThreadId],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(missingDepRefused.at(-1)?.isFailure).toBe(true);

        const phaseTwo = yield* toolkit
          .handle("t3_roadmap_manage", {
            action: "create",
            initiativeId: RoadmapInitiativeId.make("init-q2-followup"),
            title: "Q2 Follow-up",
            startDate: "2027-01-10",
            targetDate: "2027-02-01",
            dependsOnInitiativeIds: [RoadmapInitiativeId.make("init-q1-launch")],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(phaseTwo.at(-1)?.isFailure).toBe(false);
        expect(phaseTwo.at(-1)?.result).toMatchObject({
          initiative: {
            dependsOnInitiativeIds: [RoadmapInitiativeId.make("init-q1-launch")],
            slip: {
              atRisk: true,
              maxSlipDays: 10,
              blockingPredecessorIds: ["init-q1-launch"],
            },
          },
        });

        const initCycleRefused = yield* toolkit
          .handle("t3_roadmap_manage", {
            action: "update",
            initiativeId: RoadmapInitiativeId.make("init-q1-launch"),
            dependsOnInitiativeIds: [RoadmapInitiativeId.make("init-q2-followup")],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(initCycleRefused.at(-1)?.isFailure).toBe(true);

        const combinedToggle = yield* toolkit
          .handle("t3_thread_progress_update", {
            toggleCheckpointId: ProgressCheckpointId.make("cp-ui"),
            toggleCheckpointDone: false,
            dependsOnThreadIds: [],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(combinedToggle.at(-1)?.isFailure).toBe(false);
        expect(combinedToggle.at(-1)?.result).toMatchObject({
          pointsCompleted: 5,
          dependsOnThreadIds: [],
        });

        const combinedToggleCycle = yield* toolkit
          .handle("t3_thread_progress_update", {
            toggleCheckpointId: ProgressCheckpointId.make("cp-ui"),
            toggleCheckpointDone: true,
            dependsOnThreadIds: [callerThreadId],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(combinedToggleCycle.at(-1)?.isFailure).toBe(true);
        const afterFailedCombined = yield* toolkit
          .handle("t3_thread_progress_get", {})
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(afterFailedCombined.at(-1)?.result).toMatchObject({
          progress: {
            pointsCompleted: 5,
            dependsOnThreadIds: [],
          },
        });
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "refuses fenced linked callers overwriting other threads or mutating roadmaps, and refuses missing/deleted threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          )
          VALUES
            (
              ${callerThreadId}, ${projectId}, 'Linked Caller', 'codex', 'full-access', 'default',
              NULL, '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
              '{"lineage":{"parentThreadId":null}}'
            ),
            (
              ${peerThreadId}, ${projectId}, 'Local Peer', 'codex', 'full-access', 'default',
              NULL, '2026-12-19T00:00:00.000Z', '2026-12-25T00:00:00.000Z', NULL, NULL,
              '{"lineage":{"parentThreadId":null}}'
            )
        `;

        const toolkit = yield* RoadmapToolkit;

        const crossLinkWrite = yield* toolkit
          .handle("t3_thread_progress_update", {
            threadId: peerThreadId,
            pointsTotal: 10,
            pointsCompleted: 10,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(crossLinkWrite.at(-1)?.isFailure).toBe(true);

        const missingWrite = yield* toolkit
          .handle("t3_thread_progress_update", {
            threadId: missingThreadId,
            pointsTotal: 5,
            pointsCompleted: 1,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(missingWrite.at(-1)?.isFailure).toBe(true);

        const deletedWrite = yield* toolkit
          .handle("t3_thread_progress_update", {
            threadId: deletedThreadId,
            pointsTotal: 5,
            pointsCompleted: 1,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(deletedWrite.at(-1)?.isFailure).toBe(true);

        const linkedRoadmapWrite = yield* toolkit
          .handle("t3_roadmap_manage", {
            action: "create",
            title: "Unauthorized Roadmap",
            startDate: "2026-12-20",
            targetDate: "2027-01-10",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(linkedRoadmapWrite.at(-1)?.isFailure).toBe(true);

        const linkedRoadmapRead = yield* toolkit
          .handle("t3_roadmap_manage", {
            action: "list",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(linkedRoadmapRead.at(-1)?.isFailure).toBe(false);
      }).pipe(
        Effect.provide(
          makeLayer({
            callerLinkOrigin: {
              sessionId: "session:laptop",
              label: "Laptop",
              access: "approval-required",
            },
          }),
        ),
      ),
  );
});
