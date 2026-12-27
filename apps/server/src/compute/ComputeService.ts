import type {
  ChatAttachment,
  ComputeAdapter,
  ComputeAllowLinkInput,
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
  ComputeDeployInput,
  ComputeDeployment,
  ComputeDispatchInput,
  ComputeDispatchResult,
  ComputeEligibility,
  ComputeElsewherePlaces,
  ComputeDigest,
  ComputeFailure,
  ComputeFile,
  ComputeFiles,
  ComputeFoundFiles,
  ComputeFilesInput,
  ComputeSearchFilesInput,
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
  ComputeJobResult,
  ComputeLeaseInput,
  ComputeListInput,
  ComputeMachine,
  ComputeMachineRequest,
  ComputeOnMachine,
  ComputeStartAccess,
  ComputeStartMachines,
  ComputeStartMachinesInput,
  ComputeOffloadInput,
  ComputeOrderProvidersInput,
  ComputePlaceInput,
  ComputeProviderCheck,
  ComputeProviders,
  ComputeReleaseInput,
  ComputeRemoveProviderInput,
  ComputeMoveInput,
  ComputeReplaceInput,
  ComputeReturnInput,
  ComputeReturnResult,
  ComputeRevokeInput,
  ComputeRun,
  ComputeRunElsewhereInput,
  ComputeRunInput,
  ComputeRunRecord,
  ComputeSandboxStart,
  ComputeSaveProviderInput,
  ComputeSetUpProviderInput,
  ComputeSandboxes,
  ComputeSandboxTarget,
  ComputeSessionContext,
  ComputeSetBudgetInput,
  ComputeStartProblem,
  ComputeSnapshotInput,
  ComputeSnapshotPage,
  ComputeStopInput,
  ComputeStopSandboxInput,
  ComputeSwitchInput,
  ComputeSwitchProblem,
  ComputeTerminalInput,
  ComputeTestProviderInput,
  ComputeThreadInput,
  ComputeThreadStart,
  ComputeUnbindInput,
  EnvironmentId,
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
  ComputeLender,
  ComputeLinkState,
  ComputeOffloadWork,
  ComputeReturnPlaces,
  ComputeRunRequest,
  ProjectSandbox,
} from "./ComputePorts.ts";
import type { ComputeAdvice } from "./Advice.ts";
import type { NoWayBack } from "./Allowance.ts";
import type { ComputeStartElsewhere } from "./Elsewhere.ts";
import type { KeptFiles } from "./KeptFiles.ts";
import type { ComputePublishedFileInput } from "./PublishedFile.ts";
import type {
  ComputeRunFileInput,
  ComputeRunOpened,
  ComputeRunOpenInput,
  ComputeRunsInput,
  ComputeRunSource,
} from "./Runs.ts";
import type { SwitchOptions } from "./Switch.ts";
import type { ComputeStartFailure, ComputeStartInput } from "./Start.ts";

export interface StartMachinesInput extends Omit<ComputeStartMachinesInput, "projectId"> {
  readonly projectFolder: string | undefined;
}

type Call<I, O> = (actor: ComputeActor, input: I) => Effect.Effect<O, ComputeFailure>;

export class ComputeService extends Context.Service<
  ComputeService,
  {
    readonly binding: Call<ComputeThreadInput, ComputeBindingStatus>;
    /** Whether the thread has a binding in any state. For this server's own checks: no grants. */
    readonly bound: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /** Whether the thread works in a sandbox with Docker. For this server's own checks too. */
    readonly hasDocker: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /** Whether a bound thread has a run or a job that is not over. A finished subagent stays bound. */
    readonly working: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /** Waits while its sandbox doesn't answer. False if it neither answers nor is given up. */
    readonly outwait: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /** Runs after a bind, replace or unbind is saved; that call waits for the listener. */
    readonly onBindingChange: (
      listener: (threadId: ThreadId) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** What the thread may do now, for this server's own checks. */
    readonly authority: Call<ComputeThreadInput, ComputeAuthority>;
    readonly authorized: Call<ComputeThreadInput, ReadonlyArray<ComputeGrantScope>>;
    /** Names of the saved values that the thread's commands may get. */
    readonly savedValues: Call<ComputeThreadInput, ReadonlyArray<string>>;
    /** Without the project's saved values, for what an agent in the thread's sandbox reads. */
    readonly hideSavedValues: <A>(threadId: ThreadId, found: A) => Effect.Effect<A, ComputeFailure>;
    /** Those the thread may use now, and those it may ask the user for. */
    readonly machines: Call<ComputeThreadInput, ReadonlyArray<ComputeMachine>>;
    /** What a card would ask the user for. Records nothing and gives nothing. */
    readonly machineRequest: Call<ComputeAskMachineInput, ComputeMachineRequest>;
    /** What a person can choose from for a new thread. */
    readonly startMachines: (
      input: StartMachinesInput,
    ) => Effect.Effect<ComputeStartMachines, ComputeFailure>;
    /** Why no thread in these modes could get that choice, however long one waits. */
    readonly startAccessProblem: (
      input: Omit<StartMachinesInput, "projectFolder"> & { readonly chosen: ComputeStartAccess },
    ) => "mode" | "folders" | null;
    /** That choice as a card asks for it. Records nothing and gives nothing. */
    readonly startRequest: (
      chosen: ComputeStartAccess,
    ) => Effect.Effect<ComputeMachineRequest, ComputeFailure>;
    readonly isThisMachine: (environmentId: EnvironmentId) => boolean;
    /** Fills a folder on a machine with what the thread's sandbox built. Asks nobody. */
    readonly deploy: Call<ComputeDeployInput, ComputeDeployment>;
    readonly session: Call<
      ComputeThreadInput & {
        /** The user's own instructions for every project, from `readUserInstructions`. */
        readonly userInstructions?: string;
      },
      ComputeSessionContext | null
    >;
    /** For a thread that left its sandbox: this machine, and the branch its commits were brought to. */
    readonly returned: (threadId: ThreadId) => Effect.Effect<
      Pick<ComputeBindingStatus, "cameAlong"> & {
        readonly machine: string;
        readonly branch?: string;
        /** Set where it switched, and can go back to what it left. */
        readonly switched?: ComputeOnMachine;
        /** What its sandbox started from: the project's commit, and the branch that was picked. */
        readonly start?: { readonly commit: string; readonly branch?: string };
        /** Why T3 can't make a sandbox for it to go back to. */
        readonly oneWay?: NoWayBack;
        /** Set where a person took back the switch it asked for last. */
        readonly takenBack?: ComputeBindingStatus["takenBack"];
        /** Why the way back that was asked for last did not happen. */
        readonly problem?: ComputeSwitchProblem;
      },
      ComputeFailure
    >;
    /** Puts a file attached to a message into the bound thread's sandbox, unless it is there. */
    readonly attach: Call<ComputeThreadInput & { readonly attachment: ChatAttachment }, void>;
    readonly list: Call<ComputeListInput, ReadonlyArray<ComputeEligibility>>;
    /** The same for its agent, with why each comes where it does and what a new one would cost. */
    readonly advise: Call<ComputeListInput, ComputeAdvice>;
    readonly place: Call<ComputePlaceInput, ComputeHold>;
    readonly bind: Call<ComputeBindInput, ComputeBindingStatus>;
    readonly unbind: Call<ComputeUnbindInput, ComputeBindingStatus>;
    /**
     * Unbinds and takes the sandbox's commits along, and its uncommitted changes if that is asked.
     * Where they can't come, the result says why and nothing has changed.
     */
    readonly returnToMachine: (
      actor: ComputeActor,
      input: ComputeReturnInput,
      places: ComputeReturnPlaces,
    ) => Effect.Effect<ComputeReturnResult, ComputeFailure>;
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
    /** Goes on by itself. `subscribeProviders` says how far it is and what it needs. */
    readonly setUpProvider: Call<ComputeSetUpProviderInput, ComputeProviders>;
    readonly cancelSetUp: (actor: ComputeActor) => Effect.Effect<ComputeProviders, ComputeFailure>;
    readonly removeProvider: Call<ComputeRemoveProviderInput, ComputeProviders>;
    readonly orderProviders: Call<ComputeOrderProvidersInput, ComputeProviders>;
    readonly allowLink: Call<ComputeAllowLinkInput, ComputeProviders>;
    /** What linked machines use of this one's own providers. */
    readonly lender: ComputeLender;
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
    /** Goes through although files of the asking thread's own last job there can't be saved. */
    readonly stop: Call<
      ComputeStopInput,
      { readonly unsaved?: Pick<ComputeJob, "jobId"> & { readonly folders: ReadonlyArray<string> } }
    >;
    /** Saves what it can and stops the sandbox, whoever uses it. Goes on if the caller leaves. */
    readonly stopSandbox: Call<ComputeStopSandboxInput, void>;
    readonly dispatch: Call<ComputeDispatchInput, ComputeDispatchResult>;
    readonly job: Call<ComputeJobInput, ComputeJob>;
    /** The same with the last `chars` of each stream, as long as its worker still has them. */
    readonly jobOutput: Call<ComputeJobInput & { readonly chars: number }, ComputeJobResult>;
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
    /**
     * Connects from inside the bound thread's sandbox, as its jobs would, to a public address.
     * The first byte says that it is connected; what the other end sends comes after it.
     */
    readonly connect: (
      actor: ComputeActor,
      input: { readonly threadId: ThreadId; readonly host: string; readonly port: number },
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
    /**
     * A file of the bound thread's folders as it is, to publish beside its commits: only for who may
     * push those, and never one with a saved value.
     */
    readonly readToPublish: Call<ComputePublishedFileInput, Uint8Array>;
    /**
     * What threads have in the `keep` folder beside their project, for those whose last save is not
     * the one in `known`.
     */
    readonly keptSince: (
      known: ReadonlyMap<ThreadId, ComputeDigest>,
    ) => Effect.Effect<ReadonlyArray<KeptFiles>, ComputeFailure>;
    readonly readKept: (digest: ComputeDigest) => Effect.Effect<Uint8Array, ComputeFailure>;
    /** Copies that folder to this machine for a thread that left its sandbox. Null if it has none. */
    readonly keptHere: (threadId: ThreadId) => Effect.Effect<string | null, ComputeFailure>;
    /** Brings the files an offloaded job of the thread changed to a branch where the thread works. */
    readonly bringOffloadWork: Call<ComputeJobInput, ComputeOffloadWork>;
    /** Each comes from the sandbox, or from the last save when that ended or does not answer. */
    readonly files: Call<ComputeFilesInput, ComputeFiles>;
    readonly file: Call<ComputeFilesInput, ComputeFile>;
    readonly changes: Call<ComputeChangesRequest, ComputeChanges>;
    readonly searchFiles: Call<ComputeSearchFilesInput, ComputeFoundFiles>;
    readonly commitChanges: Call<ComputeCommitChangesInput, ComputeCommitChanges>;
    readonly snapshot: Call<ComputeSnapshotInput, ComputeSnapshotPage>;
    readonly offload: Call<ComputeOffloadInput, ComputeDispatchResult>;
    readonly replace: Call<ComputeReplaceInput, ComputeBindingStatus>;
    /** Asks for a move, which goes on by itself, also after a restart, or takes one back. */
    readonly move: Call<ComputeMoveInput, ComputeBindingStatus>;
    /** Asks for a change between the sandbox and the machine at the next turn, or takes it back. */
    readonly switchTo: (
      actor: ComputeActor,
      input: ComputeSwitchInput,
      options?: SwitchOptions,
    ) => Effect.Effect<ComputeBindingStatus, ComputeFailure>;
    /** Whether the sandboxes T3 makes for the thread are for it and its subagents alone. */
    readonly wantOwnSandbox: (
      threadId: ThreadId,
      asked: boolean,
    ) => Effect.Effect<void, ComputeFailure>;
    /** Whether the thread's agent may ask for a switch: the user's own, with full access. */
    readonly maySwitch: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /**
     * What an agent that switches would leave for good, where T3 can't make a sandbox to come back
     * to. Null where it can.
     */
    readonly stranded: (threadId: ThreadId) => Effect.Effect<
      {
        readonly why: NoWayBack;
        readonly uncommitted: number;
        readonly commitsLeft: boolean;
      } | null,
      ComputeFailure
    >;
    /**
     * Before a turn starts, or as a move to a linked machine begins: takes the thread to this
     * machine if it has to go there now. A turn that starts instead of the move calls that off.
     * `asked`: the thread's agent did, not a person.
     */
    readonly applySwitch: (
      threadId: ThreadId,
      onward?: boolean,
    ) => Effect.Effect<
      { readonly machine: string; readonly asked: boolean } | null,
      ComputeFailure
    >;
    /** The titles of the threads it started that are in a turn in the files it would leave. */
    readonly childrenAtWork: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<string>, ComputeFailure>;
    /** Another thread in a turn on this machine in `folder`. */
    readonly atWorkIn: (
      threadId: ThreadId,
      folder: string,
    ) => Effect.Effect<{ readonly title: string } | null, ComputeFailure>;
    /** Its worktree, if nobody but the thread itself has changes there. */
    readonly ownWorktree: (threadId: ThreadId) => Effect.Effect<string | undefined, ComputeFailure>;
    /** Whether the next turn waits for a sandbox to come back to. */
    readonly returning: (threadId: ThreadId) => Effect.Effect<boolean, ComputeFailure>;
    /**
     * The sandbox a turn waited for did not start. True where the thread's agent had asked for it:
     * then the turn runs on the machine and is told why.
     */
    readonly startFailed: (
      threadId: ThreadId,
      start: ComputeStartProblem,
    ) => Effect.Effect<boolean, ComputeFailure>;
    /** Where a person can run one command while the thread stays where it is. */
    readonly elsewherePlaces: Call<ComputeThreadInput, ComputeElsewherePlaces>;
    /** What the chosen place is called. Fails where the command could not start there now. */
    readonly elsewherePlace: Call<ComputeRunElsewhereInput, string>;
    /** Copies the thread's files there, unless it is a machine, and starts the command. */
    readonly startElsewhere: Call<ComputeStartElsewhere, ComputeJob>;
    /** The job as last recorded, also after the thread lost its right to the place. */
    readonly elsewhereJob: (input: ComputeJobInput) => Effect.Effect<ComputeJob, ComputeFailure>;
    /**
     * Why a job ended that nobody stopped: T3 gave up its silent sandbox (`channel`), T3 restarted
     * or lost the connection (`generation`), or its time or its sandbox ended (`expired`).
     */
    readonly elsewhereCutOff: (job: ComputeJob) => Effect.Effect<ComputeFailure, ComputeFailure>;
    /** Deletes the copy in a sandbox that an ended command had to itself. */
    readonly clearElsewhere: (input: ComputeJobInput) => Effect.Effect<void, ComputeFailure>;
    /** Waits while the thread changes sandboxes. A turn that began meanwhile would be refused. */
    readonly settled: (threadId: ThreadId) => Effect.Effect<void, ComputeFailure>;
    /** Stops the commands a stopped turn waited for. What it left in the background goes on. */
    readonly turnStopped: (
      threadId: ThreadId,
      turn: { readonly startedAtMs: number; readonly endedAtMs: number },
    ) => Effect.Effect<void, ComputeFailure>;
    /** What this machine is called. */
    readonly thisMachine: Effect.Effect<string>;
    /**
     * Where new threads of such a project start, and what a sandbox costs them. Null where none can be
     * made without asking. `ownOnly` leaves out what linked machines lend.
     */
    readonly startPlace: (
      project?: ProjectSandbox,
      ownOnly?: boolean,
    ) => Effect.Effect<ComputeThreadStart | null, ComputeFailure>;
    /** Only threads that came over an allowed link may start in a sandbox. */
    readonly linkState: (link: string) => Effect.Effect<ComputeLinkState, ComputeFailure>;
    /**
     * Why a sandbox for the thread could not start now, before one is paid for. `not_allowed` where
     * T3 may not make one without asking.
     */
    readonly startProblem: (
      threadId: ThreadId,
    ) => Effect.Effect<ComputeStartProblem | "not_allowed" | null, ComputeFailure>;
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
    /** What a run was asked, and with which model. */
    readonly runRequest: Call<ComputeRunInput, ComputeRunRequest>;
    /** Fails with `not_found` once neither its files nor their commit are known. */
    readonly runSource: (input: ComputeRunInput) => Effect.Effect<ComputeRunSource, ComputeFailure>;
    /** Puts a run's log or instructions where the agent that asks can read it. */
    readonly openRunFile: Call<ComputeRunOpenInput, ComputeRunOpened>;
    /** A run's log or instructions, on this machine. */
    readonly runFile: Call<
      ComputeRunFileInput,
      { readonly path: string; readonly fileName: string }
    >;
  }
>()("t3/compute/ComputeService") {}
