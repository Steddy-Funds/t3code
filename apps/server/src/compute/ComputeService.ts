import type {
  ChatAttachment,
  ComputeAdapter,
  ComputeAskMachineInput,
  ComputeBindInput,
  ComputeBindingStatus,
  ComputeBudget,
  ComputeCaptureInput,
  ComputeCaptureResult,
  ComputeChanges,
  ComputeChangesRequest,
  ComputeCommitChanges,
  ComputeCommitChangesInput,
  ComputeCommits,
  ComputeCommitsInput,
  ComputeConfigureAdapterInput,
  ComputeCreateInput,
  ComputeDispatchInput,
  ComputeDispatchResult,
  ComputeEligibility,
  ComputeDigest,
  ComputeFailure,
  ComputeFile,
  ComputeFiles,
  ComputeFilesInput,
  ComputeGrant,
  ComputeGrantInput,
  ComputeGrantScope,
  ComputeHold,
  ComputeInventory,
  ComputeJob,
  ComputeJobId,
  ComputeJobEvent,
  ComputeJobEventsInput,
  ComputeJobInput,
  ComputeLeaseInput,
  ComputeListInput,
  ComputeMachine,
  ComputeMachineRequest,
  ComputeOffloadInput,
  ComputeOrderProvidersInput,
  ComputePlaceInput,
  ComputeProviderCheck,
  ComputeProviders,
  ComputeReleaseInput,
  ComputeRemoveProviderInput,
  ComputeMoveInput,
  ComputeReplaceInput,
  ComputeRevokeInput,
  ComputeRun,
  ComputeRunInput,
  ComputeRunRecord,
  ComputeSandboxStart,
  ComputeSaveProviderInput,
  ComputeSandboxes,
  ComputeSandboxTarget,
  ComputeSessionContext,
  ComputeSetBudgetInput,
  ComputeSnapshotInput,
  ComputeSnapshotPage,
  ComputeStopInput,
  ComputeStopSandboxInput,
  ComputeTerminalInput,
  ComputeTestProviderInput,
  ComputeThreadInput,
  ComputeThreadStart,
  ComputeUnbindInput,
  PreviewService,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  ComputeActor,
  ComputeAuthority,
  ComputeBringRequest,
  ComputeChildWork,
  ComputeChildWorkInput,
  ComputeOffloadWork,
} from "./ComputePorts.ts";
import type { ComputeAdvice } from "./Advice.ts";
import type { ComputeRunFileInput, ComputeRunsInput, ComputeRunSource } from "./Runs.ts";
import type { ComputeStartFailure, ComputeStartInput } from "./Start.ts";

type Call<I, O> = (actor: ComputeActor, input: I) => Effect.Effect<O, ComputeFailure>;

export class ComputeService extends Context.Service<
  ComputeService,
  {
    readonly binding: Call<ComputeThreadInput, ComputeBindingStatus>;
    /** Whether the thread has a binding in any state. For this server's own checks: no grants. */
    readonly bound: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /** Whether a bound thread has a run or a job that is not over. A finished subagent stays bound. */
    readonly working: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /** Runs after a bind, replace or unbind is saved; that call waits for the listener. */
    readonly onBindingChange: (
      listener: (threadId: ThreadId) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** What the thread may do now, for this server's own checks. */
    readonly authority: Call<ComputeThreadInput, ComputeAuthority>;
    readonly authorized: Call<ComputeThreadInput, ReadonlyArray<ComputeGrantScope>>;
    /** Those the thread may use now, and those it may ask the user for. */
    readonly machines: Call<ComputeThreadInput, ReadonlyArray<ComputeMachine>>;
    /** What a card would ask the user for. Records nothing and gives nothing. */
    readonly machineRequest: Call<ComputeAskMachineInput, ComputeMachineRequest>;
    readonly session: Call<
      ComputeThreadInput & {
        /** The user's own instructions for every project, from `readUserInstructions`. */
        readonly userInstructions?: string;
      },
      ComputeSessionContext | null
    >;
    /** For a thread that left its sandbox: this machine, and the branch its commits were brought to. */
    readonly returned: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly machine: string; readonly branch?: string }, ComputeFailure>;
    /** Puts a file attached to a message into the bound thread's sandbox, unless it is there. */
    readonly attach: Call<ComputeThreadInput & { readonly attachment: ChatAttachment }, void>;
    readonly list: Call<ComputeListInput, ReadonlyArray<ComputeEligibility>>;
    /** The same for its agent, with why each comes where it does and what a new one would cost. */
    readonly advise: Call<ComputeListInput, ComputeAdvice>;
    readonly place: Call<ComputePlaceInput, ComputeHold>;
    readonly bind: Call<ComputeBindInput, ComputeBindingStatus>;
    readonly unbind: Call<ComputeUnbindInput, ComputeBindingStatus>;
    readonly grant: Call<ComputeGrantInput, ComputeGrant>;
    readonly grants: Call<ComputeThreadInput, ReadonlyArray<ComputeGrant>>;
    readonly revoke: Call<ComputeRevokeInput, ComputeGrant>;
    readonly setBudget: Call<ComputeSetBudgetInput, ComputeBudget>;
    readonly configureAdapter: Call<ComputeConfigureAdapterInput, ComputeAdapter>;
    /** Money and accounts only for administrators. */
    readonly subscribeProviders: (
      actor: ComputeActor,
    ) => Stream.Stream<ComputeProviders, ComputeFailure>;
    readonly testProvider: Call<ComputeTestProviderInput, ComputeProviderCheck>;
    readonly saveProvider: Call<ComputeSaveProviderInput, ComputeProviders>;
    readonly removeProvider: Call<ComputeRemoveProviderInput, ComputeProviders>;
    readonly orderProviders: Call<ComputeOrderProvidersInput, ComputeProviders>;
    readonly inventory: (actor: ComputeActor) => Effect.Effect<ComputeInventory, ComputeFailure>;
    readonly subscribeInventory: (
      actor: ComputeActor,
    ) => Stream.Stream<ComputeInventory, ComputeFailure>;
    /** The same for whoever operates threads, without prices, limits or reservations. */
    readonly subscribeSandboxes: (
      actor: ComputeActor,
    ) => Stream.Stream<ComputeSandboxes, ComputeFailure>;
    readonly create: Call<ComputeCreateInput, ComputeSandboxTarget>;
    readonly lease: Call<ComputeLeaseInput, ComputeHold>;
    readonly release: Call<ComputeReleaseInput, ComputeHold>;
    readonly stop: Call<ComputeStopInput, void>;
    /** Saves what it can and stops the sandbox, whoever uses it. Goes on if the caller leaves. */
    readonly stopSandbox: Call<ComputeStopSandboxInput, void>;
    readonly dispatch: Call<ComputeDispatchInput, ComputeDispatchResult>;
    readonly job: Call<ComputeJobInput, ComputeJob>;
    readonly cancel: Call<ComputeJobInput, ComputeJob>;
    readonly terminal: Call<ComputeTerminalInput, void>;
    readonly jobEvents: (
      actor: ComputeActor,
      input: ComputeJobEventsInput,
    ) => Stream.Stream<ComputeJobEvent, ComputeFailure>;
    /**
     * The bound thread's running service on `port`, or `null` for a thread that is not bound.
     * With `tabJobId`, fails unless that service still runs on the same binding.
     */
    readonly service: Call<
      {
        readonly threadId: ThreadId;
        readonly port: number;
        readonly tabJobId?: ComputeJobId;
      },
      PreviewService | null
    >;
    readonly tunnel: (
      actor: ComputeActor,
      input: {
        readonly threadId: ThreadId;
        readonly serviceJobId: ComputeJobId;
        readonly port: number;
      },
      outgoing: Stream.Stream<Uint8Array, ComputeFailure>,
    ) => Stream.Stream<Uint8Array, ComputeFailure>;
    readonly capture: Call<ComputeCaptureInput, ComputeCaptureResult>;
    /** What `bringCommits` would bring now. Changes nothing. */
    readonly commits: Call<ComputeCommitsInput, ComputeCommits>;
    /**
     * Brings a sandbox's commits to a branch of the project that belongs to the thread, and pushes
     * it. A refusal is a result with `problems`, a failed push one with `pushProblem`.
     */
    readonly bringCommits: Call<ComputeBringRequest, ComputeCommits>;
    /**
     * Brings the commits of the thread's own child to a branch where the thread works. Null when
     * the child has no sandbox of its own.
     */
    readonly bringChildWork: Call<ComputeChildWorkInput, ComputeChildWork | null>;
    /** Brings the files an offloaded job of the thread changed to a branch where the thread works. */
    readonly bringOffloadWork: Call<ComputeJobInput, ComputeOffloadWork>;
    /** Each comes from the sandbox, or from the last save when that ended or does not answer. */
    readonly files: Call<ComputeFilesInput, ComputeFiles>;
    readonly file: Call<ComputeFilesInput, ComputeFile>;
    readonly changes: Call<ComputeChangesRequest, ComputeChanges>;
    readonly commitChanges: Call<ComputeCommitChangesInput, ComputeCommitChanges>;
    readonly snapshot: Call<ComputeSnapshotInput, ComputeSnapshotPage>;
    readonly offload: Call<ComputeOffloadInput, ComputeDispatchResult>;
    readonly replace: Call<ComputeReplaceInput, ComputeBindingStatus>;
    /** Asks for a move, which goes on by itself, also after a restart, or takes one back. */
    readonly move: Call<ComputeMoveInput, ComputeBindingStatus>;
    /** Waits while the thread changes sandboxes. A turn that began meanwhile would be refused. */
    readonly settled: (threadId: ThreadId) => Effect.Effect<void, ComputeFailure>;
    /** Stops the commands a stopped turn waited for. What it left in the background goes on. */
    readonly turnStopped: (
      threadId: ThreadId,
      turn: { readonly startedAtMs: number; readonly endedAtMs: number },
    ) => Effect.Effect<void, ComputeFailure>;
    /** Where new threads start. Null where no sandbox can be made without asking. */
    readonly startPlace: () => Effect.Effect<ComputeThreadStart | null, ComputeFailure>;
    /**
     * Saves what a sandboxed thread's task starts from: that thread's files as they are now. Null
     * where the task starts from a commit or has files already.
     */
    readonly parentFiles: (
      threadId: ThreadId,
    ) => Effect.Effect<ComputeDigest | null, ComputeStartFailure>;
    /**
     * Makes a thread its own sandbox and binds it: from its last snapshot if an earlier one ended,
     * else from the source. Asked again, it uses the one that is there. Interrupting it, or a
     * failure, stops the sandbox.
     */
    readonly startSandbox: (
      input: ComputeStartInput,
    ) => Effect.Effect<ComputeSandboxStart, ComputeStartFailure>;
    /** Leaves and stops what `startSandbox` made, for a thread that starts on this machine. */
    readonly dropSandbox: (threadId: ThreadId) => Effect.Effect<void, ComputeFailure>;
    readonly run: Call<ComputeRunInput, ComputeRun>;
    /** The newest first, with those of the threads that do a task for this one. */
    readonly runs: Call<ComputeRunsInput, ReadonlyArray<ComputeRunRecord>>;
    /** Fails with `not_found` once its files are no longer kept. */
    readonly runSource: (input: ComputeRunInput) => Effect.Effect<ComputeRunSource, ComputeFailure>;
    /** A run's log or instructions, on this machine. */
    readonly runFile: Call<
      ComputeRunFileInput,
      { readonly path: string; readonly fileName: string }
    >;
  }
>()("t3/compute/ComputeService") {}
