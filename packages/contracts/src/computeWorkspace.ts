import * as Schema from "effect/Schema";

import {
  CheckpointId,
  NonNegativeInt,
  PositiveInt,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ComputeCommit,
  ComputeDigest,
  ComputeFailureCode,
  ComputeGrantId,
  ComputeJobId,
  ComputePath,
  ComputeProvider,
  ComputeRoots,
  ComputeSkillSource,
  ComputeTargetRef,
  ComputeWorkspaceId,
} from "./compute.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const ComputeWorkspaceSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("worker") }),
  Schema.Struct({
    kind: Schema.Literal("revision"),
    commit: Schema.Union([ComputeCommit, Schema.Literal("HEAD")]),
    /** The branch to be on there. Without one, only `HEAD` keeps its branch. */
    branch: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  }),
  Schema.Struct({ kind: Schema.Literal("checkpoint"), checkpointId: CheckpointId }),
]);
export type ComputeWorkspaceSource = typeof ComputeWorkspaceSource.Type;

export const ComputeWorkspace = Schema.Struct({
  workspaceId: ComputeWorkspaceId,
  target: ComputeTargetRef,
  roots: ComputeRoots,
  revision: PositiveInt,
  snapshotDigest: Schema.NullOr(ComputeDigest),
});
export type ComputeWorkspace = typeof ComputeWorkspace.Type;

export const ComputeCaptureExceptions = Schema.Struct({
  digest: ComputeDigest,
  paths: Schema.Array(Schema.Struct({ root: NonNegativeInt, path: ComputePath })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4096),
  ),
});
export type ComputeCaptureExceptions = typeof ComputeCaptureExceptions.Type;

export const ComputeSnapshotFile = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    digest: ComputeDigest,
    sizeBytes: NonNegativeInt,
    executable: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("symlink"), destination: ComputePath }),
  Schema.Struct({ kind: Schema.Literal("deleted") }),
]);
export type ComputeSnapshotFile = typeof ComputeSnapshotFile.Type;

export const ComputeSnapshotEntry = Schema.Struct({
  root: NonNegativeInt,
  path: ComputePath,
  layer: Schema.Literals(["index", "worktree"]),
  value: ComputeSnapshotFile,
  approval: Schema.Literals(["policy", "exception"]),
});
export type ComputeSnapshotEntry = typeof ComputeSnapshotEntry.Type;

export const ComputeWithheldFile = Schema.Struct({ root: NonNegativeInt, path: ComputePath });

export const ComputeSnapshotManifest = Schema.Struct({
  digest: ComputeDigest,
  workspaceId: ComputeWorkspaceId,
  revision: PositiveInt,
  policyRevision: PositiveInt,
  checkpointId: Schema.NullOr(CheckpointId),
  bases: Schema.Array(
    Schema.Struct({
      root: ComputePath,
      commit: Schema.NullOr(ComputeCommit),
      treeDigest: ComputeDigest,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  entries: Schema.Array(ComputeSnapshotEntry),
  /** Files a restore leaves out because of their names. The count is the total when the list is cut. */
  withheld: Schema.Array(ComputeWithheldFile).check(Schema.isMaxLength(4096)),
  withheldCount: NonNegativeInt,
  verifiedAtMs: NonNegativeInt,
});
export type ComputeSnapshotManifest = typeof ComputeSnapshotManifest.Type;

export const ComputeSnapshotSummary = Schema.Struct({
  digest: ComputeDigest,
  workspaceId: ComputeWorkspaceId,
  revision: PositiveInt,
  checkpointId: Schema.NullOr(CheckpointId),
  pathCount: NonNegativeInt,
  withheldCount: NonNegativeInt,
  verifiedAtMs: NonNegativeInt,
});
export type ComputeSnapshotSummary = typeof ComputeSnapshotSummary.Type;

export const ComputeCaptureResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("captured"), snapshot: ComputeSnapshotSummary }),
  Schema.Struct({ kind: Schema.Literal("approval"), exceptions: ComputeCaptureExceptions }),
]);
export type ComputeCaptureResult = typeof ComputeCaptureResult.Type;

export const ComputeSkillBundle = Schema.Struct({
  ...ComputeSkillSource.fields,
  digest: ComputeDigest,
  files: Schema.Array(
    Schema.Struct({
      path: ComputePath,
      digest: ComputeDigest,
      sizeBytes: NonNegativeInt,
      executable: Schema.Boolean,
    }),
  ),
  homes: Schema.Struct({
    codex: ComputePath,
    claude: ComputePath,
    antigravity: ComputePath,
  }),
});
export type ComputeSkillBundle = typeof ComputeSkillBundle.Type;

/** What one start of a run ran with, by immutable reference. */
export const ComputeRunStart = Schema.Struct({
  target: ComputeTargetRef,
  bindingRevision: PositiveInt,
  workspaceId: ComputeWorkspaceId,
  workspaceRevision: PositiveInt,
  snapshotDigest: Schema.NullOr(ComputeDigest),
  instructionsDigest: Schema.NullOr(ComputeDigest),
  skills: Schema.NullOr(Schema.Struct({ ...ComputeSkillSource.fields, digest: ComputeDigest })),
  runtime: Schema.Struct({
    provider: ComputeProvider,
    adapterVersion: TrimmedNonEmptyString,
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    harnessVersion: TrimmedNonEmptyString,
  }),
  policy: Schema.Struct({
    revision: PositiveInt,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    grantRevisions: Schema.Array(Schema.Struct({ grantId: ComputeGrantId, revision: PositiveInt })),
    digest: ComputeDigest,
  }),
  startedAtMs: NonNegativeInt,
});
export type ComputeRunStart = typeof ComputeRunStart.Type;

export const ComputeRunRecord = Schema.Struct({
  ...ComputeRunStart.fields,
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
  checkpointId: Schema.NullOr(CheckpointId),
  jobs: Schema.Array(ComputeJobId),
  /** Later starts of the same attempt with a different setup, after a server restart. */
  restarts: Schema.optionalKey(Schema.Array(ComputeRunStart)),
  endedAtMs: Schema.NullOr(NonNegativeInt),
  costMicros: Schema.NullOr(NonNegativeInt),
  outcome: Schema.Literals([
    "admitted",
    "running",
    "denied",
    "succeeded",
    "failed",
    "cancelled",
    "unknown",
  ]),
  failureCode: Schema.optionalKey(ComputeFailureCode),
});
export type ComputeRunRecord = typeof ComputeRunRecord.Type;
