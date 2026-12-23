import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ComputeAdapter,
  ComputeAdapterId,
  ComputeCommit,
  ComputeCommitMessage,
  ComputeCreateRequest,
  ComputeDigest,
  ComputeExitProof,
  ComputeFailure,
  ComputeGrantId,
  ComputeJobId,
  ComputeLeftOut,
  ComputeLentProviders,
  ComputeMovedSpending,
  ComputeOperationId,
  ComputePath,
  ComputeRawGrant,
  ComputeResourceRequest,
  ComputeRoots,
  ComputeSample,
  ComputeSandboxTarget,
  ComputeTargetRef,
  ComputeWorkspaceId,
  computeRawPermissions,
} from "./compute.ts";
import {
  ComputeCommandOutput,
  ComputeFileResult,
  ComputeInlineOperation,
  ComputeJobEvent,
  ComputeProcessOperation,
  ComputeTerminalAction,
  computeRawPermission,
} from "./computeOperation.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import {
  ComputeCaptureExceptions,
  ComputeChanges,
  ComputeCommitDetails,
  ComputeFileSearch,
  ComputeFoundFiles,
} from "./computeWorkspace.ts";

export const COMPUTE_WORKER_VERSION = 1;
export const COMPUTE_CHUNK_MAX_BASE64 = 256 * 1024;
const Chunk = Schema.String.check(Schema.isMaxLength(COMPUTE_CHUNK_MAX_BASE64), Schema.isBase64());
const Version = Schema.Literal(COMPUTE_WORKER_VERSION);
const Author = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

// Only the controller can send workspace and skill installation commands.
export const ComputeWorkspaceCommand = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("capture"),
    revision: PositiveInt,
    exceptions: Schema.optionalKey(ComputeCaptureExceptions),
    /** What a person approved for an earlier snapshot. A file's size stays approved for its path. */
    approved: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ root: NonNegativeInt, path: ComputePath, digest: ComputeDigest }),
      ),
    ),
    /**
     * The caller reads `leftOut`. `unsavable` leaves out what nobody can approve, and `unapproved`
     * also what nobody has, for which the worker asks otherwise.
     */
    leaveOut: Schema.optionalKey(Schema.Literals(["unsavable", "unapproved"])),
    /** Files that look as they did at an earlier save count as unchanged, without reading them. */
    quick: Schema.optionalKey(Schema.Literal(true)),
    /** Branches that end at or before it have nothing of the sandbox's own. */
    start: Schema.optionalKey(ComputeCommit),
    /** The caller can read a base in two packs. Otherwise each new commit needs a full one. */
    twoPacks: Schema.optionalKey(Schema.Literal(true)),
    /** Fails as `not_found` once the folders hold other files than this workspace was restored to. */
    unreplaced: Schema.optionalKey(Schema.Literal(true)),
    /** Takes the files of an unfinished merge as they are. Otherwise it fails as `merge`. */
    unmerged: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("restore"),
    revision: PositiveInt,
    manifest: ComputeDigest,
    // Beside the manifest, so who commits never changes a snapshot's digest.
    author: Schema.optionalKey(
      Schema.Struct({ name: Schema.optionalKey(Author), email: Schema.optionalKey(Author) }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("commits"),
    start: ComputeCommit,
    /** Commits of this one are left out too, if it is known there. */
    tip: Schema.NullOr(ComputeCommit),
  }),
  // Only reads. Without a start it compares with `HEAD`.
  Schema.Struct({
    kind: Schema.Literal("changes"),
    start: Schema.optionalKey(ComputeCommit),
    /** Only what this commit changed. A worker from before it was added compares all files. */
    commit: Schema.optionalKey(ComputeCommit),
  }),
  // Only reads.
  Schema.Struct({ kind: Schema.Literal("searchFiles"), ...ComputeFileSearch.fields }),
  // Commits what is uncommitted, except files T3 never takes out and ones that only another user can
  // read. Fails as `busy` past `expectedHead`.
  Schema.Struct({
    kind: Schema.Literal("commit"),
    message: ComputeCommitMessage,
    expectedHead: ComputeCommit,
    /** Answers `uncommitted` instead. A worker from before it was added commits all the same. */
    list: Schema.optionalKey(Schema.Literal(true)),
    /** These stay uncommitted. */
    without: Schema.optionalKey(Schema.Array(ComputePath)),
  }),
  // Adds checked commits to the root's repository as `branch`, or as the next free name beside it.
  Schema.Struct({
    kind: Schema.Literal("receive"),
    branch: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    head: ComputeCommit,
    pack: ComputeDigest,
  }),
  // Deletes the workspace's folders, only while the snapshot with the content `saved` has all that is
  // in them and Git doesn't ignore. `check` only asks. Null is for a copy that no thread worked in.
  // `folderOnly` leaves what the thread's account has beside them, such as its caches.
  Schema.Struct({
    kind: Schema.Literal("empty"),
    saved: Schema.NullOr(ComputeDigest),
    check: Schema.optionalKey(Schema.Literal(true)),
    folderOnly: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ kind: Schema.Literal("installSkills"), manifest: ComputeDigest }),
  // Puts a staged blob where jobs can read it, outside every root.
  Schema.Struct({
    kind: Schema.Literal("attach"),
    name: Schema.String.check(Schema.isPattern(/^\w[\w.-]{0,254}$/)),
    digest: ComputeDigest,
    sizeBytes: NonNegativeInt,
  }),
  /** Makes one archive of a folder or file within the roots. */
  Schema.Struct({ kind: Schema.Literal("pack"), path: ComputePath }),
  Schema.Struct({
    kind: Schema.Literal("fetchBlob"),
    digest: ComputeDigest,
    offset: NonNegativeInt,
  }),
  // Takes the blob from another thread of `project` in the sandbox, and lets later ones take theirs
  // from this one. The caller has the blob and could send it.
  Schema.Struct({
    kind: Schema.Literal("reuseBlob"),
    digest: ComputeDigest,
    project: ComputeDigest,
  }),
  Schema.Struct({
    kind: Schema.Literal("stageBlob"),
    digest: ComputeDigest,
    offset: NonNegativeInt,
    base64: Chunk,
    final: Schema.Boolean,
  }),
  // Cuts a staged blob into blobs of these sizes. The worker names each by its own digest.
  Schema.Struct({
    kind: Schema.Literal("splitBlob"),
    digest: ComputeDigest,
    sizes: Schema.Array(NonNegativeInt).check(Schema.isMaxLength(10_000)),
  }),
]);
export type ComputeWorkspaceCommand = typeof ComputeWorkspaceCommand.Type;

export const ComputeWorkerCommand = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sample") }),
  Schema.Struct({
    kind: Schema.Literal("dispatch"),
    operation: ComputeInlineOperation,
    /** What it reads leaves the sandbox: only from the roots, and no file T3 keeps back. */
    toPublish: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("dispatch"),
    operation: ComputeProcessOperation,
    jobId: ComputeJobId,
    expiresAtMs: PositiveInt,
    resources: Schema.NullOr(ComputeResourceRequest),
    /** The saved values that `operation` names. Nothing keeps or logs them. */
    environment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literals(["inspect", "cancel"]),
    jobId: ComputeJobId,
    /** How many characters of each stream to return, also from a job that still runs. */
    output: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("terminal"),
    jobId: ComputeJobId,
    action: ComputeTerminalAction,
  }),
  Schema.Struct({ kind: Schema.Literal("events"), jobId: ComputeJobId, after: NonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("tunnel"), serviceJobId: ComputeJobId, port: PortSchema }),
  Schema.Struct({
    kind: Schema.Literal("connect"),
    host: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    port: PortSchema,
  }),
  // A port of a machine on a sandbox's `localhost`. Each of the three answers with one byte first:
  // 1 once it is open, 0 when it can't be. Before that, `accept` sends 2 while it waits.
  /** Holds the port for the account of the roots, until the call ends. */
  Schema.Struct({ kind: Schema.Literal("listen"), port: PortSchema }),
  /** Carries the next connection to a port that `listen` holds. */
  Schema.Struct({ kind: Schema.Literal("accept"), port: PortSchema }),
  /** Only for a machine itself: carries a connection to a port on its own `localhost`. */
  Schema.Struct({ kind: Schema.Literal("machinePort"), port: PortSchema }),
  // Only for a machine itself: makes a staged archive the whole content of `folder`.
  /** Whether `folder` can be filled, and where it is. Only here may it start with `~/`. */
  Schema.Struct({
    kind: Schema.Literal("deliver"),
    step: Schema.Literal("check"),
    folder: ComputePath,
  }),
  /** Unpacks beside `folder`, which stays as it is. */
  Schema.Struct({
    kind: Schema.Literal("deliver"),
    step: Schema.Literal("unpack"),
    folder: ComputePath,
    digest: ComputeDigest,
    /** Another project's delivery is kept when this one takes its place. */
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("deliver"),
    step: Schema.Literal("swap"),
    folder: ComputePath,
  }),
  /** Removes what was sent and not put in place. */
  Schema.Struct({
    kind: Schema.Literal("deliver"),
    step: Schema.Literal("discard"),
    folder: ComputePath,
    /** Kept folders that the agent has heard of. Any other is named again next time. */
    named: Schema.optionalKey(Schema.Array(ComputePath)),
  }),
  /** Only for a machine itself: runs the grant's own command, which this does not name. */
  Schema.Struct({
    kind: Schema.Literal("start"),
    jobId: ComputeJobId,
    expiresAtMs: PositiveInt,
  }),
  ComputeWorkspaceCommand,
]);
export type ComputeWorkerCommand = typeof ComputeWorkerCommand.Type;

export const ComputeWorkerContext = Schema.Struct({
  threadId: ThreadId,
  bindingRevision: NonNegativeInt,
  policyRevision: PositiveInt,
  workspaceId: ComputeWorkspaceId,
  roots: ComputeRoots,
});
export type ComputeWorkerContext = typeof ComputeWorkerContext.Type;

const Correlation = {
  version: Version,
  operationId: ComputeOperationId,
  target: ComputeTargetRef,
};

export const ComputeWorkerRequest = Schema.Struct({
  ...Correlation,
  context: ComputeWorkerContext,
  command: ComputeWorkerCommand,
});
export type ComputeWorkerRequest = typeof ComputeWorkerRequest.Type;

export const ComputeWorkerJobStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("running"),
    handle: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    output: Schema.optionalKey(ComputeCommandOutput),
  }),
  Schema.Struct({
    state: Schema.Literal("exited"),
    exit: ComputeExitProof,
    output: Schema.optionalKey(ComputeCommandOutput),
  }),
  Schema.Struct({ state: Schema.Literal("unknown") }),
]);
export type ComputeWorkerJobStatus = typeof ComputeWorkerJobStatus.Type;

export const ComputeWorkerResult = Schema.Union([
  ComputeFileResult,
  Schema.Struct({
    kind: Schema.Literal("ack"),
    /** After a restore: other branches and stashes that did not come back. */
    refsLost: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({ kind: Schema.Literal("sample"), sample: ComputeSample }),
  Schema.Struct({
    kind: Schema.Literal("job"),
    jobId: ComputeJobId,
    status: ComputeWorkerJobStatus,
  }),
  Schema.Struct({ kind: Schema.Literal("manifest"), digest: ComputeDigest }),
  Schema.Struct({
    kind: Schema.Literal("packed"),
    digest: ComputeDigest,
    sizeBytes: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("delivered"),
    files: NonNegativeInt,
    /** Where earlier content went that nobody else has: changed since, or another project's. */
    kept: Schema.optionalKey(Schema.Array(ComputePath)),
  }),
  /** Where a folder is that can be filled, once the approved command in `running` has ended. */
  Schema.Struct({
    kind: Schema.Literal("folder"),
    path: ComputePath,
    running: Schema.optionalKey(ComputeJobId),
  }),
  Schema.Struct({ kind: Schema.Literal("approval"), exceptions: ComputeCaptureExceptions }),
  Schema.Struct({
    kind: Schema.Literal("commits"),
    head: Schema.NullOr(ComputeCommit),
    uncommitted: NonNegativeInt,
    uncommittedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The uncommitted ones that no commit can take. */
    leftOut: Schema.optionalKey(ComputeLeftOut),
    /** How many commits come after `start` and `tip`. Null when `head` does not build on `start`. */
    ahead: Schema.NullOr(NonNegativeInt),
    pack: Schema.NullOr(ComputeDigest),
  }),
  Schema.Struct({ kind: Schema.Literal("committed"), head: ComputeCommit }),
  /** What a commit would take. `files` is a blob with the path and content of each. */
  Schema.Struct({ kind: Schema.Literal("uncommitted"), files: ComputeDigest }),
  Schema.Struct({
    kind: Schema.Literal("changes"),
    changes: ComputeChanges,
    /** Of the `commit` that was asked for. */
    commit: Schema.optionalKey(ComputeCommitDetails),
  }),
  Schema.Struct({ kind: Schema.Literal("foundFiles"), found: ComputeFoundFiles }),
  Schema.Struct({
    kind: Schema.Literal("received"),
    /** Null when `HEAD` had them all. */
    branch: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    kind: Schema.Literal("blob"),
    digest: ComputeDigest,
    offset: NonNegativeInt,
    base64: Chunk,
    final: Schema.Boolean,
    /** The size of the whole blob. A worker from before it was added leaves it out. */
    total: Schema.optionalKey(NonNegativeInt),
  }),
]);
export type ComputeWorkerResult = typeof ComputeWorkerResult.Type;

// NDJSON on the supervisor pipe. Correlate every frame before routing bytes to a handle.
export const ComputeWorkerFrame = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), version: Version, target: ComputeTargetRef }),
  Schema.Struct({ kind: Schema.Literal("request"), ...ComputeWorkerRequest.fields }),
  Schema.Struct({ kind: Schema.Literal("result"), ...Correlation, result: ComputeWorkerResult }),
  Schema.Struct({ kind: Schema.Literal("event"), ...Correlation, event: ComputeJobEvent }),
  Schema.Struct({
    kind: Schema.Literal("data"),
    ...Correlation,
    sequence: NonNegativeInt,
    base64: Chunk,
    /** Asks for `received` once it is there, also when nobody reads it yet. */
    awaited: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("received"),
    ...Correlation,
    sequence: NonNegativeInt,
  }),
  Schema.Struct({ kind: Schema.Literal("end"), ...Correlation }),
  Schema.Struct({ kind: Schema.Literal("failure"), ...Correlation, failure: ComputeFailure }),
]);
export type ComputeWorkerFrame = typeof ComputeWorkerFrame.Type;

export const ComputeProvision = Schema.Struct({
  ...ComputeCreateRequest.fields,
  operationId: ComputeOperationId,
  validUntilMs: PositiveInt,
  policyRevision: PositiveInt,
  /** Fails rather than use one of the plan's last starts of the day. A person's own has no such limit. */
  keepStarts: Schema.optionalKey(NonNegativeInt),
  /** The most a start may cost once the plan has no more. While that can be paid, none are kept. */
  paidStartMicros: Schema.optionalKey(PositiveInt),
  /** Nothing smaller will do. Only a machine that lends its providers would choose that itself. */
  whole: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeProvision = typeof ComputeProvision.Type;

// There is no start, wake, arbitrary URL or host command in the adapter protocol.
export const ComputeAdapterCommand = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("enrollment") }),
  Schema.Struct({
    kind: Schema.Literal("inventory"),
    /** Those whose work is all saved, only sent to a machine that lends its providers. */
    saved: Schema.optionalKey(Schema.Array(ComputeTargetRef)),
  }),
  /** What the machine lends. It first counts what is `moved` to its budget, each once. */
  Schema.Struct({ kind: Schema.Literal("lent"), moved: Schema.optionalKey(ComputeMovedSpending) }),
  Schema.Struct({ kind: Schema.Literal("create"), request: ComputeProvision }),
  /** What became of a create whose answer was lost. It never creates. */
  Schema.Struct({ kind: Schema.Literal("recover"), request: ComputeProvision }),
  Schema.Struct({ kind: Schema.Literal("stop"), target: ComputeTargetRef }),
  Schema.Struct({
    kind: Schema.Literal("extend"),
    target: ComputeTargetRef,
    validUntilMs: PositiveInt,
  }),
  Schema.Struct({ kind: Schema.Literal("worker"), request: ComputeWorkerRequest }),
]);
export type ComputeAdapterCommand = typeof ComputeAdapterCommand.Type;

export const ComputePeerRequest = Schema.Struct({
  version: Version,
  operationId: ComputeOperationId,
  environmentId: EnvironmentId,
  adapterId: ComputeAdapterId,
  namespace: ComputeDigest,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  command: ComputeAdapterCommand,
}).check(
  Schema.makeFilter(
    ({ command, adapterId, operationId }) => {
      if (command.kind === "create" || command.kind === "recover") {
        return (
          command.request.adapterId === adapterId && command.request.operationId === operationId
        );
      }
      if (command.kind !== "worker") return true;
      const { request } = command;
      const action = request.command;
      return (
        request.operationId === operationId &&
        request.context.bindingRevision > 0 &&
        (action.kind !== "dispatch" || !("jobId" in action) || action.resources !== null)
      );
    },
    { expected: "a matching adapter and operation" },
  ),
);
export type ComputePeerRequest = typeof ComputePeerRequest.Type;

export const ComputeAdapterResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("enrollment"), adapter: ComputeAdapter }),
  Schema.Struct({ kind: Schema.Literal("inventory"), targets: Schema.Array(ComputeSandboxTarget) }),
  Schema.Struct({ kind: Schema.Literal("lent"), lent: ComputeLentProviders }),
  Schema.Struct({ kind: Schema.Literal("created"), target: ComputeSandboxTarget }),
  Schema.Struct({ kind: Schema.Literal("stopping") }),
  Schema.Struct({ kind: Schema.Literal("extended") }),
  Schema.Struct({ kind: Schema.Literal("worker"), result: ComputeWorkerResult }),
]);
export type ComputeAdapterResult = typeof ComputeAdapterResult.Type;

export const ComputePeerResponse = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("result"), result: ComputeAdapterResult }),
  Schema.Struct({ kind: Schema.Literal("failure"), failure: ComputeFailure }),
]);
export type ComputePeerResponse = typeof ComputePeerResponse.Type;

// A separately authorized full link carries raw calls. These fields can only narrow its authority.
export const ComputeRawPeerRequest = Schema.Struct({
  namespace: ComputeDigest,
  grantId: ComputeGrantId,
  grantRevision: PositiveInt,
  expiresAtMs: PositiveInt,
  scope: ComputeRawGrant,
  request: ComputeWorkerRequest,
}).check(
  Schema.makeFilter(
    ({ scope, request, expiresAtMs }) => {
      const { command, target, context } = request;
      const allowed = computeRawPermissions(scope);
      const exec = allowed.includes("exec");
      const starts = scope.deploy?.command !== undefined;
      const fills = (exec || scope.deploy !== undefined) && context.roots.length === 1;
      if (
        scope.target.targetId !== target.targetId ||
        scope.target.generation !== target.generation ||
        !context.roots.every((root) => scope.roots.includes(root))
      )
        return false;
      switch (command.kind) {
        case "dispatch": {
          const permission = computeRawPermission(command.operation);
          return (
            permission !== null &&
            allowed.includes(permission) &&
            (!("jobId" in command) ||
              (command.resources === null && command.expiresAtMs <= expiresAtMs))
          );
        }
        case "terminal":
          return exec;
        case "events":
        case "cancel":
        case "inspect":
          return exec || starts;
        case "machinePort":
          return exec;
        case "start":
          return starts && context.roots.length === 1 && command.expiresAtMs <= expiresAtMs;
        // Files go to one folder, named from the first piece on.
        case "fetchBlob":
        case "stageBlob":
          return fills;
        case "deliver":
          return fills && context.roots[0] === command.folder;
        default:
          return false;
      }
    },
    { expected: "a raw operation within the granted target, roots and permissions" },
  ),
);
export type ComputeRawPeerRequest = typeof ComputeRawPeerRequest.Type;

export const ComputePeerMessage = Schema.Union([ComputePeerRequest, ComputeRawPeerRequest]);
export type ComputePeerMessage = typeof ComputePeerMessage.Type;
