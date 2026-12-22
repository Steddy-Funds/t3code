import type {
  ChatAttachment,
  AuthEnvironmentScope,
  AuthSessionId,
  ComputeAdapter,
  ComputeAdapterId,
  ComputeBinding,
  ComputeBringCommitsInput,
  ComputeCaptureExceptions,
  ComputeCommits,
  ComputeCommitsInput,
  ComputeDigest,
  ComputeFailure,
  ComputeGrant,
  ComputeGrantInput,
  ComputeGrantScope,
  ComputeInlineOperation,
  ComputeJobEvent,
  ComputeLentProviders,
  ComputeMachine,
  ComputeMovedSpending,
  ComputeOperationId,
  ComputeProvision,
  ComputeRawTarget,
  ComputeRoots,
  ComputeRunInput,
  ComputeRunRecord,
  ComputeSandboxTarget,
  ComputeSkillSource,
  ComputeSnapshotManifest,
  ComputeTargetRef,
  ComputeWorkerRequest,
  ComputeWorkerResult,
  ComputeWork,
  ComputeWorkspace,
  ComputeWorkspaceCommand,
  ComputeWorkspaceId,
  ComputeWorkspaceSource,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  SandboxSize,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { ComputeSavedValue } from "./SavedValues.ts";
import type { JobUser } from "./workspace/Git.ts";
import type { PayStart } from "./SandboxProvider.ts";

type Result<A> = Effect.Effect<A, ComputeFailure>;
type Bytes = Stream.Stream<Uint8Array, ComputeFailure>;

// Built by the authenticated entry point. Roles, effective grants and prices are never RPC input.
export type ComputeActor =
  | {
      readonly kind: "client";
      readonly sessionId: AuthSessionId;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }
  | {
      readonly kind: "thread";
      readonly threadId: ThreadId;
      readonly modeLimit?: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      };
    }
  | {
      readonly kind: "scheduled";
      readonly threadId: ThreadId;
      readonly taskId: ScheduledTaskId;
    }
  /**
   * T3 itself, which saves, moves and tidies up after a thread. It has the thread's sandboxes, but
   * the thread's mode limits only what its agent may do.
   */
  | { readonly kind: "t3"; readonly threadId: ThreadId };

export interface ComputeAuthority {
  readonly threadId: ThreadId;
  readonly namespace: ComputeDigest;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly policyRevision: number;
  readonly grants: ReadonlyArray<ComputeGrant>;
  /** One of the user's own threads: no delegated child, link, workflow step or guest's thread. */
  readonly own?: boolean;
  /** Someone else can write in it, or in one it came from: a guest or another server. */
  readonly foreign?: boolean;
  /** A thread it came from is gone, which makes it `foreign` too. */
  readonly orphaned?: boolean;
  /** It is a task in a narrower mode than the thread that started it, or below such a task. */
  readonly narrowed?: boolean;
  /** Whether a person sets its modes, and not the thread that started it. */
  readonly ownModes?: boolean;
}

export interface ProjectSandbox {
  readonly docker: boolean;
  readonly size: SandboxSize;
}

/** What a run was asked to do. */
export interface ComputeRunRequest {
  readonly text: string;
  /** How many files came with the message. */
  readonly attachments: number;
  readonly modelSelection: ModelSelection;
}

/** Whether an administrator lets a link's threads and machine use what is here, or that it is over. */
export type ComputeLinkState = "allowed" | "not_allowed" | "ended";

export interface ComputePolicyPort {
  /** What the user calls the machine this server runs on. */
  readonly thisMachine: Effect.Effect<string>;
  readonly resolve: (actor: ComputeActor, threadId: ThreadId) => Result<ComputeAuthority>;
  readonly grantScope: (actor: ComputeActor, input: ComputeGrantInput) => Result<ComputeGrantScope>;
  /** Whether a turn is under way. In a store transaction no other can begin until that is over. */
  readonly inTurn: (threadId: ThreadId) => Result<boolean>;
  /** What its project asks for the sandboxes T3 makes for it. */
  readonly projectSandbox: (threadId: ThreadId) => Result<ProjectSandbox>;
  /** From the thread's own records, so it is gone with the thread. */
  readonly runRequest: (run: ComputeRunInput) => Result<ComputeRunRequest>;
  /** The titles of the threads it started that are in a turn in the same files it works in. */
  readonly childrenAtWork: (threadId: ThreadId) => Result<ReadonlyArray<string>>;
  /** Null for a thread that is not known here. */
  readonly projectOf: (threadId: ThreadId) => Result<ProjectId | null>;
  readonly isSideChat: (threadId: ThreadId) => Result<boolean>;
  /**
   * Whether a person started the thread or waits for an answer in it. Its agent and T3 act for them
   * there. A task, a thread an agent or a schedule started and a linked machine's are nobody's own.
   */
  readonly isPersons: (threadId: ThreadId) => Result<boolean>;
  /** This machine first, then the linked ones. `mayAsk` says whether a person can give them. */
  readonly machines: (authority: ComputeAuthority) => Result<{
    readonly mayAsk: boolean;
    /** Whether its agent may take the whole thread to one. */
    readonly maySwitch: boolean;
    readonly machines: ReadonlyArray<ComputeMachine>;
  }>;
}

export interface ComputeRoute {
  readonly adapter: ComputeAdapter;
  readonly operationId: ComputeOperationId;
  readonly namespace: ComputeDigest;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

// Only an already established channel can implement these methods.
export interface ComputeWorkerChannel {
  readonly request: (request: ComputeWorkerRequest) => Result<ComputeWorkerResult>;
  readonly events: (
    request: ComputeWorkerRequest,
  ) => Stream.Stream<ComputeJobEvent, ComputeFailure>;
  readonly tunnel: (request: ComputeWorkerRequest, outgoing: Bytes) => Bytes;
}

export interface ComputeTransport {
  readonly enrolled: (
    environmentId: EnvironmentId,
    adapterId: ComputeAdapterId,
  ) => Result<ComputeAdapter>;
  /** `saved` tells a linked machine that lends its providers which of them hold no unsaved work. */
  readonly inventory: (
    route: ComputeRoute,
    saved?: ReadonlyArray<ComputeTargetRef>,
  ) => Result<ReadonlyArray<ComputeSandboxTarget>>;
  /** Only a provider of this machine asks `pay`. A linked one starts nothing that costs extra. */
  readonly create: (
    route: ComputeRoute,
    input: ComputeProvision,
    pay?: PayStart,
  ) => Result<ComputeSandboxTarget>;
  /**
   * The sandbox an earlier `create` made whose answer was lost, now managed. Only `not_found` with
   * `provider` says that there is none, and one that still turns up is then stopped. With `storage`
   * it was never asked for.
   */
  readonly recover: (route: ComputeRoute, input: ComputeProvision) => Result<ComputeSandboxTarget>;
  readonly stop: (route: ComputeRoute, target: ComputeTargetRef) => Result<void>;
  /**
   * Lets it run until `validUntilMs`, never shorter than before, and answers until when it runs now.
   * Whoever lends it may give less. Safe to ask again.
   */
  readonly extend: (
    route: ComputeRoute,
    target: ComputeTargetRef,
    validUntilMs: number,
  ) => Result<number>;
  readonly channel: (route: ComputeRoute, target: ComputeTargetRef) => Result<ComputeWorkerChannel>;
}

export interface ComputePeerPort extends ComputeTransport {
  /** The id of the link to a machine now, which linking again changes. Null once it has ended. */
  readonly linkId: (environmentId: EnvironmentId) => Result<string | null>;
  /** Whether a link was made in place of that earlier one while it still counted. */
  readonly renews: (linkId: string, before: string) => boolean;
  readonly raw: (
    authority: ComputeAuthority,
    target: ComputeRawTarget,
  ) => Result<ComputeWorkerChannel>;
  /** What the machine lends, once it has counted what is `moved` to its budget. */
  readonly lent: (
    adapter: Pick<ComputeAdapter, "environmentId" | "linkId">,
    moved?: ComputeMovedSpending,
  ) => Result<ComputeLentProviders>;
}

/** Lends this machine's own providers to one linked machine, named by its link. */
export interface ComputeLender {
  readonly transport: (link: string) => ComputeTransport;
  /** The providers by their own ids, which machines added in an earlier version. */
  readonly older: (link: string) => ComputeTransport;
  readonly lent: (link: string, moved?: ComputeMovedSpending) => Result<ComputeLentProviders>;
}

type ReadWorkspace = {
  readonly kind: "dispatch";
  readonly operation: Extract<
    ComputeInlineOperation,
    { kind: "read" | "list" | "search" | "skill" }
  >;
};

export type ComputeGuestWorkspaceRequest = Omit<ComputeWorkerRequest, "command"> & {
  readonly command: ComputeWorkspaceCommand;
};
export type ComputeGuestWorkspace = (
  request: ComputeGuestWorkspaceRequest,
  /** Owner of restored files, and who runs Git over job-controlled repositories. */
  user?: JobUser,
) => Result<ComputeWorkerResult>;

export interface ComputeWorkspaceAccess {
  readonly threadId: ThreadId;
  readonly workspaceId: ComputeWorkspaceId;
  readonly target: ComputeTargetRef;
  readonly roots: ComputeRoots;
  readonly policyRevision: number;
  readonly skills: ComputeSkillSource | null;
  readonly request: (
    command: ComputeWorkspaceCommand | ReadWorkspace,
  ) => Result<ComputeWorkerResult>;
}

export type ComputeCaptureRequest = Pick<
  Extract<ComputeWorkspaceCommand, { kind: "capture" }>,
  "exceptions" | "approved" | "leaveOut"
>;

export interface ComputeCommitsRequest extends ComputeCommitsInput {
  /** The thread's own branch, used when no `branch` is given. */
  readonly own: string;
  /** Without it, only says what would happen. */
  readonly apply: boolean;
  /** The `head` that was looked at. Fails as `busy` if the sandbox has moved on. */
  readonly expectedHead?: string;
  /** What was saved last will do when the sandbox is out of reach. For a person it always does. */
  readonly orSaved?: boolean;
  /** Reads only the last snapshot. */
  readonly saved?: boolean;
  /** With what that snapshot has uncommitted, as one more commit. */
  readonly uncommitted?: boolean;
  /** Adds the checked commits as a pack. */
  readonly packed?: boolean;
}

export interface ComputeBringRequest
  extends
    Pick<ComputeCommitsRequest, "orSaved" | "saved" | "uncommitted">,
    Omit<ComputeBringCommitsInput, "clientRequestId" | "expectedHead" | "branch">,
    Partial<Pick<ComputeBringCommitsInput, "expectedHead" | "branch">> {
  /** What an agent calls its work. It names the thread's branch unless that has one. */
  readonly name?: string;
}

export interface ComputeChildWorkInput {
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId;
  /** Also brings what the child has not committed, as one more commit. */
  readonly uncommitted?: boolean;
}

/** What a child with its own sandbox leaves. Without a branch it committed nothing new. */
export interface ComputeChildWork {
  readonly branch?: string;
  /** Changed files that are not on the branch. */
  readonly uncommitted?: number;
  readonly problem?: string;
  /** Says how old the work is where the sandbox itself could not be asked. */
  readonly note?: string;
}

export interface ComputeWorkspacePort {
  /** What a sandbox the thread creates may install. Null when this machine has no approved skills. */
  readonly approvedSkills: (threadId: ThreadId) => Effect.Effect<ComputeSkillSource | null>;
  /** What the snapshot's files take here, or null when any of them is gone. Keeps them for an hour. */
  readonly keptBytes: (snapshot: ComputeSnapshotManifest) => Result<number | null>;
  /** What a run left on this machine. Null when that is gone. */
  readonly runFile: (
    run: ComputeRunRecord,
    file: "log" | "instructions",
  ) => Result<{ readonly path: string; readonly sizeBytes: number } | null>;
  readonly skillDisabled: (threadId: ThreadId, name: string) => Result<boolean>;
  /** Those of the thread's project, also the ones its agents may not use. */
  readonly savedValues: (threadId: ThreadId) => Result<ReadonlyArray<ComputeSavedValue>>;
  readonly prepare: (
    access: ComputeWorkspaceAccess,
    source: ComputeWorkspaceSource,
  ) => Result<ComputeWorkspace>;
  readonly capture: (
    access: ComputeWorkspaceAccess,
    input: ComputeCaptureRequest,
  ) => Result<ComputeSnapshotManifest | ComputeCaptureExceptions>;
  /** From a sandbox, or from what one that is gone had saved. */
  readonly commits: (
    from: ComputeWorkspaceAccess | ComputeSnapshotManifest,
    input: ComputeCommitsRequest,
  ) => Result<ComputeCommits & { readonly pack?: ComputeDigest }>;
  /** Where the thread works on this machine. */
  readonly projectFolder: (threadId: ThreadId) => Result<string>;
  /** About what a copy of the project takes in a sandbox: its files, and their packed commit. */
  readonly copyBytes: (threadId: ThreadId) => Result<number>;
  /** Gives checked commits to another sandbox. Returns their branch, or null if it had them. */
  readonly receive: (
    access: ComputeWorkspaceAccess,
    commits: { readonly branch: string; readonly head: string; readonly pack: ComputeDigest },
  ) => Result<string | null>;
  /**
   * The commits that `from` has on this machine after `start` and `tip`. `ahead` is null where it
   * doesn't come after `start`, and a pack is missing where there are none or too many.
   */
  readonly machineCommits: (
    threadId: ThreadId,
    commits: { readonly start: string; readonly tip: string | null; readonly from: string },
  ) => Result<Omit<Extract<ComputeWorkerResult, { readonly kind: "commits" }>, "kind">>;
  /** A free branch name from `name` or the thread's title. */
  readonly branchName: (threadId: ThreadId, name?: string) => Result<string>;
  readonly branch: (
    threadId: ThreadId,
    branch: string,
  ) => Result<Pick<ComputeWork, "branchState" | "remote">>;
  /** Pushes a branch that is at `head`, never forced. What stops it is a result. */
  readonly push: (
    threadId: ThreadId,
    commits: Pick<ComputeCommits, "branch" | "head">,
  ) => Result<Pick<ComputeCommits, "pushed" | "pushProblem">>;
  readonly restore: (
    access: ComputeWorkspaceAccess,
    snapshot: ComputeSnapshotManifest,
  ) => Result<ComputeWorkspace>;
  /** Puts a file attached to a message where jobs can read it, under `sandboxAttachmentPath`. */
  readonly attach: (access: ComputeWorkspaceAccess, attachment: ChatAttachment) => Result<void>;
  /** Puts what a run left there too. Returns where jobs find it. */
  readonly attachRunFile: (
    access: ComputeWorkspaceAccess,
    run: ComputeRunRecord,
    file: "log" | "instructions",
  ) => Result<string>;
  readonly context: (
    access: ComputeWorkspaceAccess,
    binding: ComputeBinding,
    userInstructions?: string,
  ) => Result<{
    readonly instructions: string;
    readonly skillIndex: string;
    readonly skillDigest: ComputeDigest | null;
  }>;
}
