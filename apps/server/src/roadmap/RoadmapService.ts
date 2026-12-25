import {
  findDependencyCycle,
  type IsoCalendarDate,
  type IsoDateTime,
  type ProgressCheckpoint,
  ProgressCheckpointId,
  type ProgressCheckpointInput,
  type ProgressStatus,
  type RoadmapAddCheckpointInput,
  type RoadmapDeleteCheckpointInput,
  type RoadmapDeleteInitiativeInput,
  RoadmapError,
  RoadmapInitiativeId,
  type RoadmapInitiativeRecord,
  type RoadmapInitiativeSummary,
  type RoadmapSetInitiativeThreadsInput,
  type RoadmapSnapshot,
  type RoadmapToggleCheckpointInput,
  type RoadmapUpdateThreadProgressInput,
  type RoadmapUpsertInitiativeInput,
  type ThreadId,
  type ThreadProgressRecord,
  type ThreadProgressRollup,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as RoadmapStore from "../persistence/RoadmapStore.ts";
import { computeRoadmapSnapshot } from "./aggregation.ts";

const THREAD_LINEAGE_EVENTS = new Set([
  "thread.created",
  "thread.metadata-updated",
  "thread.deleted",
  "thread.promoted",
  "thread.demoted",
]);

const invalid = (detail: string) => new RoadmapError({ reason: "invalid", detail });
const notFound = (detail: string) => new RoadmapError({ reason: "not-found", detail });
const unavailable = (detail: string) => new RoadmapError({ reason: "unavailable", detail });

const roundScore = (value: number): number => Math.round(value * 100) / 100;

export interface RoadmapUpdateThreadProgressWithToggleInput extends RoadmapUpdateThreadProgressInput {
  readonly toggleCheckpoint?: {
    readonly checkpointId: ProgressCheckpointId;
    readonly done: boolean;
  };
}

function validateDateRange(
  startDate: IsoCalendarDate | null,
  targetDate: IsoCalendarDate | null,
): Effect.Effect<void, RoadmapError> {
  if (startDate !== null && targetDate !== null && startDate > targetDate) {
    return Effect.fail(
      invalid(`Start date (${startDate}) must be on or before target date (${targetDate}).`),
    );
  }
  return Effect.void;
}

function deriveStatusFromPoints(
  pointsCompleted: number,
  pointsTotal: number,
  existingStatus: ProgressStatus | undefined,
): ProgressStatus {
  if (pointsTotal > 0 && pointsCompleted >= pointsTotal) return "completed";
  if (pointsCompleted > 0) return existingStatus === "blocked" ? "blocked" : "in_progress";
  if (existingStatus === "blocked" || existingStatus === "in_progress") return existingStatus;
  return "not_started";
}

const normalizeCheckpoints = Effect.fn("RoadmapService.normalizeCheckpoints")(function* (
  inputs: ReadonlyArray<ProgressCheckpointInput>,
  existing: ReadonlyArray<ProgressCheckpoint>,
  nowIso: IsoDateTime,
  mintId: Effect.Effect<string>,
) {
  const existingById = new Map(existing.map((checkpoint) => [checkpoint.id, checkpoint]));
  const reservedIds = new Set<string>();
  for (const item of inputs) {
    if (item.id !== undefined) reservedIds.add(item.id);
  }

  const usedIds = new Set<string>();
  const claimedExistingIds = new Set<ProgressCheckpointId>();
  const result: Array<ProgressCheckpoint> = [];

  for (const item of inputs) {
    let prev: ProgressCheckpoint | undefined;
    let baseId: string;

    if (item.id !== undefined) {
      const candidateId = ProgressCheckpointId.make(item.id);
      prev = existingById.get(candidateId);
      if (prev !== undefined) claimedExistingIds.add(prev.id);
      baseId = item.id;
    } else {
      const normalizedLabel = item.label.trim().toLowerCase();
      prev = existing.find(
        (candidate) =>
          !claimedExistingIds.has(candidate.id) &&
          !reservedIds.has(candidate.id) &&
          candidate.label.trim().toLowerCase() === normalizedLabel,
      );
      if (prev !== undefined) {
        claimedExistingIds.add(prev.id);
        baseId = prev.id;
      } else {
        baseId = `cp_${(yield* mintId).slice(0, 8)}`;
      }
    }

    let uniqueId = baseId;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(uniqueId);
    const id = ProgressCheckpointId.make(uniqueId);
    const done = item.done ?? prev?.done ?? false;
    const completedAt = done ? (prev?.done ? (prev.completedAt ?? nowIso) : nowIso) : null;
    result.push({
      id,
      label: item.label,
      points: roundScore(item.points),
      done,
      completedAt,
    });
  }

  return result;
});

function snapshotContentKey(snapshot: RoadmapSnapshot): string {
  return JSON.stringify({
    threadProgress: snapshot.threadProgress,
    initiatives: snapshot.initiatives,
    summaryTotals: snapshot.summaryTotals,
  });
}

export class RoadmapService extends Context.Service<
  RoadmapService,
  {
    readonly changes: Stream.Stream<RoadmapSnapshot>;
    readonly getSnapshot: Effect.Effect<RoadmapSnapshot, RoadmapError>;
    readonly getThreadProgress: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadProgressRollup | null, RoadmapError>;
    readonly updateThreadProgress: (
      input: RoadmapUpdateThreadProgressWithToggleInput,
    ) => Effect.Effect<ThreadProgressRollup, RoadmapError>;
    readonly addCheckpoint: (
      input: RoadmapAddCheckpointInput,
    ) => Effect.Effect<ThreadProgressRollup, RoadmapError>;
    readonly toggleCheckpoint: (
      input: RoadmapToggleCheckpointInput,
    ) => Effect.Effect<ThreadProgressRollup, RoadmapError>;
    readonly deleteCheckpoint: (
      input: RoadmapDeleteCheckpointInput,
    ) => Effect.Effect<ThreadProgressRollup, RoadmapError>;
    readonly upsertInitiative: (
      input: RoadmapUpsertInitiativeInput,
    ) => Effect.Effect<RoadmapInitiativeSummary, RoadmapError>;
    readonly deleteInitiative: (
      input: RoadmapDeleteInitiativeInput,
    ) => Effect.Effect<void, RoadmapError>;
    readonly setInitiativeThreads: (
      input: RoadmapSetInitiativeThreadsInput,
    ) => Effect.Effect<RoadmapInitiativeSummary, RoadmapError>;
  }
>()("t3/roadmap/RoadmapService") {}

const make = Effect.gen(function* () {
  const store = yield* RoadmapStore.RoadmapStore;
  const random = yield* SecureRandom.SecureRandom;
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);

  const lock = yield* Semaphore.make(1);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const mapStoreError = (operation: string) => (error: RoadmapStore.RoadmapStoreError) =>
    Effect.logWarning(`roadmap store failed during ${operation}`, error).pipe(
      Effect.andThen(Effect.fail(unavailable(`Roadmap persistence failed during ${operation}.`))),
    );

  const buildSnapshotUnlocked = Effect.fn("RoadmapService.buildSnapshot")(function* () {
    const [progressRecords, initiatives, threadNodes, nowDateTime] = yield* Effect.all([
      store.listThreadProgress.pipe(Effect.catch(mapStoreError("listThreadProgress"))),
      store.listInitiatives.pipe(Effect.catch(mapStoreError("listInitiatives"))),
      store.listThreadLineageNodes.pipe(Effect.catch(mapStoreError("listThreadLineageNodes"))),
      DateTime.now,
    ]);
    const now = DateTime.formatIso(nowDateTime);
    const todayIso = DateTime.formatIsoDate(
      DateTime.setZone(nowDateTime, DateTime.zoneMakeLocal()),
    );
    return computeRoadmapSnapshot({
      progressRecords,
      initiatives,
      threadNodes,
      nowIso: now,
      todayIso,
    });
  });

  const initialSnapshot = yield* buildSnapshotUnlocked();
  const snapshotRef = yield* SubscriptionRef.make<RoadmapSnapshot>(initialSnapshot);
  const mintUuid = random.uuidV4().pipe(Effect.map((id) => id.replaceAll("-", "")));

  const refreshUnlocked = Effect.fnUntraced(function* () {
    const current = yield* SubscriptionRef.get(snapshotRef);
    const next = yield* buildSnapshotUnlocked();
    if (snapshotContentKey(current) !== snapshotContentKey(next)) {
      yield* SubscriptionRef.set(snapshotRef, next);
      return next;
    }
    return next;
  });

  const refresh = lock.withPermits(1)(refreshUnlocked());

  const handleThreadDeleted = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* lock.withPermits(1)(
      store
        .pruneDeletedThread(threadId)
        .pipe(Effect.catch(mapStoreError("pruneDeletedThread")), Effect.andThen(refreshUnlocked())),
    );
  });

  if (Option.isSome(orchestrator)) {
    yield* orchestrator.value.streamDomainEvents.pipe(
      Stream.runForEach((event) => {
        if (event.type === "thread.deleted") {
          return handleThreadDeleted(event.payload.id).pipe(Effect.ignore);
        }
        return THREAD_LINEAGE_EVENTS.has(event.type) ? refresh.pipe(Effect.ignore) : Effect.void;
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
  }

  const getSnapshot = Effect.fn("RoadmapService.getSnapshot")(function* () {
    return yield* buildSnapshotUnlocked();
  });

  const getThreadProgress = Effect.fn("RoadmapService.getThreadProgress")(function* (
    threadId: ThreadId,
  ) {
    const snapshot = yield* buildSnapshotUnlocked();
    return snapshot.threadProgress.find((item) => item.threadId === threadId) ?? null;
  });

  const updateThreadProgress = Effect.fn("RoadmapService.updateThreadProgress")(function* (
    input: RoadmapUpdateThreadProgressWithToggleInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingOpt = yield* store
          .getThreadProgress(input.threadId)
          .pipe(Effect.catch(mapStoreError("getThreadProgress")));
        const existing = Option.getOrUndefined(existingOpt);
        const now = yield* nowIso;

        if (input.toggleCheckpoint !== undefined && input.checkpoints !== undefined) {
          return yield* invalid("Cannot pass both checkpoints and toggleCheckpoint in one update.");
        }

        let toggledTarget: ProgressCheckpoint | undefined;
        if (input.toggleCheckpoint !== undefined) {
          if (existing === undefined) {
            return yield* notFound(`No progress record found for thread ${input.threadId}.`);
          }
          toggledTarget = existing.checkpoints.find(
            (item) => item.id === input.toggleCheckpoint?.checkpointId,
          );
          if (toggledTarget === undefined) {
            return yield* notFound(
              `Checkpoint ${input.toggleCheckpoint.checkpointId} was not found on thread ${input.threadId}.`,
            );
          }
        }

        const hasScoreFields =
          input.pointsTotal !== undefined ||
          input.pointsCompleted !== undefined ||
          input.scoreLabel !== undefined ||
          input.status !== undefined ||
          input.checkpoints !== undefined ||
          input.toggleCheckpoint !== undefined;
        const existingHasExplicitScore =
          existing !== undefined &&
          (existing.pointsTotal > 0 ||
            existing.pointsCompleted > 0 ||
            existing.checkpoints.length > 0 ||
            existing.scoreLabel !== null ||
            existing.status !== "not_started");
        const managed =
          input.managed !== undefined
            ? input.managed
            : existing?.managed
              ? true
              : hasScoreFields && !existingHasExplicitScore;

        let dependsOnThreadIds: ReadonlyArray<ThreadId> = existing?.dependsOnThreadIds ?? [];
        if (input.dependsOnThreadIds !== undefined) {
          dependsOnThreadIds = [...new Set(input.dependsOnThreadIds)];
          if (dependsOnThreadIds.includes(input.threadId)) {
            return yield* invalid(`Thread ${input.threadId} cannot depend on itself.`);
          }
          if (dependsOnThreadIds.length > 0) {
            const allProgress = yield* store.listThreadProgress.pipe(
              Effect.catch(mapStoreError("listThreadProgress")),
            );
            const graph = new Map<ThreadId, ReadonlyArray<ThreadId>>();
            for (const item of allProgress) {
              graph.set(item.threadId, item.dependsOnThreadIds);
            }
            const cycle = findDependencyCycle(input.threadId, dependsOnThreadIds, graph);
            if (cycle !== null) {
              return yield* invalid(`Circular thread dependency detected: ${cycle.join(" -> ")}.`);
            }
          }
        }

        const startDate =
          input.startDate !== undefined ? input.startDate : (existing?.startDate ?? null);
        const targetDate =
          input.targetDate !== undefined ? input.targetDate : (existing?.targetDate ?? null);
        yield* validateDateRange(startDate, targetDate);

        let checkpoints: ReadonlyArray<ProgressCheckpoint>;
        let pointsTotal: number;
        let pointsCompleted: number;
        let status: ProgressStatus;

        if (
          input.toggleCheckpoint !== undefined &&
          existing !== undefined &&
          toggledTarget !== undefined
        ) {
          const toggle = input.toggleCheckpoint;
          checkpoints = existing.checkpoints.map((item) =>
            item.id === toggle.checkpointId
              ? { ...item, done: toggle.done, completedAt: toggle.done ? now : null }
              : item,
          );
          const checkpointTotal = roundScore(
            checkpoints.reduce((sum, item) => sum + item.points, 0),
          );
          const checkpointDone = roundScore(
            checkpoints.reduce((sum, item) => sum + (item.done ? item.points : 0), 0),
          );
          const delta =
            toggledTarget.done === toggle.done
              ? 0
              : toggle.done
                ? toggledTarget.points
                : -toggledTarget.points;
          pointsTotal =
            input.pointsTotal !== undefined
              ? roundScore(input.pointsTotal)
              : existing.pointsTotal === 0
                ? checkpointTotal
                : existing.pointsTotal;
          pointsCompleted =
            input.pointsCompleted !== undefined
              ? roundScore(input.pointsCompleted)
              : existing.pointsTotal === checkpointTotal || existing.pointsTotal === 0
                ? checkpointDone
                : roundScore(Math.max(0, Math.min(pointsTotal, existing.pointsCompleted + delta)));
          if (input.pointsCompleted !== undefined && pointsCompleted > pointsTotal) {
            return yield* invalid(
              `Completed points (${pointsCompleted}) cannot exceed total points (${pointsTotal}).`,
            );
          }
          if (pointsCompleted > pointsTotal) {
            pointsCompleted = pointsTotal;
          }
          const allDone = checkpoints.length > 0 && checkpoints.every((item) => item.done);
          status =
            input.status !== undefined
              ? input.status
              : allDone && pointsCompleted >= pointsTotal
                ? "completed"
                : pointsCompleted > 0
                  ? existing.status === "blocked"
                    ? "blocked"
                    : "in_progress"
                  : existing.status === "completed"
                    ? "not_started"
                    : existing.status;
        } else {
          checkpoints =
            input.checkpoints !== undefined
              ? yield* normalizeCheckpoints(
                  input.checkpoints,
                  existing?.checkpoints ?? [],
                  now,
                  mintUuid,
                )
              : (existing?.checkpoints ?? []);
          const checkpointTotal = roundScore(
            checkpoints.reduce((sum, item) => sum + item.points, 0),
          );
          const checkpointDone = roundScore(
            checkpoints.reduce((sum, item) => sum + (item.done ? item.points : 0), 0),
          );

          pointsTotal =
            input.pointsTotal !== undefined
              ? roundScore(input.pointsTotal)
              : input.checkpoints !== undefined && checkpoints.length > 0
                ? checkpointTotal
                : (existing?.pointsTotal ?? checkpointTotal);
          pointsCompleted =
            input.pointsCompleted !== undefined
              ? roundScore(input.pointsCompleted)
              : input.checkpoints !== undefined && checkpoints.length > 0
                ? checkpointDone
                : (existing?.pointsCompleted ?? checkpointDone);

          if (
            input.status === "completed" &&
            input.pointsCompleted === undefined &&
            input.checkpoints === undefined
          ) {
            pointsCompleted = pointsTotal;
          }

          if (input.pointsCompleted !== undefined && pointsCompleted > pointsTotal) {
            return yield* invalid(
              `Completed points (${pointsCompleted}) cannot exceed total points (${pointsTotal}).`,
            );
          }
          if (pointsCompleted > pointsTotal) {
            pointsCompleted = pointsTotal;
          }

          const pointsOrCheckpointsProvided =
            input.pointsTotal !== undefined ||
            input.pointsCompleted !== undefined ||
            input.checkpoints !== undefined;
          status =
            input.status !== undefined
              ? input.status
              : pointsOrCheckpointsProvided
                ? deriveStatusFromPoints(pointsCompleted, pointsTotal, existing?.status)
                : (existing?.status ?? "not_started");
        }

        const scoreLabel =
          input.scoreLabel !== undefined ? input.scoreLabel : (existing?.scoreLabel ?? null);

        const record: ThreadProgressRecord = {
          threadId: input.threadId,
          managed,
          pointsTotal,
          pointsCompleted,
          scoreLabel,
          status,
          checkpoints,
          startDate,
          targetDate,
          dependsOnThreadIds,
          updatedAt: now,
        };

        yield* store
          .upsertThreadProgress(record)
          .pipe(Effect.catch(mapStoreError("upsertThreadProgress")));
        const snapshot = yield* refreshUnlocked();
        const rollup = snapshot.threadProgress.find((item) => item.threadId === input.threadId);
        if (rollup !== undefined) return rollup;

        return {
          threadId: record.threadId,
          title: record.threadId,
          projectId: null,
          parentThreadId: null,
          managed: record.managed,
          hasScore: false,
          status: record.status,
          scoreLabel: record.scoreLabel,
          ownPointsTotal: 0,
          ownPointsCompleted: 0,
          pointsTotal: 0,
          pointsCompleted: 0,
          percent: 0,
          checkpoints: [],
          checkpointsTotal: 0,
          checkpointsCompleted: 0,
          startDate: record.startDate,
          targetDate: record.targetDate,
          dependsOnThreadIds: record.dependsOnThreadIds,
          slip: null,
          updatedAt: record.updatedAt,
          childContributions: [],
          initiativeIds: [],
        };
      }),
    );
  });

  const addCheckpoint = Effect.fn("RoadmapService.addCheckpoint")(function* (
    input: RoadmapAddCheckpointInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingOpt = yield* store
          .getThreadProgress(input.threadId)
          .pipe(Effect.catch(mapStoreError("getThreadProgress")));
        const existing = Option.getOrUndefined(existingOpt);
        const now = yield* nowIso;
        const done = input.done ?? false;
        const points = roundScore(input.points);

        const existingCheckpoints = existing?.checkpoints ?? [];
        const existingIds = new Set<string>(existingCheckpoints.map((item) => item.id));
        let candidateId = `cp_${(yield* mintUuid).slice(0, 8)}`;
        while (existingIds.has(candidateId)) {
          candidateId = `cp_${(yield* mintUuid).slice(0, 8)}`;
        }
        const newCheckpoint: ProgressCheckpoint = {
          id: ProgressCheckpointId.make(candidateId),
          label: input.label,
          points,
          done,
          completedAt: done ? now : null,
        };
        const checkpoints = [...existingCheckpoints, newCheckpoint];

        const oldCheckpointTotal = roundScore(
          existingCheckpoints.reduce((sum, item) => sum + item.points, 0),
        );
        const oldCheckpointDone = roundScore(
          existingCheckpoints.reduce((sum, item) => sum + (item.done ? item.points : 0), 0),
        );
        const newCheckpointTotal = roundScore(oldCheckpointTotal + points);
        const newCheckpointDone = roundScore(oldCheckpointDone + (done ? points : 0));

        const trackedByCheckpoints =
          existing === undefined ||
          (existing.pointsTotal === oldCheckpointTotal &&
            existing.pointsCompleted === oldCheckpointDone);

        const pointsTotal = trackedByCheckpoints
          ? newCheckpointTotal
          : Math.max(existing.pointsTotal, newCheckpointTotal);
        const pointsCompleted = trackedByCheckpoints
          ? newCheckpointDone
          : Math.min(pointsTotal, roundScore(existing.pointsCompleted + (done ? points : 0)));

        const status = deriveStatusFromPoints(pointsCompleted, pointsTotal, existing?.status);

        const record: ThreadProgressRecord = {
          threadId: input.threadId,
          managed: true,
          pointsTotal,
          pointsCompleted,
          scoreLabel: existing?.scoreLabel ?? null,
          status,
          checkpoints,
          startDate: existing?.startDate ?? null,
          targetDate: existing?.targetDate ?? null,
          dependsOnThreadIds: existing?.dependsOnThreadIds ?? [],
          updatedAt: now,
        };

        yield* store
          .upsertThreadProgress(record)
          .pipe(Effect.catch(mapStoreError("upsertThreadProgress")));
        const snapshot = yield* refreshUnlocked();
        const rollup = snapshot.threadProgress.find((item) => item.threadId === input.threadId);
        if (rollup === undefined) {
          return yield* notFound(`No progress rollup found for thread ${input.threadId}.`);
        }
        return rollup;
      }),
    );
  });

  const toggleCheckpoint = Effect.fn("RoadmapService.toggleCheckpoint")(function* (
    input: RoadmapToggleCheckpointInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingOpt = yield* store
          .getThreadProgress(input.threadId)
          .pipe(Effect.catch(mapStoreError("getThreadProgress")));
        if (Option.isNone(existingOpt)) {
          return yield* notFound(`No progress record found for thread ${input.threadId}.`);
        }
        const existing = existingOpt.value;
        const target = existing.checkpoints.find((item) => item.id === input.checkpointId);
        if (target === undefined) {
          return yield* notFound(
            `Checkpoint ${input.checkpointId} was not found on thread ${input.threadId}.`,
          );
        }
        const now = yield* nowIso;
        const checkpoints = existing.checkpoints.map((item) =>
          item.id === input.checkpointId
            ? { ...item, done: input.done, completedAt: input.done ? now : null }
            : item,
        );
        const checkpointTotal = roundScore(checkpoints.reduce((sum, item) => sum + item.points, 0));
        const checkpointDone = roundScore(
          checkpoints.reduce((sum, item) => sum + (item.done ? item.points : 0), 0),
        );
        const delta = target.done === input.done ? 0 : input.done ? target.points : -target.points;
        const pointsCompleted =
          existing.pointsTotal === checkpointTotal || existing.pointsTotal === 0
            ? checkpointDone
            : roundScore(
                Math.max(0, Math.min(existing.pointsTotal, existing.pointsCompleted + delta)),
              );
        const pointsTotal = existing.pointsTotal === 0 ? checkpointTotal : existing.pointsTotal;
        const allDone = checkpoints.length > 0 && checkpoints.every((item) => item.done);
        const status: ProgressStatus =
          allDone && pointsCompleted >= pointsTotal
            ? "completed"
            : pointsCompleted > 0
              ? existing.status === "blocked"
                ? "blocked"
                : "in_progress"
              : existing.status === "completed"
                ? "not_started"
                : existing.status;

        yield* store
          .upsertThreadProgress({
            ...existing,
            pointsTotal,
            pointsCompleted,
            status,
            checkpoints,
            updatedAt: now,
          })
          .pipe(Effect.catch(mapStoreError("upsertThreadProgress")));
        const snapshot = yield* refreshUnlocked();
        const rollup = snapshot.threadProgress.find((item) => item.threadId === input.threadId);
        if (rollup === undefined) {
          return yield* notFound(`No progress rollup found for thread ${input.threadId}.`);
        }
        return rollup;
      }),
    );
  });

  const deleteCheckpoint = Effect.fn("RoadmapService.deleteCheckpoint")(function* (
    input: RoadmapDeleteCheckpointInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingOpt = yield* store
          .getThreadProgress(input.threadId)
          .pipe(Effect.catch(mapStoreError("getThreadProgress")));
        if (Option.isNone(existingOpt)) {
          return yield* notFound(`No progress record found for thread ${input.threadId}.`);
        }
        const existing = existingOpt.value;
        const target = existing.checkpoints.find((item) => item.id === input.checkpointId);
        if (target === undefined) {
          return yield* notFound(
            `Checkpoint ${input.checkpointId} was not found on thread ${input.threadId}.`,
          );
        }
        const now = yield* nowIso;
        const oldCheckpointTotal = roundScore(
          existing.checkpoints.reduce((sum, item) => sum + item.points, 0),
        );
        const oldCheckpointDone = roundScore(
          existing.checkpoints.reduce((sum, item) => sum + (item.done ? item.points : 0), 0),
        );
        const checkpoints = existing.checkpoints.filter((item) => item.id !== input.checkpointId);
        const newCheckpointTotal = roundScore(
          checkpoints.reduce((sum, item) => sum + item.points, 0),
        );
        const newCheckpointDone = roundScore(
          checkpoints.reduce((sum, item) => sum + (item.done ? item.points : 0), 0),
        );
        const trackedByCheckpoints =
          existing.pointsTotal === oldCheckpointTotal &&
          existing.pointsCompleted === oldCheckpointDone;

        const pointsTotal = trackedByCheckpoints ? newCheckpointTotal : existing.pointsTotal;
        const pointsCompleted = trackedByCheckpoints
          ? newCheckpointDone
          : roundScore(
              Math.max(
                0,
                Math.min(pointsTotal, existing.pointsCompleted - (target.done ? target.points : 0)),
              ),
            );
        const status = deriveStatusFromPoints(pointsCompleted, pointsTotal, existing.status);

        yield* store
          .upsertThreadProgress({
            ...existing,
            pointsTotal,
            pointsCompleted,
            status,
            checkpoints,
            updatedAt: now,
          })
          .pipe(Effect.catch(mapStoreError("upsertThreadProgress")));
        const snapshot = yield* refreshUnlocked();
        const rollup = snapshot.threadProgress.find((item) => item.threadId === input.threadId);
        if (rollup === undefined) {
          return yield* notFound(`No progress rollup found for thread ${input.threadId}.`);
        }
        return rollup;
      }),
    );
  });

  const upsertInitiative = Effect.fn("RoadmapService.upsertInitiative")(function* (
    input: RoadmapUpsertInitiativeInput,
  ) {
    yield* validateDateRange(input.startDate, input.targetDate);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const existingOpt =
          input.id !== undefined
            ? yield* store
                .getInitiative(input.id)
                .pipe(Effect.catch(mapStoreError("getInitiative")))
            : Option.none();
        const existing = Option.getOrUndefined(existingOpt);
        const id =
          input.id ??
          RoadmapInitiativeId.make(
            `init_${(yield* random.uuidV4()).replaceAll("-", "").slice(0, 12)}`,
          );

        let dependsOnInitiativeIds: ReadonlyArray<RoadmapInitiativeId> =
          existing?.dependsOnInitiativeIds ?? [];
        if (input.dependsOnInitiativeIds !== undefined) {
          dependsOnInitiativeIds = [...new Set(input.dependsOnInitiativeIds)];
          if (dependsOnInitiativeIds.includes(id)) {
            return yield* invalid(`Initiative ${id} cannot depend on itself.`);
          }
          if (dependsOnInitiativeIds.length > 0) {
            const allInitiatives = yield* store.listInitiatives.pipe(
              Effect.catch(mapStoreError("listInitiatives")),
            );
            const initiativeById = new Map(allInitiatives.map((item) => [item.id, item]));
            for (const depId of dependsOnInitiativeIds) {
              if (!initiativeById.has(depId)) {
                return yield* invalid(`Prerequisite initiative ${depId} was not found.`);
              }
            }
            const graph = new Map<RoadmapInitiativeId, ReadonlyArray<RoadmapInitiativeId>>();
            for (const item of allInitiatives) {
              graph.set(item.id, item.dependsOnInitiativeIds);
            }
            const cycle = findDependencyCycle(id, dependsOnInitiativeIds, graph);
            if (cycle !== null) {
              const names = cycle.map((itemId) =>
                itemId === id ? input.title : (initiativeById.get(itemId)?.title ?? itemId),
              );
              return yield* invalid(
                `Circular initiative dependency detected: ${names.join(" -> ")}.`,
              );
            }
          }
        }

        const record: RoadmapInitiativeRecord = {
          id,
          title: input.title,
          description:
            input.description !== undefined ? input.description : (existing?.description ?? null),
          startDate: input.startDate,
          targetDate: input.targetDate,
          status: input.status ?? existing?.status ?? "active",
          scoreLabel:
            input.scoreLabel !== undefined ? input.scoreLabel : (existing?.scoreLabel ?? null),
          registeredThreadIds:
            input.registeredThreadIds !== undefined
              ? [...new Set(input.registeredThreadIds)]
              : (existing?.registeredThreadIds ?? []),
          dependsOnInitiativeIds,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };

        yield* store.upsertInitiative(record).pipe(Effect.catch(mapStoreError("upsertInitiative")));
        const snapshot = yield* refreshUnlocked();
        const summary = snapshot.initiatives.find((item) => item.id === id);
        if (summary === undefined) {
          return yield* unavailable(`Initiative ${id} could not be loaded after saving.`);
        }
        return summary;
      }),
    );
  });

  const deleteInitiative = Effect.fn("RoadmapService.deleteInitiative")(function* (
    input: RoadmapDeleteInitiativeInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const deleted = yield* store
          .deleteInitiative(input.initiativeId)
          .pipe(Effect.catch(mapStoreError("deleteInitiative")));
        if (!deleted) {
          return yield* notFound(`Initiative ${input.initiativeId} was not found.`);
        }
        yield* refreshUnlocked();
      }),
    );
  });

  const setInitiativeThreads = Effect.fn("RoadmapService.setInitiativeThreads")(function* (
    input: RoadmapSetInitiativeThreadsInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const existingOpt = yield* store
          .getInitiative(input.initiativeId)
          .pipe(Effect.catch(mapStoreError("getInitiative")));
        if (Option.isNone(existingOpt)) {
          return yield* notFound(`Initiative ${input.initiativeId} was not found.`);
        }
        const current = new Set<ThreadId>(
          input.threadIds !== undefined ? input.threadIds : existingOpt.value.registeredThreadIds,
        );
        for (const threadId of input.addThreadIds ?? []) {
          current.add(threadId);
        }
        for (const threadId of input.removeThreadIds ?? []) {
          current.delete(threadId);
        }
        const now = yield* nowIso;
        yield* store
          .setInitiativeThreads(input.initiativeId, [...current], now)
          .pipe(Effect.catch(mapStoreError("setInitiativeThreads")));
        const snapshot = yield* refreshUnlocked();
        const summary = snapshot.initiatives.find((item) => item.id === input.initiativeId);
        if (summary === undefined) {
          return yield* unavailable(
            `Initiative ${input.initiativeId} could not be loaded after updating threads.`,
          );
        }
        return summary;
      }),
    );
  });

  return RoadmapService.of({
    changes: SubscriptionRef.changes(snapshotRef),
    getSnapshot: getSnapshot(),
    getThreadProgress,
    updateThreadProgress,
    addCheckpoint,
    toggleCheckpoint,
    deleteCheckpoint,
    upsertInitiative,
    deleteInitiative,
    setInitiativeThreads,
  });
});

const layerWithStore = Layer.effect(RoadmapService, make);

export const layer = layerWithStore.pipe(Layer.provide(RoadmapStore.layer));
