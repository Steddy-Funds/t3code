import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as RoadmapService from "../roadmap/RoadmapService.ts";
import { handlerGroup } from "./handlerGroup.ts";

export const roadmapHandlers = Effect.gen(function* () {
  const roadmap = yield* RoadmapService.RoadmapService;

  return handlerGroup<`roadmap.${string}`>()({
    [WS_METHODS.roadmapSubscribe]: (_input) => roadmap.changes,
    [WS_METHODS.roadmapGetThreadProgress]: (input) =>
      Effect.annotateCurrentSpan({ "thread.id": input.threadId }).pipe(
        Effect.andThen(roadmap.getThreadProgress(input.threadId)),
      ),
    [WS_METHODS.roadmapUpdateThreadProgress]: (input) =>
      Effect.annotateCurrentSpan({ "thread.id": input.threadId }).pipe(
        Effect.andThen(roadmap.updateThreadProgress(input)),
      ),
    [WS_METHODS.roadmapAddCheckpoint]: (input) =>
      Effect.annotateCurrentSpan({ "thread.id": input.threadId }).pipe(
        Effect.andThen(roadmap.addCheckpoint(input)),
      ),
    [WS_METHODS.roadmapToggleCheckpoint]: (input) =>
      Effect.annotateCurrentSpan({
        "thread.id": input.threadId,
        "checkpoint.id": input.checkpointId,
      }).pipe(Effect.andThen(roadmap.toggleCheckpoint(input))),
    [WS_METHODS.roadmapDeleteCheckpoint]: (input) =>
      Effect.annotateCurrentSpan({
        "thread.id": input.threadId,
        "checkpoint.id": input.checkpointId,
      }).pipe(Effect.andThen(roadmap.deleteCheckpoint(input))),
    [WS_METHODS.roadmapUpsertInitiative]: (input) =>
      Effect.annotateCurrentSpan({ "roadmap.initiative_id": input.id ?? "new" }).pipe(
        Effect.andThen(roadmap.upsertInitiative(input)),
      ),
    [WS_METHODS.roadmapDeleteInitiative]: (input) =>
      Effect.annotateCurrentSpan({ "roadmap.initiative_id": input.initiativeId }).pipe(
        Effect.andThen(roadmap.deleteInitiative(input)),
      ),
    [WS_METHODS.roadmapSetInitiativeThreads]: (input) =>
      Effect.annotateCurrentSpan({ "roadmap.initiative_id": input.initiativeId }).pipe(
        Effect.andThen(roadmap.setInitiativeThreads(input)),
      ),
  });
});
