import {
  createRoadmapEnvironmentAtoms,
  initiativesForThread,
  threadProgressFromSnapshot,
} from "@t3tools/client-runtime/state/roadmap";
import type {
  EnvironmentId,
  RoadmapInitiativeSummary,
  RoadmapSnapshot,
  ThreadId,
  ThreadProgressRollup,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironment, useEnvironments } from "./environments";
import { useEnvironmentQuery } from "./query";

export const roadmapEnvironment = createRoadmapEnvironmentAtoms(connectionAtomRuntime);

const NULL_ROLLUP_ATOM = Atom.make<ThreadProgressRollup | null>(null).pipe(
  Atom.withLabel("roadmap-thread-progress:none"),
);

function sameStringArray(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function sameCheckpoints(
  a: ThreadProgressRollup["checkpoints"],
  b: ThreadProgressRollup["checkpoints"],
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (
      left.id !== right.id ||
      left.label !== right.label ||
      left.points !== right.points ||
      left.done !== right.done
    ) {
      return false;
    }
  }
  return true;
}

function sameSlip(a: ThreadProgressRollup["slip"], b: ThreadProgressRollup["slip"]): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (
    a.atRisk !== b.atRisk ||
    a.maxSlipDays !== b.maxSlipDays ||
    !sameStringArray(a.blockingPredecessorIds, b.blockingPredecessorIds) ||
    a.causes.length !== b.causes.length
  ) {
    return false;
  }
  for (let index = 0; index < a.causes.length; index += 1) {
    const left = a.causes[index]!;
    const right = b.causes[index]!;
    if (
      left.predecessorId !== right.predecessorId ||
      left.kind !== right.kind ||
      left.slipDays !== right.slipDays ||
      left.predecessorTargetDate !== right.predecessorTargetDate ||
      left.predecessorTitle !== right.predecessorTitle
    ) {
      return false;
    }
  }
  return true;
}

function sameRollupSummary(
  a: ThreadProgressRollup | null,
  b: ThreadProgressRollup | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.threadId === b.threadId &&
    a.hasScore === b.hasScore &&
    a.managed === b.managed &&
    a.status === b.status &&
    a.pointsTotal === b.pointsTotal &&
    a.pointsCompleted === b.pointsCompleted &&
    a.ownPointsTotal === b.ownPointsTotal &&
    a.ownPointsCompleted === b.ownPointsCompleted &&
    a.percent === b.percent &&
    a.scoreLabel === b.scoreLabel &&
    a.startDate === b.startDate &&
    a.targetDate === b.targetDate &&
    a.checkpointsTotal === b.checkpointsTotal &&
    a.checkpointsCompleted === b.checkpointsCompleted &&
    a.updatedAt === b.updatedAt &&
    a.childContributions.length === b.childContributions.length &&
    sameStringArray(a.initiativeIds, b.initiativeIds) &&
    sameStringArray(a.dependsOnThreadIds, b.dependsOnThreadIds) &&
    sameCheckpoints(a.checkpoints, b.checkpoints) &&
    sameSlip(a.slip, b.slip)
  );
}

const threadProgressRollupAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = key.split("\u0000") as [EnvironmentId, ThreadId];
  return Atom.make((get) => {
    const result = get(roadmapEnvironment.snapshot({ environmentId, input: {} }));
    const snapshot = AsyncResult.getOrElse(result, () => null);
    const next = threadProgressFromSnapshot(snapshot, threadId);
    const previous = Option.getOrNull(get.self<ThreadProgressRollup | null>());
    return previous !== null && sameRollupSummary(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("roadmap-thread-progress"));
});

export function useRoadmapSupported(environmentId: EnvironmentId | null): boolean {
  const environment = useEnvironment(environmentId);
  return environment?.serverConfig?.environment.capabilities.roadmapProgress === true;
}

export function useRoadmapCapableEnvironments() {
  const { environments } = useEnvironments();
  return environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.roadmapProgress === true,
  );
}

export function useRoadmapSnapshot(environmentId: EnvironmentId | null): {
  readonly data: RoadmapSnapshot | null;
  readonly loading: boolean;
} {
  const supported = useRoadmapSupported(environmentId);
  const query = useEnvironmentQuery(
    supported && environmentId !== null
      ? roadmapEnvironment.snapshot({ environmentId, input: {} })
      : null,
  );
  return {
    data: query.data,
    loading: supported && query.isPending,
  };
}

export function useThreadProgressRollup(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ThreadProgressRollup | null {
  const supported = useRoadmapSupported(input.environmentId);
  return useAtomValue(
    supported
      ? threadProgressRollupAtom(`${input.environmentId}\u0000${input.threadId}`)
      : NULL_ROLLUP_ATOM,
  );
}

export function useThreadInitiatives(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ReadonlyArray<RoadmapInitiativeSummary> {
  const { data } = useRoadmapSnapshot(input.environmentId);
  return initiativesForThread(data, input.threadId);
}
