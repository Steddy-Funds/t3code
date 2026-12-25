import { OrchestratorMcpFailure, type RoadmapError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as RoadmapService from "../../../roadmap/RoadmapService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { RoadmapToolkit } from "./tools.ts";

const roadmapFailure = (error: RoadmapError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "invalid" || error.reason === "not-found"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const resolveThreadId = Effect.fn("RoadmapHandlers.resolveThreadId")(function* (
  requested: ThreadId | undefined,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = requested ?? scope.thread?.threadId;
  if (threadId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "target_required",
      message: "Pass threadId: this MCP client is not running inside a T3 thread.",
    });
  }
  return threadId;
});

export const layer = McpToolAccess.toLayer(
  RoadmapToolkit,
  Effect.gen(function* () {
    const roadmap = yield* RoadmapService.RoadmapService;

    return {
      t3_thread_progress_update: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const threadId = yield* resolveThreadId(input.threadId);
          if (input.toggleCheckpointId !== undefined) {
            if (input.toggleCheckpointDone === undefined) {
              return yield* invalidRequest(
                "`toggleCheckpointDone` is required when `toggleCheckpointId` is passed.",
              );
            }
            return yield* roadmap
              .toggleCheckpoint({
                threadId,
                checkpointId: input.toggleCheckpointId,
                done: input.toggleCheckpointDone,
              })
              .pipe(Effect.mapError(roadmapFailure));
          }
          return yield* roadmap
            .updateThreadProgress({
              threadId,
              ...(input.managed !== undefined ? { managed: input.managed } : {}),
              ...(input.pointsTotal !== undefined ? { pointsTotal: input.pointsTotal } : {}),
              ...(input.pointsCompleted !== undefined
                ? { pointsCompleted: input.pointsCompleted }
                : {}),
              ...(input.scoreLabel !== undefined ? { scoreLabel: input.scoreLabel } : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
              ...(input.checkpoints !== undefined ? { checkpoints: input.checkpoints } : {}),
              ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
              ...(input.targetDate !== undefined ? { targetDate: input.targetDate } : {}),
            })
            .pipe(Effect.mapError(roadmapFailure));
        }),
      ),
      t3_thread_progress_get: McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const threadId = yield* resolveThreadId(input.threadId);
          const snapshot = yield* roadmap.getSnapshot.pipe(Effect.mapError(roadmapFailure));
          const progress =
            snapshot.threadProgress.find((item) => item.threadId === threadId) ?? null;
          const initiativeIdSet = new Set(progress?.initiativeIds ?? []);
          const initiatives = snapshot.initiatives.filter((item) => initiativeIdSet.has(item.id));
          return { progress, initiatives };
        }),
      ),
      t3_roadmap_manage: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          switch (input.action) {
            case "list": {
              const snapshot = yield* roadmap.getSnapshot.pipe(Effect.mapError(roadmapFailure));
              return { initiatives: snapshot.initiatives };
            }
            case "get": {
              if (input.initiativeId === undefined) {
                return yield* invalidRequest("`initiativeId` is required for `get`.");
              }
              const snapshot = yield* roadmap.getSnapshot.pipe(Effect.mapError(roadmapFailure));
              const initiative =
                snapshot.initiatives.find((item) => item.id === input.initiativeId) ?? null;
              return { initiative };
            }
            case "create": {
              if (
                input.title === undefined ||
                input.startDate === undefined ||
                input.targetDate === undefined
              ) {
                return yield* invalidRequest(
                  "`title`, `startDate`, and `targetDate` are required for `create`.",
                );
              }
              const initiative = yield* roadmap
                .upsertInitiative({
                  ...(input.initiativeId !== undefined ? { id: input.initiativeId } : {}),
                  title: input.title,
                  ...(input.description !== undefined ? { description: input.description } : {}),
                  startDate: input.startDate,
                  targetDate: input.targetDate,
                  ...(input.status !== undefined ? { status: input.status } : {}),
                  ...(input.scoreLabel !== undefined ? { scoreLabel: input.scoreLabel } : {}),
                  ...(input.threadIds !== undefined
                    ? { registeredThreadIds: input.threadIds }
                    : {}),
                })
                .pipe(Effect.mapError(roadmapFailure));
              return { initiative };
            }
            case "update": {
              if (input.initiativeId === undefined) {
                return yield* invalidRequest("`initiativeId` is required for `update`.");
              }
              const snapshot = yield* roadmap.getSnapshot.pipe(Effect.mapError(roadmapFailure));
              const existing = snapshot.initiatives.find((item) => item.id === input.initiativeId);
              if (existing === undefined) {
                return yield* invalidRequest(`Initiative ${input.initiativeId} was not found.`);
              }
              const initiative = yield* roadmap
                .upsertInitiative({
                  id: existing.id,
                  title: input.title ?? existing.title,
                  description:
                    input.description !== undefined ? input.description : existing.description,
                  startDate: input.startDate ?? existing.startDate,
                  targetDate: input.targetDate ?? existing.targetDate,
                  status: input.status ?? existing.status,
                  scoreLabel:
                    input.scoreLabel !== undefined ? input.scoreLabel : existing.scoreLabel,
                  ...(input.threadIds !== undefined
                    ? { registeredThreadIds: input.threadIds }
                    : {}),
                })
                .pipe(Effect.mapError(roadmapFailure));
              return { initiative };
            }
            case "delete": {
              if (input.initiativeId === undefined) {
                return yield* invalidRequest("`initiativeId` is required for `delete`.");
              }
              yield* roadmap
                .deleteInitiative({ initiativeId: input.initiativeId })
                .pipe(Effect.mapError(roadmapFailure));
              return { deleted: true };
            }
            case "register_threads": {
              if (input.initiativeId === undefined) {
                return yield* invalidRequest("`initiativeId` is required for `register_threads`.");
              }
              const threadIds =
                input.threadIds ??
                (scope.thread?.threadId !== undefined ? [scope.thread.threadId] : []);
              if (threadIds.length === 0) {
                return yield* invalidRequest(
                  "Pass `threadIds`, or call from inside a T3 thread to register it.",
                );
              }
              const initiative = yield* roadmap
                .setInitiativeThreads({
                  initiativeId: input.initiativeId,
                  addThreadIds: threadIds,
                })
                .pipe(Effect.mapError(roadmapFailure));
              return { initiative };
            }
            case "unregister_threads": {
              if (input.initiativeId === undefined) {
                return yield* invalidRequest(
                  "`initiativeId` is required for `unregister_threads`.",
                );
              }
              const threadIds =
                input.threadIds ??
                (scope.thread?.threadId !== undefined ? [scope.thread.threadId] : []);
              if (threadIds.length === 0) {
                return yield* invalidRequest(
                  "Pass `threadIds`, or call from inside a T3 thread to unregister it.",
                );
              }
              const initiative = yield* roadmap
                .setInitiativeThreads({
                  initiativeId: input.initiativeId,
                  removeThreadIds: threadIds,
                })
                .pipe(Effect.mapError(roadmapFailure));
              return { initiative };
            }
          }
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof RoadmapToolkit.tools>;
  }),
);
