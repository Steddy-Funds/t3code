import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Rpc from "effect/rpc/Rpc";

import {
  EnvironmentId,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ComputeAdapter,
  ComputeAdapterId,
  ComputeBindingStatus,
  ComputeBudget,
  ComputeBudgetPolicy,
  ComputeClientRequestId,
  ComputeCommit,
  ComputeCommitMessage,
  ComputeDigest,
  ComputeEligibility,
  ComputeExtraStartLimits,
  ComputeFailure,
  ComputeGrant,
  ComputeGrantId,
  ComputeCreateGrant,
  ComputeCreateRequest,
  ComputeSandboxScope,
  ComputeHold,
  ComputeHoldId,
  ComputeInventory,
  type ComputeJob,
  ComputeLeftOut,
  ComputeMachine,
  ComputeMachineRequest,
  ComputeMoveTo,
  ComputePath,
  ComputeProvider,
  ComputeProviderCheck,
  ComputeProviderInstanceId,
  ComputeProviders,
  ComputeRawScope,
  ComputeResourceRequest,
  ComputeRoots,
  ComputeSandboxes,
  ComputeSandboxTarget,
  ComputeStartChoice,
  ComputeStartPlace,
  ComputeStartProblem,
  ComputeStrategy,
  ComputeSwitch,
  ComputeTargetId,
  ComputeTargetRef,
  computeDeployStandsAlone,
} from "./compute.ts";
import {
  type ComputeCommandOutput,
  ComputeDispatchInput,
  ComputeDispatchResult,
  ComputeJobInput,
  ComputeProcessOperation,
} from "./computeOperation.ts";
import {
  ComputeCaptureExceptions,
  ComputeCaptureResult,
  ComputeChanges,
  ComputeCommitChanges,
  ComputeCommits,
  ComputeFile,
  ComputeFiles,
  ComputeFileSearch,
  ComputeFoundFiles,
  ComputeRun,
  ComputeSnapshotEntry,
  ComputeSnapshotSummary,
  ComputeWithheldFile,
  ComputeWorkspaceSource,
} from "./computeWorkspace.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const ComputeThreadInput = Schema.Struct({ threadId: ThreadId });
export type ComputeThreadInput = typeof ComputeThreadInput.Type;

const Request = {
  threadId: ThreadId,
  clientRequestId: ComputeClientRequestId,
};
const BoundRequest = { ...Request, bindingRevision: PositiveInt };

export const ComputeListInput = Schema.Struct({
  threadId: ThreadId,
  resources: Schema.optionalKey(ComputeResourceRequest),
  ttlSeconds: Schema.optionalKey(PositiveInt),
});
export type ComputeListInput = typeof ComputeListInput.Type;

export const ComputePlaceInput = Schema.Struct({
  ...Request,
  resources: ComputeResourceRequest,
  ttlSeconds: PositiveInt,
  target: Schema.optionalKey(ComputeTargetRef),
});
export type ComputePlaceInput = typeof ComputePlaceInput.Type;

export const ComputeBindInput = Schema.Struct({
  ...Request,
  expectedRevision: NonNegativeInt,
  target: ComputeTargetRef,
  source: ComputeWorkspaceSource,
  holdId: Schema.optionalKey(ComputeHoldId),
});
export type ComputeBindInput = typeof ComputeBindInput.Type;

export const ComputeUnbindInput = Schema.Struct(BoundRequest);
export type ComputeUnbindInput = typeof ComputeUnbindInput.Type;

/**
 * Unbinds a thread and takes the sandbox's work along: into the thread's own worktree, or else into
 * a new one on the branch its commits come to. If there is nothing to take, no worktree is made.
 */
export const ComputeReturnInput = Schema.Struct({
  ...BoundRequest,
  /** Whether uncommitted changes come along. They stay uncommitted. */
  changes: Schema.Boolean,
  /** Leaves the thread's own worktree as it is. */
  newWorktree: Schema.optionalKey(Schema.Literal(true)),
  /** Asks a sandbox that doesn't answer for nothing newer. One that has ended is never asked. */
  fromLastSave: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeReturnInput = typeof ComputeReturnInput.Type;

/** After any other than `returned` the thread is still in its sandbox, and nothing has changed. */
export const ComputeReturnResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("returned"),
    status: ComputeBindingStatus,
    /** Where the thread goes on, if not in the project's folder as before. */
    worktreePath: Schema.optionalKey(Schema.String),
    branch: Schema.optionalKey(Schema.String),
    /** What the last save left out. It stays in the sandbox. */
    leftOut: Schema.optionalKey(ComputeLeftOut),
    /** Files with credentials. They stay there too. */
    withheldCount: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("clash"),
    /** The first files of the thread's own worktree that are in the way, and how many there are. */
    files: Schema.Array(Schema.String),
    count: NonNegativeInt,
    /** They are files of the sandbox that a new worktree can't take either. */
    inNewWorktree: Schema.optionalKey(Schema.Literal(true)),
    /** The worktree has commits the sandbox doesn't have. */
    diverged: Schema.optionalKey(Schema.Boolean),
    /** It is not on the branch it had when the thread went into its sandbox. Null for no branch. */
    branch: Schema.optionalKey(
      Schema.Struct({
        now: Schema.NullOr(Schema.String),
        before: Schema.NullOr(Schema.String),
      }),
    ),
    /** The Git command that isn't finished there. */
    unfinished: Schema.optionalKey(
      Schema.Literals(["merge", "rebase", "cherry-pick", "revert", "bisect"]),
    ),
    /** Another thread that is in a turn there. */
    thread: Schema.optionalKey(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
  }),
  Schema.Struct({ kind: Schema.Literal("problems"), commits: ComputeCommits }),
]);
export type ComputeReturnResult = typeof ComputeReturnResult.Type;

export const ComputeCreateInput = Schema.Struct({
  ...Request,
  ...ComputeCreateRequest.fields,
  /** What a start beyond the provider's plan may cost, besides `maxCostMicros`. Absent: nothing. */
  maxStartMicros: Schema.optionalKey(PositiveInt),
});
export type ComputeCreateInput = typeof ComputeCreateInput.Type;

export const ComputeLeaseInput = Schema.Struct({
  ...Request,
  target: ComputeTargetRef,
  ttlSeconds: PositiveInt,
  maxCostMicros: NonNegativeInt,
});
export type ComputeLeaseInput = typeof ComputeLeaseInput.Type;

export const ComputeReleaseInput = Schema.Struct({ ...Request, holdId: ComputeHoldId });
export type ComputeReleaseInput = typeof ComputeReleaseInput.Type;
export const ComputeStopInput = Schema.Struct({
  ...Request,
  target: ComputeTargetRef,
  /** As for `ComputeStopSandboxInput`, but only for what jobs of other threads left. */
  withoutSaving: Schema.optionalKey(Schema.Array(ThreadId)),
});
export type ComputeStopInput = typeof ComputeStopInput.Type;

/** An administrator ends a sandbox, also one that threads still use. */
export const ComputeStopSandboxInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  target: ComputeTargetRef,
  /**
   * A sandbox with work that can't be saved runs on, and the request fails with the reason
   * `unsaved`. These are the threads a person was shown then and gives up. Others are still saved.
   * One of a linked machine names no threads. Any list, also an empty one, gives up its work.
   */
  withoutSaving: Schema.optionalKey(Schema.Array(ThreadId)),
});
export type ComputeStopSandboxInput = typeof ComputeStopSandboxInput.Type;

// Resolve the current link incarnation at issuance. A client cannot supply it.
export const ComputeGrantInput = Schema.Struct({
  ...Request,
  expiresAtMs: PositiveInt,
  scope: Schema.Union([
    ComputeSandboxScope,
    ComputeCreateGrant,
    Schema.Struct({ ...ComputeRawScope.fields, environmentId: EnvironmentId }).check(
      computeDeployStandsAlone,
    ),
  ]),
});
export type ComputeGrantInput = typeof ComputeGrantInput.Type;

export const ComputeRevokeInput = Schema.Struct({
  ...Request,
  grantId: ComputeGrantId,
  expectedRevision: PositiveInt,
});
export type ComputeRevokeInput = typeof ComputeRevokeInput.Type;

/** Asks the user for a machine, by its name or environment ID. */
export const ComputeAskMachineInput = Schema.Struct({
  ...Request,
  /** Without one, the machine this server runs on. */
  machine: Schema.optionalKey(TrimmedNonEmptyString),
  reason: ComputeMachineRequest.fields.reason,
  access: ComputeMachineRequest.fields.access,
  folders: Schema.optionalKey(ComputeRoots),
  minutes: Schema.optionalKey(PositiveInt),
  deploy: ComputeMachineRequest.fields.deploy,
});
export type ComputeAskMachineInput = typeof ComputeAskMachineInput.Type;

/** Puts what a sandbox built on a machine. */
export const ComputeDeployInput = Schema.Struct({
  ...Request,
  bindingRevision: PositiveInt,
  /** Its name or environment ID. */
  machine: TrimmedNonEmptyString,
  /** A folder or file in the sandbox. */
  path: ComputePath,
  /** On the machine, by its full path or from `~/`. It holds exactly what was sent. */
  folder: ComputePath,
});
export type ComputeDeployInput = typeof ComputeDeployInput.Type;

export interface ComputeDeployment {
  readonly machine: string;
  readonly folder: string;
  /** Absent when the call repeats one that had already started the command. */
  readonly files?: number;
  readonly sizeBytes?: number;
  /** Where earlier content is that was changed since, or came from another project. */
  readonly kept?: ReadonlyArray<string>;
  /** The command that was approved with the folder. */
  readonly job?: ComputeJob;
  readonly output?: ComputeCommandOutput;
  /** The files are there, but the command did not run. */
  readonly notStarted?: Pick<ComputeFailure, "code" | "reason">;
}

export const ComputeOpenPortInput = Schema.Struct({
  threadId: ThreadId,
  bindingRevision: PositiveInt,
  /** Its name or environment ID. */
  machine: TrimmedNonEmptyString,
  port: PortSchema,
  /** The port on the sandbox's `localhost`. Without it, the same number. */
  localPort: Schema.optionalKey(PortSchema.check(Schema.isGreaterThanOrEqualTo(1024))),
});
export type ComputeOpenPortInput = typeof ComputeOpenPortInput.Type;

export const ComputeClosePortInput = Schema.Struct({ threadId: ThreadId, localPort: PortSchema });
export type ComputeClosePortInput = typeof ComputeClosePortInput.Type;

/** Answers a `machine_request` card. `allow` makes the grant and needs an administrator. */
export const ComputeAnswerMachineInput = Schema.Struct({
  ...Request,
  turnItemId: TurnItemId,
  answer: Schema.Literals(["allow", "decline"]),
});
export type ComputeAnswerMachineInput = typeof ComputeAnswerMachineInput.Type;

export const ComputeSetBudgetInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  expectedRevision: NonNegativeInt,
  policy: ComputeBudgetPolicy,
  /**
   * From when the spending starts again every month, at most a month ago. The policy's end is then
   * ignored. Null: it ends when the policy says. Absent: unchanged.
   */
  monthlyFromMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type ComputeSetBudgetInput = typeof ComputeSetBudgetInput.Type;

export const ComputeConfigureAdapterInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  expectedRevision: NonNegativeInt,
  environmentId: EnvironmentId,
  provider: ComputeProvider,
  instanceId: ComputeProviderInstanceId,
  enabled: Schema.Boolean,
  /** Only for one that is enabled. Asking again without it ends the draining. */
  draining: Schema.optionalKey(Schema.Boolean),
});
export type ComputeConfigureAdapterInput = typeof ComputeConfigureAdapterInput.Type;

/** A key only ever goes to the server. Nothing gives it back. */
const ComputeAccountInput = Schema.Union([
  Schema.Struct({ by: Schema.Literal("machine") }),
  Schema.Struct({
    by: Schema.Literal("key"),
    key: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  }),
]);

/** Tries a saved provider, or an account before it is saved. Creates nothing. */
export const ComputeTestProviderInput = Schema.Union([
  Schema.Struct({ adapterId: ComputeAdapterId }),
  Schema.Struct({ provider: ComputeProvider, account: ComputeAccountInput }),
]);
export type ComputeTestProviderInput = typeof ComputeTestProviderInput.Type;

/** Adds or changes one. A new account is tried first, and nothing is saved if that fails. */
export const ComputeSaveProviderInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  /** Absent: a new one. */
  adapterId: Schema.optionalKey(ComputeAdapterId),
  /** 0 for a new one. */
  expectedRevision: NonNegativeInt,
  provider: ComputeProvider,
  /** Of the linked machine, for the kind `machine`. */
  environmentId: Schema.optionalKey(EnvironmentId),
  /** Only puts one in the state `new_link` on the link its machine has now. */
  newLink: Schema.optionalKey(Schema.Literal(true)),
  /**
   * For the kind `machine`: own providers it replaces. In one step they go off, what they spent
   * counts there, and their limit here becomes 0. Without its answer nothing changes.
   */
  replaces: Schema.optionalKey(Schema.Array(ComputeAdapterId).check(Schema.isMaxLength(64))),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  enabled: Schema.Boolean,
  /** Absent: unchanged, or the machine's own for a new one. */
  account: Schema.optionalKey(ComputeAccountInput),
  /** Those that are on. A price is only needed where the provider doesn't tell it. */
  sizes: Schema.Array(
    Schema.Struct({
      product: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      hourlyMicros: Schema.optionalKey(NonNegativeInt),
    }),
  ).check(Schema.isMaxLength(64)),
  createWithoutAsking: Schema.Boolean,
  /**
   * Also turns off the provider's setting that lets sandboxes open pages in the browser of its
   * machine, which none is made with. Only with a person's yes: it holds for all sandboxes there.
   */
  closeBrowser: Schema.optionalKey(Schema.Literal(true)),
  capMicros: Schema.optionalKey(NonNegativeInt),
  /**
   * `capMicros` starts again every month from then. Null: with the total for everything. Absent:
   * unchanged.
   */
  monthlyFromMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** Null: only starts its plan includes. Absent: unchanged. */
  extraStarts: Schema.optionalKey(Schema.NullOr(ComputeExtraStartLimits)),
  /**
   * A new total for everything, saved in the same step. Only with a person's yes to these two
   * values, and only while the budget is still the one they saw.
   */
  total: Schema.optionalKey(
    Schema.Struct({
      expectedRevision: PositiveInt,
      capMicros: NonNegativeInt,
      endsAtMs: PositiveInt,
    }),
  ),
  /**
   * The limits for everything, needed for the first provider with a price. Ignored after that. A
   * linked machine has its own.
   */
  limits: Schema.optionalKey(
    Schema.Struct({
      capMicros: NonNegativeInt,
      endsAtMs: PositiveInt,
      maxTtlSeconds: PositiveInt,
      quota: ComputeResourceRequest,
      /** As in `ComputeSetBudgetInput`. */
      monthlyFromMs: Schema.optionalKey(NonNegativeInt),
    }),
  ),
});
export type ComputeSaveProviderInput = typeof ComputeSaveProviderInput.Type;

/** Installs Docker Sandboxes on the server's machine, signs in and saves the provider. */
export const ComputeSetUpProviderInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  /** Absent: goes on with what was asked for before. */
  save: Schema.optionalKey(
    Schema.Struct(Struct.omit(ComputeSaveProviderInput.fields, ["clientRequestId"])),
  ),
});
export type ComputeSetUpProviderInput = typeof ComputeSetUpProviderInput.Type;

export const ComputeRemoveProviderInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  adapterId: ComputeAdapterId,
  expectedRevision: PositiveInt,
  /** Without it, one whose sandboxes still run stays, and the request fails as `running`. */
  stopRunning: Schema.Boolean,
  /** As for stopping one sandbox. */
  withoutSaving: Schema.optionalKey(Schema.Array(ThreadId)),
  /** Those of `overdue` that a person was asked about, and said to go on without. */
  overdueGone: Schema.optionalKey(Schema.Array(ComputeTargetId)),
});
export type ComputeRemoveProviderInput = typeof ComputeRemoveProviderInput.Type;

export const ComputeOrderProvidersInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  /** Those left out come after these, as they were. */
  adapterIds: Schema.Array(ComputeAdapterId).check(Schema.isMaxLength(256)),
  strategy: ComputeStrategy,
});
export type ComputeOrderProvidersInput = typeof ComputeOrderProvidersInput.Type;

/** Lets a linked machine create sandboxes here, or no longer. What runs goes on to its end. */
export const ComputeAllowLinkInput = Schema.Struct({
  clientRequestId: ComputeClientRequestId,
  link: TrimmedNonEmptyString,
  allowed: Schema.Boolean,
});
export type ComputeAllowLinkInput = typeof ComputeAllowLinkInput.Type;

export const ComputeThreadStartInput = Schema.Struct({
  projectId: ProjectId,
  providerInstanceId: ProviderInstanceId,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type ComputeThreadStartInput = typeof ComputeThreadStartInput.Type;

/** Where the thread starts by default, and why it can't have a sandbox although it should. */
export const ComputeThreadStart = Schema.Struct({
  default: ComputeStartPlace,
  /** Whether its project or the setting for all projects says so. Absent for the budget's own. */
  setBy: Schema.optionalKey(Schema.Literals(["project", "projects"])),
  problem: Schema.optionalKey(ComputeStartProblem),
  /** In the order they are tried. */
  choices: Schema.optionalKey(Schema.Array(ComputeStartChoice)),
  /** The server can start one with the checkout's uncommitted changes. */
  takesUncommitted: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeThreadStart = typeof ComputeThreadStart.Type;

export const ComputeStartMachinesInput = Schema.Struct({
  projectId: ProjectId,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type ComputeStartMachinesInput = typeof ComputeStartMachinesInput.Type;

/** The machines a new thread can be given at its start. */
export const ComputeStartMachines = Schema.Struct({
  machines: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      name: TrimmedNonEmptyString,
      /** Where work on it would begin. Only known for this server's own machine. */
      folder: Schema.optionalKey(ComputePath),
    }),
  ),
  longestMs: PositiveInt,
  /** Why a thread in these modes can't have any. */
  problem: Schema.optionalKey(ComputeStartProblem),
});
export type ComputeStartMachines = typeof ComputeStartMachines.Type;

export const ComputeCaptureInput = Schema.Struct({
  ...BoundRequest,
  exceptions: Schema.optionalKey(ComputeCaptureExceptions),
});
export type ComputeCaptureInput = typeof ComputeCaptureInput.Type;

export const ComputeSnapshotInput = Schema.Struct({
  threadId: ThreadId,
  digest: ComputeDigest,
  offset: NonNegativeInt,
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(256)),
});
export type ComputeSnapshotInput = typeof ComputeSnapshotInput.Type;
export const ComputeSnapshotPage = Schema.Struct({
  snapshot: ComputeSnapshotSummary,
  entries: Schema.Array(ComputeSnapshotEntry).check(Schema.isMaxLength(256)),
  /** The first withheld files on every page; the summary counts them all. */
  withheld: Schema.Array(ComputeWithheldFile).check(Schema.isMaxLength(100)),
});
export type ComputeSnapshotPage = typeof ComputeSnapshotPage.Type;

export const ComputeOffloadInput = Schema.Struct({
  ...BoundRequest,
  snapshotDigest: ComputeDigest,
  target: ComputeTargetRef,
  holdId: Schema.optionalKey(ComputeHoldId),
  operation: ComputeProcessOperation,
});
export type ComputeOffloadInput = typeof ComputeOffloadInput.Type;

export const ComputeReplaceInput = Schema.Struct({
  ...BoundRequest,
  snapshotDigest: ComputeDigest,
  target: ComputeTargetRef,
  acceptRecoveryGap: Schema.optionalKey(Schema.Boolean),
});
export type ComputeReplaceInput = typeof ComputeReplaceInput.Type;

/**
 * Moves the thread with everything it has once its turn is over, then stops the old sandbox. Its
 * running commands end. Answers at once; `move` in the binding tells how far it is.
 */
export const ComputeMoveInput = Schema.Struct({
  ...Request,
  /** 0 for a thread whose first sandbox was never made. */
  bindingRevision: NonNegativeInt,
  /**
   * Null takes a move back, until its files are being copied. `new` also picks the provider for
   * the thread. Without a running sandbox it does only that: the next one is made there.
   */
  to: Schema.NullOr(ComputeMoveTo),
  /** The `leftOut` a person was shown and gives up. The move fails if a save leaves out more. */
  withoutFiles: Schema.optionalKey(ComputeLeftOut),
});
export type ComputeMoveInput = typeof ComputeMoveInput.Type;

/**
 * Moves the thread between its sandbox and the machine it belongs to, when its next turn starts. The
 * sandbox is saved first, and the thread stays in it if that fails.
 */
export const ComputeSwitchInput = Schema.Struct({
  ...BoundRequest,
  /** Null takes the switch back, or removes one that failed. */
  to: Schema.NullOr(ComputeSwitch.fields.to),
  reason: ComputeSwitch.fields.reason,
  /** Without it, the switch is kept back with the problem `children` while there are any. */
  withChildren: ComputeSwitch.fields.withChildren,
});
export type ComputeSwitchInput = typeof ComputeSwitchInput.Type;

export const ComputeCommitsInput = Schema.Struct({
  threadId: ThreadId,
  bindingRevision: PositiveInt,
  /** Default: the thread's own branch. A thread can only choose names under `t3/`. */
  branch: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type ComputeCommitsInput = typeof ComputeCommitsInput.Type;

/** The thread's own files: from its sandbox, or from the last save when that can't be asked. */
export const ComputeChangesInput = Schema.Struct({
  threadId: ThreadId,
  bindingRevision: PositiveInt,
});
export type ComputeChangesInput = typeof ComputeChangesInput.Type;
export const ComputeChangesRequest = Schema.Struct({
  ...ComputeChangesInput.fields,
  /** The `digest` of the answer the caller still has. */
  known: Schema.optionalKey(ComputeDigest),
});
export type ComputeChangesRequest = typeof ComputeChangesRequest.Type;
export const ComputeCommitChangesInput = Schema.Struct({
  ...ComputeChangesInput.fields,
  commit: ComputeCommit,
});
export type ComputeCommitChangesInput = typeof ComputeCommitChangesInput.Type;
export const ComputeFilesInput = Schema.Struct({
  ...ComputeChangesInput.fields,
  /** In the thread's folder. Empty for that folder. */
  path: Schema.String.check(Schema.isMaxLength(4096)),
});
export type ComputeFilesInput = typeof ComputeFilesInput.Type;
export const ComputeSearchFilesInput = Schema.Struct({
  ...ComputeChangesInput.fields,
  ...ComputeFileSearch.fields,
});
export type ComputeSearchFilesInput = typeof ComputeSearchFilesInput.Type;

/** A repeated call only pushes: commits that already came out stay as they are. */
export const ComputeBringCommitsInput = Schema.Struct({
  ...BoundRequest,
  /** The `head` that was looked at. Fails as `busy` if the sandbox has moved on. */
  expectedHead: ComputeCommit,
  /** The `branch` that was shown, or one a person typed. */
  branch: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  push: Schema.Boolean,
  /** What is uncommitted goes in first, as a commit with this message. */
  message: Schema.optionalKey(ComputeCommitMessage),
});
export type ComputeBringCommitsInput = typeof ComputeBringCommitsInput.Type;

export const ComputeRunInput = Schema.Struct({ threadId: ThreadId, runId: RunId });
export type ComputeRunInput = typeof ComputeRunInput.Type;
export const ComputeJobEventsInput = Schema.Struct({
  ...ComputeJobInput.fields,
  after: NonNegativeInt,
});
export type ComputeJobEventsInput = typeof ComputeJobEventsInput.Type;

/** Where a person can run one command without moving the thread. */
export const ComputeElsewherePlaces = Schema.Struct({
  /** The best first. None of them needs a reservation. */
  sandboxes: Schema.Array(ComputeEligibility),
  /** What a new one would be and cost, or what is in the way. Absent where none can be made. */
  new: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ problem: ComputeStartProblem }),
      Schema.Struct({
        ...ComputeCreateRequest.fields,
        provider: ComputeProvider,
        name: TrimmedNonEmptyString,
        hourlyMicros: NonNegativeInt,
        /** What its start costs besides, where the plan has none left. */
        maxStartMicros: Schema.optionalKey(PositiveInt),
      }),
    ]),
  ),
  /** Those the thread may run commands on. */
  machines: Schema.Array(ComputeMachine),
});
export type ComputeElsewherePlaces = typeof ComputeElsewherePlaces.Type;

export const ComputeElsewherePlace = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sandbox"), target: ComputeTargetRef }),
  /** The server decides its size and time. What costs more than was shown fails. */
  Schema.Struct({
    kind: Schema.Literal("new"),
    ...Struct.pick(ComputeCreateRequest.fields, ["adapterId", "product", "maxCostMicros"]),
    maxStartMicros: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({ kind: Schema.Literal("machine"), target: ComputeTargetRef }),
]);
export type ComputeElsewherePlace = typeof ComputeElsewherePlace.Type;

/** A repeated call answers with the row of the first. */
export const ComputeRunElsewhereInput = Schema.Struct({
  ...Request,
  place: ComputeElsewherePlace,
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(32_768)),
});
export type ComputeRunElsewhereInput = typeof ComputeRunElsewhereInput.Type;

/** The row in the thread. It says how the command goes on, also when its files can't be copied. */
export const ComputeElsewhereCommand = Schema.Struct({ threadId: ThreadId, itemId: TurnItemId });
export type ComputeElsewhereCommand = typeof ComputeElsewhereCommand.Type;

export const COMPUTE_WS_METHODS = {
  computeBinding: "compute.binding",
  computeThreadStart: "compute.threadStart",
  computeStartMachines: "compute.startMachines",
  computeList: "compute.list",
  computeBind: "compute.bind",
  computeUnbind: "compute.unbind",
  computeReturn: "compute.return",
  computeGrant: "compute.grant",
  computeGrants: "compute.grants",
  computeRevoke: "compute.revoke",
  computeAnswerMachine: "compute.answerMachine",
  computeSetBudget: "compute.setBudget",
  computeConfigureAdapter: "compute.configureAdapter",
  computeSubscribeInventory: "compute.subscribeInventory",
  computeSubscribeProviders: "compute.subscribeProviders",
  computeTestProvider: "compute.testProvider",
  computeSaveProvider: "compute.saveProvider",
  computeSetUpProvider: "compute.setUpProvider",
  computeCancelSetUp: "compute.cancelSetUp",
  computeRemoveProvider: "compute.removeProvider",
  computeOrderProviders: "compute.orderProviders",
  computeAllowLink: "compute.allowLink",
  computeSubscribeSandboxes: "compute.subscribeSandboxes",
  computeCreate: "compute.create",
  computeLease: "compute.lease",
  computeRelease: "compute.release",
  computeStop: "compute.stop",
  computeStopSandbox: "compute.stopSandbox",
  computeDispatch: "compute.dispatch",
  computeCapture: "compute.capture",
  computeCommits: "compute.commits",
  computeBringCommits: "compute.bringCommits",
  computeSnapshot: "compute.snapshot",
  computeFiles: "compute.files",
  computeFile: "compute.file",
  computeChanges: "compute.changes",
  computeSearchFiles: "compute.searchFiles",
  computeCommitChanges: "compute.commitChanges",
  computeRun: "compute.run",
  computeReplace: "compute.replace",
  computeMove: "compute.move",
  computeSwitch: "compute.switch",
  computeClosePort: "compute.closePort",
  computeElsewherePlaces: "compute.elsewherePlaces",
  computeRunElsewhere: "compute.runElsewhere",
  computeStopElsewhere: "compute.stopElsewhere",
} as const;

const M = COMPUTE_WS_METHODS;
const error = Schema.Union([ComputeFailure, EnvironmentAuthorizationError]);
const Empty = Schema.Struct({});
export const WsComputeRpcs = [
  Rpc.make(M.computeBinding, { payload: ComputeThreadInput, success: ComputeBindingStatus, error }),
  // Null where no sandbox can be made without asking, so that nothing there changes.
  Rpc.make(M.computeThreadStart, {
    payload: ComputeThreadStartInput,
    success: Schema.NullOr(ComputeThreadStart),
    error,
  }),
  Rpc.make(M.computeStartMachines, {
    payload: ComputeStartMachinesInput,
    success: ComputeStartMachines,
    error,
  }),
  Rpc.make(M.computeList, {
    payload: ComputeListInput,
    success: Schema.Array(ComputeEligibility),
    error,
  }),
  Rpc.make(M.computeBind, { payload: ComputeBindInput, success: ComputeBindingStatus, error }),
  Rpc.make(M.computeUnbind, { payload: ComputeUnbindInput, success: ComputeBindingStatus, error }),
  Rpc.make(M.computeReturn, { payload: ComputeReturnInput, success: ComputeReturnResult, error }),
  Rpc.make(M.computeGrant, { payload: ComputeGrantInput, success: ComputeGrant, error }),
  Rpc.make(M.computeGrants, {
    payload: ComputeThreadInput,
    success: Schema.Array(ComputeGrant),
    error,
  }),
  Rpc.make(M.computeRevoke, { payload: ComputeRevokeInput, success: ComputeGrant, error }),
  Rpc.make(M.computeAnswerMachine, {
    payload: ComputeAnswerMachineInput,
    success: Schema.Void,
    error,
  }),
  Rpc.make(M.computeSetBudget, { payload: ComputeSetBudgetInput, success: ComputeBudget, error }),
  Rpc.make(M.computeConfigureAdapter, {
    payload: ComputeConfigureAdapterInput,
    success: ComputeAdapter,
    error,
  }),
  Rpc.make(M.computeSubscribeInventory, {
    payload: Empty,
    success: ComputeInventory,
    error,
    stream: true,
  }),
  Rpc.make(M.computeSubscribeProviders, {
    payload: Empty,
    success: ComputeProviders,
    error,
    stream: true,
  }),
  Rpc.make(M.computeTestProvider, {
    payload: ComputeTestProviderInput,
    success: ComputeProviderCheck,
    error,
  }),
  Rpc.make(M.computeSaveProvider, {
    payload: ComputeSaveProviderInput,
    success: ComputeProviders,
    error,
  }),
  Rpc.make(M.computeSetUpProvider, {
    payload: ComputeSetUpProviderInput,
    success: ComputeProviders,
    error,
  }),
  Rpc.make(M.computeCancelSetUp, { payload: Empty, success: ComputeProviders, error }),
  Rpc.make(M.computeRemoveProvider, {
    payload: ComputeRemoveProviderInput,
    success: ComputeProviders,
    error,
  }),
  Rpc.make(M.computeOrderProviders, {
    payload: ComputeOrderProvidersInput,
    success: ComputeProviders,
    error,
  }),
  Rpc.make(M.computeAllowLink, {
    payload: ComputeAllowLinkInput,
    success: ComputeProviders,
    error,
  }),
  Rpc.make(M.computeSubscribeSandboxes, {
    payload: Empty,
    success: ComputeSandboxes,
    error,
    stream: true,
  }),
  Rpc.make(M.computeCreate, { payload: ComputeCreateInput, success: ComputeSandboxTarget, error }),
  Rpc.make(M.computeLease, { payload: ComputeLeaseInput, success: ComputeHold, error }),
  Rpc.make(M.computeRelease, { payload: ComputeReleaseInput, success: ComputeHold, error }),
  Rpc.make(M.computeStop, { payload: ComputeStopInput, success: Schema.Void, error }),
  Rpc.make(M.computeStopSandbox, {
    payload: ComputeStopSandboxInput,
    success: Schema.Void,
    error,
  }),
  Rpc.make(M.computeDispatch, {
    payload: ComputeDispatchInput,
    success: ComputeDispatchResult,
    error,
  }),
  Rpc.make(M.computeCapture, {
    payload: ComputeCaptureInput,
    success: ComputeCaptureResult,
    error,
  }),
  Rpc.make(M.computeCommits, { payload: ComputeCommitsInput, success: ComputeCommits, error }),
  Rpc.make(M.computeBringCommits, {
    payload: ComputeBringCommitsInput,
    success: ComputeCommits,
    error,
  }),
  Rpc.make(M.computeSnapshot, {
    payload: ComputeSnapshotInput,
    success: ComputeSnapshotPage,
    error,
  }),
  Rpc.make(M.computeFiles, { payload: ComputeFilesInput, success: ComputeFiles, error }),
  Rpc.make(M.computeFile, { payload: ComputeFilesInput, success: ComputeFile, error }),
  Rpc.make(M.computeChanges, { payload: ComputeChangesRequest, success: ComputeChanges, error }),
  Rpc.make(M.computeSearchFiles, {
    payload: ComputeSearchFilesInput,
    success: ComputeFoundFiles,
    error,
  }),
  Rpc.make(M.computeCommitChanges, {
    payload: ComputeCommitChangesInput,
    success: ComputeCommitChanges,
    error,
  }),
  Rpc.make(M.computeRun, { payload: ComputeRunInput, success: ComputeRun, error }),
  Rpc.make(M.computeReplace, {
    payload: ComputeReplaceInput,
    success: ComputeBindingStatus,
    error,
  }),
  Rpc.make(M.computeMove, { payload: ComputeMoveInput, success: ComputeBindingStatus, error }),
  Rpc.make(M.computeSwitch, { payload: ComputeSwitchInput, success: ComputeBindingStatus, error }),
  Rpc.make(M.computeClosePort, { payload: ComputeClosePortInput, success: Schema.Void, error }),
  Rpc.make(M.computeElsewherePlaces, {
    payload: ComputeThreadInput,
    success: ComputeElsewherePlaces,
    error,
  }),
  Rpc.make(M.computeRunElsewhere, {
    payload: ComputeRunElsewhereInput,
    success: ComputeElsewhereCommand,
    error,
  }),
  Rpc.make(M.computeStopElsewhere, {
    payload: ComputeElsewhereCommand,
    success: Schema.Void,
    error,
  }),
] as const;
