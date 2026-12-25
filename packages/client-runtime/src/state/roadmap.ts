import {
  type RoadmapInitiativeSummary,
  type RoadmapSnapshot,
  type ThreadId,
  type ThreadProgressRollup,
  WS_METHODS,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function threadProgressFromSnapshot(
  snapshot: RoadmapSnapshot | null,
  threadId: ThreadId,
): ThreadProgressRollup | null {
  if (snapshot === null) return null;
  return snapshot.threadProgress.find((item) => item.threadId === threadId) ?? null;
}

export function initiativesForThread(
  snapshot: RoadmapSnapshot | null,
  threadId: ThreadId,
): ReadonlyArray<RoadmapInitiativeSummary> {
  if (snapshot === null) return [];
  const rollup = threadProgressFromSnapshot(snapshot, threadId);
  if (rollup === null || rollup.initiativeIds.length === 0) return [];
  const idSet = new Set(rollup.initiativeIds);
  return snapshot.initiatives.filter((initiative) => idSet.has(initiative.id));
}

export function createRoadmapEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    snapshot: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:roadmap:snapshot",
      tag: WS_METHODS.roadmapSubscribe,
    }),
    updateThreadProgress: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:update-thread-progress",
      tag: WS_METHODS.roadmapUpdateThreadProgress,
    }),
    addCheckpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:add-checkpoint",
      tag: WS_METHODS.roadmapAddCheckpoint,
    }),
    toggleCheckpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:toggle-checkpoint",
      tag: WS_METHODS.roadmapToggleCheckpoint,
    }),
    deleteCheckpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:delete-checkpoint",
      tag: WS_METHODS.roadmapDeleteCheckpoint,
    }),
    upsertInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:upsert-initiative",
      tag: WS_METHODS.roadmapUpsertInitiative,
    }),
    deleteInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:delete-initiative",
      tag: WS_METHODS.roadmapDeleteInitiative,
    }),
    setInitiativeThreads: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:roadmap:set-initiative-threads",
      tag: WS_METHODS.roadmapSetInitiativeThreads,
    }),
  };
}
