import {
  ComputeRunStart,
  type CheckpointId,
  type ComputeFailureCode,
  type ComputeJobId,
  type ComputeRunRecord,
  type ComputeSessionContext,
  type OrchestrationV2RunAttempt,
  type ProviderInteractionMode,
  type RunAttemptId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";

import {
  digest,
  failure,
  fingerprint,
  publicResult,
  required,
  written,
  type Store,
} from "../Core.ts";
import { dimensions } from "../Placement.ts";

/** Commands fail or crawl below this. The log says how often a turn starts in such a sandbox. */
const LITTLE = { cpuMillicores: 500, memoryBytes: 2 ** 30, diskBytes: 2 ** 30 };

const logLittleRoom = Effect.fn("ComputeRuns.logLittleRoom")(function* (
  store: Store,
  { threadId, target: { targetId } }: ComputeSessionContext["binding"],
) {
  const free = (yield* store.targets.get(targetId))?.value.sample?.available;
  if (!free || !dimensions.some((key) => free[key] < LITTLE[key])) return;
  const threads = (yield* store.bindings.forTarget(targetId)).length;
  yield* Effect.logInfo("A turn starts in a sandbox with little room", {
    threadId,
    targetId,
    free,
    threads,
  });
});

const startFields = Struct.keys(ComputeRunStart.fields);
const asStart = (value: ComputeRunStart): ComputeRunStart => Struct.pick(value, startFields);

export interface RunAdmission {
  readonly attempt: Pick<OrchestrationV2RunAttempt, "id" | "runId">;
  readonly binding: ComputeSessionContext["binding"];
  /** Null when the start was refused before the worker's instructions were read. */
  readonly context: ComputeSessionContext | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly runtime: Omit<ComputeRunRecord["runtime"], "provider">;
  readonly startedAtMs: number;
  readonly denied?: ComputeFailureCode;
}

/**
 * Fixes what an attempt starts from, by immutable reference. A retry with the same setup changes
 * nothing. After a server restart the same attempt can start again with another setup, which is
 * added beside the first and never replaces it.
 */
export const admitRun = Effect.fn("ComputeRuns.admit")(function* (
  store: Store,
  input: RunAdmission,
) {
  const { attempt, binding, context, runtimeMode, interactionMode, startedAtMs, denied } = input;
  const existing = yield* store.runs.get(attempt.id);
  if (existing && (denied || existing.value.endedAtMs !== null)) return;
  const { threadId, workspaceId, target, policyRevision, skillDigest } = binding;
  const { value: workspace } = yield* required(
    yield* store.workspaces.get(workspaceId),
    "workspace",
  );
  const bundle = skillDigest
    ? (yield* required(yield* store.skillBundles.get(skillDigest), "skill_bundle")).value
    : null;
  const instructions = context?.instructions ?? "";
  const scopes = (context?.grants ?? []).toSorted((a, b) => (a.grantId < b.grantId ? -1 : 1));
  const start: ComputeRunStart = {
    target,
    bindingRevision: binding.revision,
    workspaceId,
    workspaceRevision: workspace.revision,
    snapshotDigest: binding.snapshotDigest,
    instructionsDigest: instructions ? digest(instructions) : null,
    skills: bundle && {
      repository: bundle.repository,
      commit: bundle.commit,
      selection: bundle.selection,
      digest: bundle.digest,
    },
    runtime: { ...input.runtime, provider: binding.provider },
    policy: {
      revision: policyRevision,
      runtimeMode,
      interactionMode,
      grantRevisions: scopes.map(({ grantId, revision }) => ({ grantId, revision })),
      digest: fingerprint({ policyRevision, runtimeMode, interactionMode, scopes }),
    },
    startedAtMs,
  };
  if (existing) {
    const { value, version } = existing;
    const restarts = value.restarts ?? [];
    const latest = asStart(restarts.at(-1) ?? value);
    if (fingerprint(latest) === fingerprint(asStart({ ...start, startedAtMs: latest.startedAtMs })))
      return;
    return yield* written(
      yield* store.runs.replace({ ...value, restarts: [...restarts, start] }, version),
    );
  }
  yield* written(
    yield* store.runs.insert({
      ...start,
      threadId,
      runId: attempt.runId,
      attemptId: attempt.id,
      // The run's own, once captured. The snapshot names the one its workspace came from.
      checkpointId: null,
      jobs: [],
      endedAtMs: denied ? startedAtMs : null,
      costMicros: denied ? 0 : null,
      outcome: denied ? "denied" : "admitted",
      ...(denied ? { failureCode: denied } : {}),
    }),
  );
  if (!denied) yield* logLittleRoom(store, binding).pipe(Effect.ignore);
}, publicResult);

type Progress = Partial<
  Pick<ComputeRunRecord, "endedAtMs" | "costMicros" | "outcome" | "checkpointId" | "savedValues">
> & { readonly jobs?: ReadonlyArray<ComputeJobId> };

const updateRun = Effect.fn("ComputeRuns.update")(function* (
  store: Store,
  attemptId: RunAttemptId,
  change: (record: ComputeRunRecord) => Progress | null,
) {
  // Jobs and the attempt's own end can land together. The loser re-reads and applies again.
  for (let tries = 0; tries < 5; tries++) {
    const current = yield* store.runs.get(attemptId);
    if (!current) return;
    const next = change(current.value);
    if (!next) return;
    if (yield* store.runs.replace({ ...current.value, ...next }, current.version)) return;
  }
  return yield* failure("busy", "storage");
});

/** Names a job, and the saved values it got, in the record of the run under way, if there is one. */
export const addRunJob = Effect.fn("ComputeRuns.addJob")(function* (
  store: Store,
  threadId: ThreadId,
  jobId: ComputeJobId,
  names: readonly string[] = [],
) {
  const run = yield* store.runs.active(threadId);
  if (run)
    yield* updateRun(store, run.value.attemptId, ({ jobs, savedValues = [] }) =>
      jobs.includes(jobId)
        ? null
        : {
            jobs: [...jobs, jobId],
            ...(names.length && { savedValues: [...new Set([...savedValues, ...names])] }),
          },
    );
}, publicResult);

export const setRunCheckpoint = Effect.fn("ComputeRuns.setCheckpoint")(function* (
  store: Store,
  attemptId: RunAttemptId,
  checkpointId: CheckpointId,
) {
  yield* updateRun(store, attemptId, (record) => (record.checkpointId ? null : { checkpointId }));
}, publicResult);

const outcomes = {
  completed: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "cancelled",
  superseded: "cancelled",
} as const;

/** Follows the attempt's own events, so every way a run can end reaches its record. */
export const recordAttempt = Effect.fn("ComputeRuns.recordAttempt")(function* (
  store: Store,
  attempt: Pick<OrchestrationV2RunAttempt, "id" | "status" | "completedAt">,
  occurredAt: DateTime.Utc,
) {
  const { status } = attempt;
  if (status === "pending") return;
  const existing = yield* store.runs.get(attempt.id);
  if (!existing) return;
  const { value: target } = (yield* store.targets.get(existing.value.target.targetId)) ?? {
    value: null,
  };
  yield* updateRun(store, attempt.id, (record) => {
    if (record.endedAtMs !== null) return null;
    const unstarted = record.outcome === "admitted";
    if (status === "running") return unstarted ? { outcome: "running" } : null;
    const endedAtMs = Math.max(
      record.startedAtMs,
      DateTime.toEpochMillis(attempt.completedAt ?? occurredAt),
    );
    const cost = target?.generation === record.target.generation ? target.cost : null;
    // The worker's price while this run was active. Other runs on it can overlap.
    const costMicros =
      cost?.kind === "included"
        ? 0
        : cost?.kind === "metered"
          ? cost.paidBy
            ? 0
            : Math.ceil((cost.hourlyMicros * (endedAtMs - record.startedAtMs)) / 3_600_000)
          : null;
    return { endedAtMs, costMicros, ...(!unstarted && { outcome: outcomes[status] }) };
  });
}, publicResult);
