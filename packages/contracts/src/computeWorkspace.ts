import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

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
  ComputeGrantScope,
  ComputeJob,
  ComputeJobId,
  ComputeLeftOut,
  ComputePath,
  ComputeProvider,
  ComputeRoots,
  ComputeSkillSource,
  ComputeTargetRef,
  ComputeWorkspaceId,
} from "./compute.ts";
import { PROJECT_SEARCH_ENTRIES_MAX_LIMIT, ProjectSearchEntriesResult } from "./project.ts";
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
]);
export type ComputeWorkspaceSource = typeof ComputeWorkspaceSource.Type;

export const ComputeWorkspace = Schema.Struct({
  workspaceId: ComputeWorkspaceId,
  target: ComputeTargetRef,
  roots: ComputeRoots,
  revision: PositiveInt,
  snapshotDigest: Schema.NullOr(ComputeDigest),
  /** The project's commit it was first filled from. What comes after it was made in a sandbox. */
  startCommit: Schema.optionalKey(ComputeCommit),
  /** The project's branch that commit was picked from. */
  startBranch: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
  /** The snapshot it started from, of its parent's files for a child. What is changed there is not its own. */
  parentSnapshot: Schema.optionalKey(ComputeDigest),
  /**
   * When its files, or those of the workspace it goes on from, were first copied from the project.
   * Absent where that is not known.
   */
  filledAtMs: Schema.optionalKey(NonNegativeInt),
  /** What is changed in `parentSnapshot` came from the project's checkout. */
  changesFrom: Schema.optionalKey(Schema.Literal("machine")),
  /** Those are the thread's own work, from a worktree of its own. */
  changesOwn: Schema.optionalKey(Schema.Literal(true)),
  /** The thread's own worktree, if they were read there. Absent for a folder others can use too. */
  changesFolder: Schema.optionalKey(Schema.String),
  /** Uncommitted changes there that it did not take along. */
  stayed: Schema.optionalKey(ComputeLeftOut),
  /** Where the thread was on this machine when it went into a sandbox. */
  machineFolder: Schema.optionalKey(
    Schema.Struct({ path: Schema.String, branch: Schema.NullOr(Schema.String) }),
  ),
  /** The snapshot its `keep` folder was filled from. */
  keptFrom: Schema.optionalKey(ComputeDigest),
  /** Other branches and stashes that its restore did not bring back. */
  refsLost: Schema.optionalKey(NonNegativeInt),
  /** The branch that an offloaded job's files last came as. */
  brought: Schema.optionalKey(Schema.String),
  /** An offloaded job had changed nothing when it was asked for its files. */
  unchanged: Schema.optionalKey(Schema.Literal(true)),
  /** Its last save is of an unfinished merge, with the conflict marks. */
  unmerged: Schema.optionalKey(Schema.Literal(true)),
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

/** The files of the `keep` folder beside the project. */
export const ComputeKept = Schema.Struct({
  /** Whose they are. A fork or subagent that starts from the snapshot gets none of them. */
  threadId: ThreadId,
  /** By path in that folder, with root 0. */
  entries: Schema.Array(ComputeSnapshotEntry),
  leftOut: Schema.optionalKey(ComputeLeftOut),
  /**
   * `entries` are of an earlier save: the new ones did not get here in time (`late`), or the folder
   * can't be read (`unread`).
   */
  older: Schema.optionalKey(Schema.Literals(["late", "unread"])),
});
export type ComputeKept = typeof ComputeKept.Type;

export const ComputeWithheldFile = Schema.Struct({ root: NonNegativeInt, path: ComputePath });

export const ComputeSnapshotManifest = Schema.Struct({
  digest: ComputeDigest,
  workspaceId: ComputeWorkspaceId,
  revision: PositiveInt,
  policyRevision: PositiveInt,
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
  /** Other branches and stashes that did not fit. */
  refsLeft: Schema.optionalKey(NonNegativeInt),
  leftOut: Schema.optionalKey(ComputeLeftOut),
  /** Absent where there is nothing. A T3 from before the folder reads the rest as it is. */
  kept: Schema.optionalKey(ComputeKept),
  verifiedAtMs: NonNegativeInt,
});
export type ComputeSnapshotManifest = typeof ComputeSnapshotManifest.Type;

export const ComputeSnapshotSummary = Schema.Struct({
  digest: ComputeDigest,
  workspaceId: ComputeWorkspaceId,
  revision: PositiveInt,
  pathCount: NonNegativeInt,
  withheldCount: NonNegativeInt,
  refsLeft: Schema.optionalKey(NonNegativeInt),
  leftOut: Schema.optionalKey(ComputeLeftOut),
  verifiedAtMs: NonNegativeInt,
});
export type ComputeSnapshotSummary = typeof ComputeSnapshotSummary.Type;

export const ComputeCaptureResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("captured"), snapshot: ComputeSnapshotSummary }),
  Schema.Struct({ kind: Schema.Literal("approval"), exceptions: ComputeCaptureExceptions }),
]);
export type ComputeCaptureResult = typeof ComputeCaptureResult.Type;

export const ComputeCommitProblem = Schema.Struct({
  rule: Schema.Literals([
    "history",
    "too_many",
    "diverged",
    "checked_out",
    "withheld_file",
    "missing_content",
    "submodule",
    "lfs_pointer",
    "unsafe_link",
    "invalid_path",
    "invalid_object",
  ]),
  commit: ComputeCommit,
  path: Schema.optionalKey(Schema.String),
  /** How many commits there are, if that is too many. */
  count: Schema.optionalKey(NonNegativeInt),
  /** For `withheld_file`: the saved value in it, where its name is not the problem. */
  savedValue: Schema.optionalKey(TrimmedNonEmptyString),
  savedValueRetired: Schema.optionalKey(Schema.Boolean),
  /**
   * Another branch of the thread, if it works in layers. `above`: HEAD has its commits too, and they
   * don't belong on this one. `below`: the new commits may belong there.
   */
  layer: Schema.optionalKey(
    Schema.Struct({
      branch: TrimmedNonEmptyString,
      is: Schema.Literals(["above", "below"]),
    }),
  ),
});
export type ComputeCommitProblem = typeof ComputeCommitProblem.Type;

const ComputeCommitRow = Schema.Struct({
  id: ComputeCommit,
  subject: Schema.String,
  author: Schema.String,
  atMs: NonNegativeInt,
  /** Changed files. For a merge, only those that differ from both sides. */
  files: NonNegativeInt,
  merge: Schema.optionalKey(Schema.Literal(true)),
});

/** Commits made in a sandbox, and whether the project's own branch for the thread has them. */
export const ComputeCommits = Schema.Struct({
  branch: TrimmedNonEmptyString,
  /** The commit the sandbox started from. */
  base: ComputeCommit,
  head: ComputeCommit,
  /** `branch` is at `head`. */
  applied: Schema.Boolean,
  /** Not on `branch` before this, newest first. */
  commits: Schema.Array(ComputeCommitRow),
  /**
   * On this machine before this and on no remote yet. With `instead` also those of the thread's
   * earlier branches, and some of these can be among `commits` too.
   */
  brought: Schema.optionalKey(Schema.Array(ComputeCommitRow)),
  /** Files between `base` and `head` that can run code on the forge. */
  ciFiles: Schema.Array(Schema.String),
  /** Changed files that are in no commit. They stay in the sandbox. */
  uncommitted: NonNegativeInt,
  /** The first 50 of them that a commit would take. */
  uncommittedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The uncommitted ones that a commit with a message leaves out. Before that commit, a file with a
   * saved value is among them only if the last save found it.
   */
  leftOut: Schema.optionalKey(ComputeLeftOut),
  /**
   * How many files a return replaces in the thread's own worktree. They came along uncommitted, and
   * nobody changed them there since. `committed` counts the ones a commit replaces, `either` also
   * the ones an uncommitted change does.
   */
  replaces: Schema.optionalKey(
    Schema.Struct({ committed: NonNegativeInt, either: NonNegativeInt }),
  ),
  /** The thread's own name could not take these commits, so `branch` is the next one that can. */
  instead: Schema.optionalKey(
    Schema.Struct({
      branch: TrimmedNonEmptyString,
      reason: Schema.Literals(["diverged", "checked_out"]),
    }),
  ),
  /** The remote's branch is at `head`. */
  pushed: Schema.optionalKey(Schema.Boolean),
  pushProblem: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(["refused", "signed_out", "unreachable"]),
      message: Schema.String,
    }),
  ),
  /** The sandbox is gone or does not answer. This is what it had saved then. */
  savedAtMs: Schema.optionalKey(NonNegativeInt),
  /** Any of these refuses all commits, and nothing changed. */
  problems: Schema.Array(ComputeCommitProblem),
});
export type ComputeCommits = typeof ComputeCommits.Type;

/** A listing or a file of a sandbox. */
const Seen = {
  /** Only when it comes from the last save, because the sandbox ended or does not answer. */
  savedAtMs: Schema.optionalKey(NonNegativeInt),
};

/** One folder. Names that can hold credentials are never in it. */
export const ComputeFiles = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({ name: Schema.String, kind: Schema.Literals(["file", "directory", "symlink"]) }),
  ),
  truncated: Schema.Boolean,
  ...Seen,
});
export type ComputeFiles = typeof ComputeFiles.Type;

export const ComputeFileSearch = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(256)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_ENTRIES_MAX_LIMIT)),
});
export type ComputeFileSearch = typeof ComputeFileSearch.Type;

/** The files and folders a typed path matches, the closest first, named from the thread's folder. */
export const ComputeFoundFiles = Schema.Struct({
  ...ProjectSearchEntriesResult.fields,
  ...Seen,
});
export type ComputeFoundFiles = typeof ComputeFoundFiles.Type;

export const ComputeFile = Schema.Struct({
  /** Text, up to its first megabyte. */
  content: Schema.String,
  digest: ComputeDigest,
  truncated: Schema.Boolean,
  ...Seen,
});
export type ComputeFile = typeof ComputeFile.Type;

export const ComputeChangedFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.optionalKey(Schema.String),
  change: Schema.Literals(["added", "modified", "deleted", "renamed"]),
  /** Null for a binary file. */
  additions: Schema.NullOr(NonNegativeInt),
  deletions: Schema.NullOr(NonNegativeInt),
});
export type ComputeChangedFile = typeof ComputeChangedFile.Type;

/** All that differs from the commit a sandbox started from, committed or not. */
export const ComputeChanges = Schema.Struct({
  files: Schema.Array(ComputeChangedFile),
  /** Lacks files whose part is too large, and ends early when all of them are. */
  patch: Schema.String,
  /** `files` or `patch` is not all. */
  truncated: Schema.Boolean,
  /** Changed files whose names can hold credentials. They stay in the sandbox. */
  withheld: NonNegativeInt,
  /** Files the last save lacks. Whether they changed is not known. */
  leftOut: Schema.optionalKey(NonNegativeInt),
  /** The last save has none of the files whose names can hold credentials, and `withheld` is 0. */
  withheldUnknown: Schema.optionalKey(Schema.Literal(true)),
  /** Of everything but `savedAtMs`. */
  digest: Schema.optionalKey(ComputeDigest),
  /** The caller has these already: `files` and `patch` are left empty. */
  unchanged: Schema.optionalKey(Schema.Literal(true)),
  ...Seen,
});
export type ComputeChanges = typeof ComputeChanges.Type;

export const ComputeCommitDetails = Schema.Struct({
  /** Cut when it is very long. */
  message: Schema.String,
  /** It has more than one parent. `changes` compares it with the first. */
  merge: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeCommitDetails = typeof ComputeCommitDetails.Type;

/** What one commit changed. */
export const ComputeCommitChanges = Schema.Struct({
  ...ComputeCommitDetails.fields,
  changes: ComputeChanges,
  ...Seen,
});
export type ComputeCommitChanges = typeof ComputeCommitChanges.Type;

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
  /** Names of the saved values its commands got. */
  savedValues: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /** Later starts of the same attempt with a different setup, after a server restart. */
  restarts: Schema.optionalKey(Schema.Array(ComputeRunStart)),
  endedAtMs: Schema.NullOr(NonNegativeInt),
  costMicros: Schema.NullOr(NonNegativeInt),
  /** Still `admitted` at its end: it never reached the agent. */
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

/** What an ended run left. Files go after two weeks, and logs only when there is too much of both. */
export const ComputeRunKept = Schema.Union([
  Schema.Struct({ sizeBytes: NonNegativeInt }),
  Schema.Literal("removed"),
]);
export type ComputeRunKept = typeof ComputeRunKept.Type;

/** `withheld`: left out because of their names. The count is the total when the list is cut. */
const RunWithheld = {
  leftOut: Schema.optionalKey(ComputeLeftOut),
  withheld: Schema.Array(ComputeWithheldFile).check(Schema.isMaxLength(100)),
  withheldCount: NonNegativeInt,
};

/** One attempt of a run, with names for what its record holds by reference. */
export const ComputeRunAttempt = Schema.Struct({
  ...ComputeRunRecord.fields,
  sandboxName: Schema.optionalKey(TrimmedNonEmptyString),
  machineName: Schema.optionalKey(TrimmedNonEmptyString),
  /** What it started from. Null when it never got that far. */
  files: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("commit"), commit: ComputeCommit, ...RunWithheld }),
      Schema.Struct({
        kind: Schema.Literal("saved"),
        savedAtMs: NonNegativeInt,
        /** Changed and in no commit when they were saved. */
        changed: NonNegativeInt,
        ...RunWithheld,
        contents: ComputeRunKept,
      }),
    ]),
  ),
  grants: Schema.Array(ComputeGrantScope),
  jobs: Schema.Array(
    Schema.Struct({
      ...Struct.pick(ComputeJob.fields, ["jobId", "kind", "state", "startedAtMs"]),
      endedAtMs: Schema.NullOr(NonNegativeInt),
    }),
  ),
  /** Absent when it had none. */
  instructions: Schema.optionalKey(ComputeRunKept),
  /** The harness' own transcript. Absent when it never reached the agent. */
  log: Schema.optionalKey(ComputeRunKept),
});
export type ComputeRunAttempt = typeof ComputeRunAttempt.Type;

/** A run's attempts, newest first. */
export const ComputeRun = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  attempts: Schema.Array(ComputeRunAttempt),
});
export type ComputeRun = typeof ComputeRun.Type;
