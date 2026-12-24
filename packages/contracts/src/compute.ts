import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  AuthSessionId,
  EnvironmentId,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderSlug } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export const ComputeAdapterId = Id.pipe(Schema.brand("ComputeAdapterId"));
export type ComputeAdapterId = typeof ComputeAdapterId.Type;
export const ComputeTargetId = Id.pipe(Schema.brand("ComputeTargetId"));
export type ComputeTargetId = typeof ComputeTargetId.Type;
export const ComputeWorkspaceId = Id.pipe(Schema.brand("ComputeWorkspaceId"));
export type ComputeWorkspaceId = typeof ComputeWorkspaceId.Type;
export const ComputeGrantId = Id.pipe(Schema.brand("ComputeGrantId"));
export type ComputeGrantId = typeof ComputeGrantId.Type;
export const ComputeJobId = Id.pipe(Schema.brand("ComputeJobId"));
export type ComputeJobId = typeof ComputeJobId.Type;
const ComputeJobKind = Schema.Literals(["exec", "test", "git", "terminal", "service"]);
export const ComputeHoldId = Id.pipe(Schema.brand("ComputeHoldId"));
export type ComputeHoldId = typeof ComputeHoldId.Type;
export const ComputeOperationId = Id.pipe(Schema.brand("ComputeOperationId"));
export type ComputeOperationId = typeof ComputeOperationId.Type;
export const ComputeDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type ComputeDigest = typeof ComputeDigest.Type;
export const ComputePath = NonBlankString.check(Schema.isMaxLength(4096));
export const ComputeClientRequestId = Id;

/** How long before its end a sandbox is stopped, since a stop takes time that costs money too. */
export const COMPUTE_STOP_AHEAD_MS = 2 * 60_000;

export const ComputeFailureCode = Schema.Literals([
  "denied",
  "no_capacity",
  "unavailable",
  "unsupported_surface",
  "stale_binding",
  "request_conflict",
  "budget_exceeded",
  "outcome_unknown",
  "snapshot_mismatch",
  "approval_required",
  "invalid_request",
  "not_found",
  "busy",
]);
export type ComputeFailureCode = typeof ComputeFailureCode.Type;

export const ComputeFailureReason = Schema.Literals([
  "permission",
  "grant",
  "link",
  "policy",
  "roots",
  "expired",
  "native_tools",
  "startup_reads",
  "protocol",
  "channel",
  "generation",
  "workspace",
  "recovery_gap",
  "skill_bundle",
  "provider",
  "storage",
  "stale_sample",
  "quota",
  "unknown_cost",
  "rate",
  "ttl",
  "cap",
  "lease",
  "job",
  "idempotency",
  "digest",
  /** The provider's own client on this machine isn't signed in. */
  "signed_out",
  /** T3 keeps a file of this name back, whatever it holds. */
  "withheld",
  /** A person has to decide whether to lose work that can't be saved. `unsaved` says whose. */
  "unsaved",
  /** Another provider already uses this account. `adapterId` says which. */
  "account",
  /** Sandboxes still run there. */
  "running",
  /** Git still lists conflicts there, of a merge, rebase, cherry-pick or stash. */
  "merge",
  "submodule",
  /** No sandbox is made with Docker, and a task with less access can't use one that has it. */
  "docker",
  /** No saved value of that name may be used there. */
  "saved_value",
  /** A thread this one came from is gone, so nobody can tell whose saved values it may use. */
  "origin_gone",
  /** The sandbox started before an update that this needs. */
  "outdated",
  /** Git or a file stopped it in the thread's own folder on the machine. Only a return says so. */
  "folder",
  /** The task runs in a narrower mode than the thread that started it. */
  "narrower_task",
  /** The user's limit for agents' tasks on a machine is below full access. */
  "task_limit",
]);
export type ComputeFailureReason = typeof ComputeFailureReason.Type;

export const ComputeResources = Schema.Struct({
  cpuMillicores: NonNegativeInt,
  memoryBytes: NonNegativeInt,
  diskBytes: NonNegativeInt,
});
export type ComputeResources = typeof ComputeResources.Type;

/** Why the quota, a total over all sandboxes, has no room. */
export const ComputeQuotaUse = Schema.Struct({
  asked: ComputeResources,
  inUse: ComputeResources,
  limit: ComputeResources,
  sandboxes: NonNegativeInt,
});
export type ComputeQuotaUse = typeof ComputeQuotaUse.Type;

/** A start past those of the provider's plan, which it takes from money paid ahead. */
export const ComputeExtraStart = Schema.Struct({
  micros: PositiveInt,
  /** What is in its way. Absent: a request whose `maxStartMicros` covers it gets one. */
  limit: Schema.optionalKey(
    Schema.Struct({
      /** The most for one start, for all of a month, or for everything the provider or T3 spends. */
      kind: Schema.Literals(["price", "month", "spending"]).pipe(
        Schema.catchDecoding(() => Effect.succeedSome("spending" as const)),
      ),
      usedMicros: NonNegativeInt,
      limitMicros: NonNegativeInt,
    }),
  ),
});
export type ComputeExtraStart = typeof ComputeExtraStart.Type;

/** What such starts may cost: one, and all of a calendar month in UTC. */
export const ComputeExtraStartLimits = Schema.Struct({
  maxMicros: PositiveInt,
  capMicros: NonNegativeInt,
});
export type ComputeExtraStartLimits = typeof ComputeExtraStartLimits.Type;

/** What a save left out so that everything else could be saved. Ignored files are not counted. */
export const ComputeLeftOut = Schema.Struct({
  count: PositiveInt,
  files: Schema.Array(
    Schema.Struct({
      root: NonNegativeInt,
      path: ComputePath,
      /**
       * A person can have a file saved too that is too large, has a second name on the disk
       * (`hard_link`) or is named like a file with logins. Nobody can for a symbolic link that
       * leads out of the project (`link`) or a repository inside it.
       */
      reason: Schema.Literals(["size", "hard_link", "name", "link", "repository"]),
      /**
       * Only another user of the sandbox can read it. The reason is `link` then, which nobody can
       * have saved either: a peer from before this field couldn't read a new reason.
       */
      unreadable: Schema.optionalKey(Schema.Literal(true)),
      /**
       * A change to a skill or command of the project, which T3 takes out of no sandbox. The reason
       * is `size` then, without one: a peer from before this field shows the path alone.
       */
      projectSkill: Schema.optionalKey(Schema.Literal(true)),
      /**
       * In the `keep` folder beside the project, and why. The reason is `link` then, since nobody can
       * approve it. `late`: part of the folder is still on its way to T3. `unread`: T3 can't read it.
       */
      kept: Schema.optionalKey(
        Schema.Literals(["size", "hard_link", "name", "link", "repository", "late", "unread"]),
      ),
      sizeBytes: Schema.optionalKey(NonNegativeInt),
      /** The saved value found in it. Nobody can have such a file saved, whatever `reason` says. */
      savedValue: Schema.optionalKey(TrimmedNonEmptyString),
      /** That value was removed or replaced, so the project's settings no longer show it. */
      savedValueRetired: Schema.optionalKey(Schema.Boolean),
    }),
  ).check(Schema.isMaxLength(100)),
});
export type ComputeLeftOut = typeof ComputeLeftOut.Type;

/** What keeps a sandbox from being saved at all. `size`: more has changed than a save may hold. */
export const ComputeSaveProblem = Schema.Struct({
  reason: Schema.Literals(["merge", "submodule", "size", "other"]),
  /** When a save first failed because of it. `savedAtMs` is still the last good one. */
  sinceMs: NonNegativeInt,
});
export type ComputeSaveProblem = typeof ComputeSaveProblem.Type;

/** A thread whose work since `savedAtMs`, or all of it where that is absent, is in no snapshot. */
export const ComputeUnsaved = Schema.Struct({
  threadId: ThreadId,
  savedAtMs: Schema.optionalKey(NonNegativeInt),
  /** Not in that save either. */
  leftOut: Schema.optionalKey(ComputeLeftOut),
});
export type ComputeUnsaved = typeof ComputeUnsaved.Type;

/** A sandbox that a linked machine made here. Without a name, it is still being made. */
export const ComputeLinkedSandbox = Schema.Struct({
  machine: Schema.String,
  name: Schema.optionalKey(Schema.String),
});
export type ComputeLinkedSandbox = typeof ComputeLinkedSandbox.Type;

/** A sandbox past its time that T3 couldn't see stop. */
export const ComputeOverdueSandbox = Schema.Struct({
  targetId: ComputeTargetId,
  name: Schema.String,
  /** The provider still lists it. Such a one is asked about by itself. */
  listed: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeOverdueSandbox = typeof ComputeOverdueSandbox.Type;

// Only bounded categories cross the transport. Provider errors may contain credentials or output.
export class ComputeFailure extends Schema.TaggedError<ComputeFailure>()("ComputeFailure", {
  code: ComputeFailureCode,
  reason: Schema.optionalKey(ComputeFailureReason),
  operationId: Schema.optionalKey(ComputeOperationId),
  quota: Schema.optionalKey(ComputeQuotaUse),
  unsaved: Schema.optionalKey(Schema.Array(ComputeUnsaved)),
  /**
   * With `running`: what only the machines that made it can stop, as their threads work there. With
   * `unsaved`: the sandbox whose work only its machine can save.
   */
  linked: Schema.optionalKey(Schema.Array(ComputeLinkedSandbox)),
  /** With `running`: those past their time that only a person can say are gone. */
  overdue: Schema.optionalKey(Schema.Array(ComputeOverdueSandbox)),
  adapterId: Schema.optionalKey(ComputeAdapterId),
  /** `busy` with `rate`, when all starts of the provider's plan are used: when there are some again. */
  startsAgainAtMs: Schema.optionalKey(NonNegativeInt),
  /** Then the last starts of the day are kept for threads a person starts. */
  startsKept: Schema.optionalKey(Schema.Boolean),
  /** Then there is one that costs money. */
  extraStart: Schema.optionalKey(ComputeExtraStart),
}) {
  override get message(): string {
    return this.reason === undefined ? this.code : `${this.code} (${this.reason})`;
  }
}

/** A kind of provider, such as `sbx`. A client that doesn't know one shows the adapter's name. */
export const ComputeProvider = ProviderSlug;
export type ComputeProvider = typeof ComputeProvider.Type;
/** The kind, and the only product, of a linked machine that lends its own providers. */
export const COMPUTE_MACHINE = "machine";
/** One account or installation of a kind. The default one is named like its kind. */
export const ComputeProviderInstanceId = ProviderSlug.pipe(
  Schema.brand("ComputeProviderInstanceId"),
);
export type ComputeProviderInstanceId = typeof ComputeProviderInstanceId.Type;

/** Where a new thread works: in a sandbox made for it, or on this machine. */
export const ComputeStartPlace = Schema.Literals(["sandbox", "machine"]);
export type ComputeStartPlace = typeof ComputeStartPlace.Type;

/** Why a new thread gets no sandbox. Those up to `limits_ended` are known before it is sent. */
export const ComputeStartProblem = Schema.Struct({
  reason: Schema.Literals([
    "agent",
    "agent_version",
    "agent_login",
    "access_mode",
    "interaction_mode",
    "no_repository",
    "no_commit",
    "submodules",
    "repositories",
    "subfolder",
    "emptying",
    "limits_ended",
    "no_room",
    // The size its project asks for is more than the limits or any provider allow.
    "size",
    "no_docker",
    "spending_cap",
    "signed_out",
    "no_starts",
    "not_running",
    "no_answer",
    "needs_setting",
    "host_version",
    "not_allowed",
    "not_lent",
    "copy",
    "provider_off",
    "provider_asks",
    "time_limit",
    "machine_version",
    "other",
    // A stored thread must stay readable to an app that doesn't know a later reason.
  ]).pipe(Schema.catchDecoding(() => Effect.succeedSome("other" as const))),
  /** `agent_version`: the first version that works. */
  minimumVersion: Schema.optionalKey(Id),
  /** `agent_version`: whose version it is. Codex where a server doesn't say. */
  agentName: Schema.optionalKey(Id),
  /** `no_room` */
  quota: Schema.optionalKey(ComputeQuotaUse),
  /** `spending_cap` */
  spend: Schema.optionalKey(
    Schema.Struct({ usedMicros: NonNegativeInt, limitMicros: NonNegativeInt }),
  ),
  /** `spending_cap` and `limits_ended`: when the spending limits end, or ended. */
  limitsEndAtMs: Schema.optionalKey(PositiveInt),
  /** `no_starts`, if the provider says when there are some again. */
  startsAgainAtMs: Schema.optionalKey(NonNegativeInt),
  /** `no_starts`: the last ones of the day are kept for threads a person starts. */
  startsKept: Schema.optionalKey(Schema.Boolean),
  /** `no_starts`: there is one that costs money. */
  extraStart: Schema.optionalKey(ComputeExtraStart),
  /** `needs_setting`: what to run on the machine. */
  command: Schema.optionalKey(Id),
  /** The linked machine whose limits, providers or version it is about. */
  machine: Schema.optionalKey(Id),
  /**
   * The provider picked for the thread. `provider_off`: it was switched off or removed.
   * `provider_asks`: it is on, but no longer makes sandboxes without someone being asked.
   */
  adapterName: Schema.optionalKey(Id),
});
export type ComputeStartProblem = typeof ComputeStartProblem.Type;

/** A provider a new sandbox can be made at without asking, and the most one costs there. */
export const ComputeStartChoice = Schema.Struct({
  adapterId: ComputeAdapterId,
  provider: ComputeProvider,
  name: Id,
  maxCostMicros: NonNegativeInt,
  /** What its start may cost besides, once the plan has none left. */
  maxStartMicros: Schema.optionalKey(PositiveInt),
  ttlSeconds: PositiveInt,
  /** While it is in use it gets more time after `ttlSeconds`, and costs more then. */
  runsOn: Schema.optionalKey(Schema.Literal(true)),
  /** What it gets, as far as limits leave room. */
  size: Schema.optionalKey(Schema.Struct({ cpuMillicores: PositiveInt, memoryBytes: PositiveInt })),
});
export type ComputeStartChoice = typeof ComputeStartChoice.Type;

/** What is known so far of the sandbox a new thread starts in. */
export const ComputeSandboxStart = Schema.Struct({
  provider: Schema.optionalKey(ComputeProvider),
  adapterName: Schema.optionalKey(Id),
  targetName: Schema.optionalKey(Id),
  commit: Schema.optionalKey(Id),
  /** The provider takes so long to create it that it is likely downloading a new image first. */
  downloadsImage: Schema.optionalKey(Schema.Literal(true)),
  /** The thread's earlier sandbox ended, and it goes on in this one. */
  continues: Schema.optionalKey(Schema.Literal(true)),
  /** The earlier one doesn't answer. T3 waits for it a while before it makes another. */
  silent: Schema.optionalKey(Schema.Literal(true)),
  /** It was the second in a row, so another one takes a person, or an hour. */
  silentAgain: Schema.optionalKey(Schema.Literal(true)),
  /** How many of the thread's commands and services may still run in that one. */
  stillRuns: Schema.optionalKey(NonNegativeInt),
  /** When the files it got were saved. */
  restoredAtMs: Schema.optionalKey(NonNegativeInt),
  /** Nothing was saved, so it got the thread's own branch, or what the thread started from. */
  startedFrom: Schema.optionalKey(Schema.Literals(["branch", "start"])),
  problem: Schema.optionalKey(ComputeStartProblem),
  /** Where else it could start now. A person has to choose one, since it may cost money. */
  otherChoices: Schema.optionalKey(Schema.Array(ComputeStartChoice)),
});
export type ComputeSandboxStart = typeof ComputeSandboxStart.Type;

/** `machine`: whoever the provider's own client on the server's machine is signed in as. */
export const ComputeAccount = Schema.Struct({
  by: Schema.Literals(["key", "machine"]),
  name: Schema.optionalKey(Id),
});
export type ComputeAccount = typeof ComputeAccount.Type;

export const ComputeAdapter = Schema.Struct({
  /** Opaque: never build or read one from the provider. */
  adapterId: ComputeAdapterId,
  environmentId: EnvironmentId,
  linkId: Schema.NullOr(Id),
  provider: ComputeProvider,
  instanceId: ComputeProviderInstanceId,
  revision: PositiveInt,
  name: Id,
  enabled: Schema.Boolean,
  /**
   * It takes nothing new. T3 saves and stops each quiet sandbox whose threads go on at another
   * provider by themselves. The others run until their time is up.
   */
  draining: Schema.optionalKey(Schema.Boolean),
  /** Switched off by a person: it takes nothing new, and what runs goes on to its end. */
  off: Schema.optionalKey(Schema.Literal(true)),
  capabilities: Schema.Array(Schema.Literals(["inventory", "channel", "create", "stop"])),
  /** Absent: the machine's own sign-in. */
  account: Schema.optionalKey(ComputeAccount),
  /** Kept for the names of its old sandboxes, and so that no other provider gets its id. */
  removed: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeAdapter = typeof ComputeAdapter.Type;

export const ComputeTargetRef = Schema.Struct({
  targetId: ComputeTargetId,
  generation: PositiveInt,
});
export type ComputeTargetRef = typeof ComputeTargetRef.Type;

export const ComputeResourceRequest = Schema.Struct({
  cpuMillicores: PositiveInt,
  memoryBytes: PositiveInt,
  diskBytes: PositiveInt,
});
export type ComputeResourceRequest = typeof ComputeResourceRequest.Type;

const GIB = 1024 ** 3;
/** What a project asks for the sandboxes T3 makes for its threads. */
export const SandboxSize = Schema.Literals(["standard", "medium", "large", "xlarge"]);
export type SandboxSize = typeof SandboxSize.Type;
export const SANDBOX_SIZES: Record<SandboxSize, ComputeResourceRequest> = {
  standard: { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB },
  medium: { cpuMillicores: 4000, memoryBytes: 8 * GIB, diskBytes: 20 * GIB },
  large: { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: 40 * GIB },
  xlarge: { cpuMillicores: 16_000, memoryBytes: 32 * GIB, diskBytes: 80 * GIB },
};
/** Whether a sandbox whose provider fixes its size is large enough. */
export const holdsSandboxSize = (
  fixed: Pick<ComputeResourceRequest, "cpuMillicores" | "memoryBytes">,
  size: SandboxSize,
) =>
  fixed.cpuMillicores >= SANDBOX_SIZES[size].cpuMillicores &&
  fixed.memoryBytes >= SANDBOX_SIZES[size].memoryBytes;

export const ComputeSample = Schema.Struct({
  sampledAtMs: NonNegativeInt,
  receivedAtMs: NonNegativeInt,
  total: ComputeResourceRequest,
  available: ComputeResources,
  /** The Node a command finds before anything is installed. */
  node: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type ComputeSample = typeof ComputeSample.Type;

// Supplied by trusted policy for this running generation. An absent quote never means free.
export const ComputeReuseQuote = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("included"),
    policyRevision: PositiveInt,
    validUntilMs: PositiveInt,
    maxTtlSeconds: PositiveInt,
    quota: ComputeResourceRequest,
  }),
  Schema.Struct({
    kind: Schema.Literal("metered"),
    rateRevision: PositiveInt,
    hourlyMicros: PositiveInt,
    validUntilMs: PositiveInt,
    /** The linked machine that lends the sandbox and pays for it. Absent: this machine pays. */
    paidBy: Schema.optionalKey(Id),
  }),
]);
export type ComputeReuseQuote = typeof ComputeReuseQuote.Type;
export const ComputeReuseCost = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unknown") }),
  ComputeReuseQuote,
]);
export type ComputeReuseCost = typeof ComputeReuseCost.Type;

export const ComputeBudgetPolicy = Schema.Struct({
  revision: PositiveInt,
  capMicros: NonNegativeInt,
  startsAtMs: NonNegativeInt,
  endsAtMs: PositiveInt,
  maxTtlSeconds: PositiveInt,
  quota: ComputeResourceRequest,
  rates: Schema.Array(
    Schema.Struct({
      adapterId: ComputeAdapterId,
      product: Id,
      hourlyMicros: NonNegativeInt,
    }),
  ).check(Schema.isMaxLength(256)),
  /** Adapters whose priced products threads in Auto or Full access may create and use without a grant. */
  createWithoutAsking: Schema.optionalKey(
    Schema.Array(ComputeAdapterId).check(Schema.isMaxLength(256)),
  ),
  /** Whether new threads start in a sandbox while `createWithoutAsking` allows one. Absent: yes. */
  startInSandbox: Schema.optionalKey(Schema.Boolean),
});
export type ComputeBudgetPolicy = typeof ComputeBudgetPolicy.Type;

/** Which provider a new sandbox comes from. One that is off, full or signed out is passed over. */
export const ComputeStrategy = Schema.Literals(["order", "cheapest", "room", "idle"]);
export type ComputeStrategy = typeof ComputeStrategy.Type;

/** What providers of another machine have spent. `id` names one of them and its period. */
export const ComputeMovedSpending = Schema.Array(
  Schema.Struct({ id: Id, micros: NonNegativeInt }),
).check(Schema.isMaxLength(256));
export type ComputeMovedSpending = typeof ComputeMovedSpending.Type;

export const ComputeBudget = Schema.Struct({
  policy: ComputeBudgetPolicy,
  reservedMicros: NonNegativeInt,
  committedMicros: NonNegativeInt,
  // Outside the policy, which a client that doesn't know them would write back without them.
  /** In the order to use them. */
  providers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        adapterId: ComputeAdapterId,
        /** Spent and reserved there, of what counts for everything. */
        usedMicros: NonNegativeInt,
        /** Its own limit, inside the one for everything. */
        capMicros: Schema.optionalKey(NonNegativeInt),
        /** A linked machine counts that already, and this one's limit is 0 until a person sets it. */
        movedAway: Schema.optionalKey(Schema.Literal(true)),
        /** As for everything, with its own month. Absent: it starts again when everything does. */
        monthlyFromMs: Schema.optionalKey(NonNegativeInt),
        countsFromMs: Schema.optionalKey(NonNegativeInt),
        /** Absent: only starts that its plan includes. */
        extraStarts: Schema.optionalKey(ComputeExtraStartLimits),
      }),
    ),
  ),
  /** Absent: `order`. */
  strategy: Schema.optionalKey(ComputeStrategy),
  /** The links whose machines may create here, by their sessions. A link made anew has to ask again. */
  links: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(256))),
  /** Of `committedMicros`, what linked machines had spent themselves before they switched to this one. */
  moved: Schema.optionalKey(ComputeMovedSpending),
  /**
   * The spending starts again every month on this day and time, in UTC. The policy's start and end
   * are then those of the current month, and the server moves them on. Absent: it ends for good.
   */
  monthlyFromMs: Schema.optionalKey(NonNegativeInt),
  /** Written by the server when a month starts: what ran before then counted in an earlier one. */
  countsFromMs: Schema.optionalKey(NonNegativeInt),
});
export type ComputeBudget = typeof ComputeBudget.Type;

export const ComputeSandboxTarget = Schema.Struct({
  ...ComputeTargetRef.fields,
  kind: Schema.Literal("sandbox"),
  adapterId: ComputeAdapterId,
  environmentId: EnvironmentId,
  provider: ComputeProvider,
  resourceId: Id,
  product: Id,
  /** Its jobs may use Docker, which gives them root there. It is shared like one that is `unshared`. */
  docker: Schema.optionalKey(Schema.Literal(true)),
  /**
   * An account of its own is not enough to keep threads apart there. Besides those that work in it,
   * only children of the thread it was made for may join. It stays so until the sandbox ends.
   */
  unshared: Schema.optionalKey(Schema.Literal(true)),
  /** Its threads' homes are on a disk that its provider's own snapshots leave out. */
  ownDisk: Schema.optionalKey(Schema.Literal(true)),
  name: Id,
  status: Schema.Literals([
    "starting",
    "running",
    "stopping",
    "stopped",
    "unknown",
    "failed",
    "deleted",
  ]),
  channelReady: Schema.Boolean,
  /** What the machine that runs it knows of the worker there. `lost` is final for a generation. */
  connection: Schema.optionalKey(Schema.Literals(["ready", "connecting", "unreachable", "lost"])),
  /** Beside `lost`: T3 gave it up because it had not answered since then. It may still run. */
  silentSinceMs: Schema.optionalKey(NonNegativeInt),
  lastPingAtMs: Schema.NullOr(NonNegativeInt),
  /** When its provider last listed it here. */
  listedAtMs: Schema.optionalKey(NonNegativeInt),
  expiresAtMs: Schema.NullOr(PositiveInt),
  sample: Schema.NullOr(ComputeSample),
  /** An average of `available` over the last minutes. A server reckons its own. */
  recentlyFree: Schema.optionalKey(ComputeResources),
  cost: ComputeReuseCost,
  /** The provider that runs it, where that belongs to a linked machine. */
  via: Schema.optionalKey(Schema.Struct({ provider: ComputeProvider, name: Id })),
  /** That machine lends no more or empties the provider, as `draining` does for a whole one. */
  leaving: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeSandboxTarget = typeof ComputeSandboxTarget.Type;

/** Only trusted coverage for an already running target can authorize reuse without a rate table. */
export function computeReuseIsIncluded(
  target: ComputeSandboxTarget,
  resources: ComputeResourceRequest,
  ttlSeconds: number,
  nowMs: number,
): boolean {
  const { cost } = target;
  const until = nowMs + ttlSeconds * 1000;
  return (
    target.status === "running" &&
    target.channelReady &&
    cost.kind === "included" &&
    Number.isSafeInteger(ttlSeconds) &&
    ttlSeconds > 0 &&
    Number.isSafeInteger(until) &&
    ttlSeconds <= cost.maxTtlSeconds &&
    until <= cost.validUntilMs &&
    (target.expiresAtMs === null || until <= target.expiresAtMs) &&
    resources.cpuMillicores <= cost.quota.cpuMillicores &&
    resources.memoryBytes <= cost.quota.memoryBytes &&
    resources.diskBytes <= cost.quota.diskBytes
  );
}

export const ComputeRawTarget = Schema.Struct({
  ...ComputeTargetRef.fields,
  kind: Schema.Literal("raw"),
  environmentId: EnvironmentId,
  linkId: Id,
  name: Id,
});
export type ComputeRawTarget = typeof ComputeRawTarget.Type;

export const ComputeRoots = Schema.Array(ComputePath).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);
export type ComputeRoots = typeof ComputeRoots.Type;

export const ComputeSandboxPermission = Schema.Literals([
  "bind",
  "read",
  "write",
  "git",
  "exec",
  "terminal",
  "service",
  "preview",
  "lease",
  "stop",
  "capture",
  "offload",
  "replace",
  "skills",
]);
export type ComputeSandboxPermission = typeof ComputeSandboxPermission.Type;

export const ComputeCreateRequest = Schema.Struct({
  adapterId: ComputeAdapterId,
  product: Id,
  resources: ComputeResourceRequest,
  /** T3 made these until Dec 2026. Asking for one is refused. */
  docker: Schema.optionalKey(Schema.Literal(true)),
  ttlSeconds: PositiveInt,
  maxCostMicros: NonNegativeInt,
});

// A raw exec grant is a shell as the peer's OS user. Roots constrain only file operations.
export const ComputeRawPermission = Schema.Literals(["read", "write", "exec"]);
export type ComputeRawPermission = typeof ComputeRawPermission.Type;

export const ComputeCommit = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
);
export const ComputeCommitMessage = TrimmedNonEmptyString.check(Schema.isMaxLength(10_000));
export const ComputeSkillSource = Schema.Struct({
  repository: TrimmedNonEmptyString,
  commit: ComputeCommit,
  selection: Schema.Array(ComputePath).check(Schema.isMaxLength(4096)),
});
export type ComputeSkillSource = typeof ComputeSkillSource.Type;

const SandboxGrantFields = {
  kind: Schema.Literal("sandbox"),
  target: ComputeTargetRef,
  roots: ComputeRoots,
  operations: Schema.Array(ComputeSandboxPermission).check(Schema.isMinLength(1)),
  skills: Schema.optionalKey(ComputeSkillSource),
};
const skillsArePermitted = Schema.makeFilter(
  ({
    skills,
    operations,
  }: {
    readonly skills?: ComputeSkillSource;
    readonly operations: readonly ComputeSandboxPermission[];
  }) => skills === undefined || operations.includes("skills"),
  { expected: "skills permission for an approved skill source" },
);
export const ComputeSandboxGrant = Schema.Struct(SandboxGrantFields).check(skillsArePermitted);
/** Without `roots`, the thread gets the folder it works in there, or else one of its own. */
export const ComputeSandboxScope = Schema.Struct({
  ...SandboxGrantFields,
  roots: Schema.optionalKey(ComputeRoots),
}).check(skillsArePermitted);

export const ComputeCreateGrant = Schema.Struct({
  kind: Schema.Literal("create"),
  adapterId: ComputeAdapterId,
  products: Schema.Array(Id).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});

const UNSEEN = /(?! )[\p{Cc}\p{Cf}\p{Cs}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** Whether a person who reads it sees all of it: nothing is invisible, reorders it or only looks like a space. */
export const isReadable = (text: string) => !UNSEEN.test(text);

/** A person approves the command by reading it. */
const ReadableCommand = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4096),
  // Not a pattern: agents get those as JSON Schema, where `\p` has another meaning.
  Schema.makeFilter((command: string) => isReadable(command.replace(/[\t\n]/g, "")), {
    expected: "a command without invisible characters",
  }),
);

/** Fills one folder with what a sandbox built and starts this command there. Nothing else. */
export const ComputeDeployRight = Schema.Struct({ command: Schema.optionalKey(ReadableCommand) });
export type ComputeDeployRight = typeof ComputeDeployRight.Type;

export const ComputeRawScope = Schema.Struct({
  kind: Schema.Literal("raw"),
  roots: ComputeRoots,
  operations: Schema.Array(ComputeRawPermission).check(Schema.isMinLength(1)),
  /**
   * Replaces `operations`, which then only says what a T3 from before it takes the grant for: one
   * that reads this folder. Ask `computeRawPermissions` what a scope allows.
   */
  deploy: Schema.optionalKey(ComputeDeployRight),
});
type RawRights = Pick<typeof ComputeRawScope.Type, "roots" | "operations" | "deploy">;
export const computeDeployStandsAlone = Schema.makeFilter(
  ({ roots, operations, deploy }: RawRights) =>
    deploy === undefined ||
    (roots.length === 1 && operations.length === 1 && operations[0] === "read"),
  { expected: "one folder and no other right for a deploy" },
);
export const computeRawPermissions = ({
  operations,
  deploy,
}: Pick<RawRights, "operations" | "deploy">): readonly ComputeRawPermission[] =>
  deploy ? [] : operations;

export const ComputeRawGrant = Schema.Struct({
  ...ComputeRawScope.fields,
  target: ComputeRawTarget,
}).check(computeDeployStandsAlone);
export type ComputeRawGrant = typeof ComputeRawGrant.Type;

export const ComputeGrantScope = Schema.Union([
  ComputeSandboxGrant,
  ComputeCreateGrant,
  ComputeRawGrant,
]);
export type ComputeGrantScope = typeof ComputeGrantScope.Type;

/** A machine beside the sandboxes, and what a thread may do on it now. */
export const ComputeMachine = Schema.Struct({
  environmentId: EnvironmentId,
  name: Id,
  access: Schema.NullOr(
    Schema.Struct({
      target: ComputeTargetRef,
      operations: ComputeRawScope.fields.operations,
      deploy: ComputeRawScope.fields.deploy,
      folders: ComputeRoots,
      expiresAtMs: PositiveInt,
    }),
  ),
  /** Folders that rights beside `access` let it fill with compute_deploy, without asking again. */
  alsoDeploysTo: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        folder: ComputePath,
        ...ComputeDeployRight.fields,
        expiresAtMs: PositiveInt,
      }),
    ),
  ),
});
export type ComputeMachine = typeof ComputeMachine.Type;

/** What a thread asked a machine for. The request itself gives nothing. */
export const ComputeMachineRequest = Schema.Struct({
  /** This server's own id means the machine it runs on. */
  environmentId: EnvironmentId,
  machineName: Id,
  /** What for, in the agent's words. */
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  /** `run` is a shell as the user T3 runs as there, and reaches everything that user can. */
  access: Schema.Literals(["read", "run"]),
  /** The only folders `read` opens. `run` starts in them and can leave them. */
  folders: ComputeRoots,
  durationMs: PositiveInt,
  /**
   * With `run`: reads and changes files in `folders`, without commands. An app that doesn't know
   * this shows more than the thread gets, never less.
   */
  filesOnly: Schema.optionalKey(Schema.Literal(true)),
  /** A person chose it for the thread's start. `reason` is then only for apps that don't know this. */
  atStart: Schema.optionalKey(Schema.Literal(true)),
  /** Asks for this alone. `access` is then `run`, which is how an older app shows it. */
  deploy: Schema.optionalKey(ComputeDeployRight),
});
export type ComputeMachineRequest = typeof ComputeMachineRequest.Type;

export const ComputeMachineLevel = Schema.Literals(["read", "write", "run"]);
export type ComputeMachineLevel = typeof ComputeMachineLevel.Type;
export const computeMachineLevel = ({
  access,
  filesOnly,
}: Pick<ComputeMachineRequest, "access" | "filesOnly">): ComputeMachineLevel =>
  access === "run" && filesOnly ? "write" : access;

export const COMPUTE_LEVEL_OPERATIONS = {
  read: ["read"],
  write: ["read", "write"],
  run: ["read", "write", "exec"],
} as const satisfies Record<ComputeMachineLevel, readonly ComputeRawPermission[]>;

/** What a person lets a new thread do on a machine, counted from the start of its first turn. */
export const ComputeStartAccess = Schema.Struct({
  environmentId: EnvironmentId,
  level: ComputeMachineLevel,
  folders: ComputeRoots,
  durationMs: PositiveInt,
});
export type ComputeStartAccess = typeof ComputeStartAccess.Type;

/** That choice as its run keeps it. It gives nothing: the thread's `machine_request` does. */
export const ComputeChosenAccess = Schema.Struct({
  ...ComputeStartAccess.fields,
  /** Only this session gives it with a start, the first one or one tried again. */
  chosenBy: AuthSessionId,
});
export type ComputeChosenAccess = typeof ComputeChosenAccess.Type;

export const ComputeMachineRequestStatus = Schema.Literals([
  "pending",
  "allowed",
  "declined",
  "cancelled",
]);
export type ComputeMachineRequestStatus = typeof ComputeMachineRequestStatus.Type;

export const ComputeGrant = Schema.Struct({
  grantId: ComputeGrantId,
  threadId: ThreadId,
  issuer: Id,
  revision: PositiveInt,
  scope: ComputeGrantScope,
  expiresAtMs: PositiveInt,
  revokedAtMs: Schema.NullOr(NonNegativeInt),
});
export type ComputeGrant = typeof ComputeGrant.Type;

// A child inherits references to the parent's effective grants, never primary status.
export const ComputeDelegation = Schema.Struct({
  threadId: ThreadId,
  parentThreadId: ThreadId,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  inheritedGrantIds: Schema.Array(ComputeGrantId),
  /** A fork is a thread of its own. A subagent or side chat only works for its parent. */
  fork: Schema.optionalKey(Schema.Boolean),
  createdAtMs: NonNegativeInt,
});
export type ComputeDelegation = typeof ComputeDelegation.Type;

export const ComputeBinding = Schema.Struct({
  threadId: ThreadId,
  revision: PositiveInt,
  state: Schema.Literals(["preparing", "bound", "blocked", "replacing"]),
  target: ComputeTargetRef,
  provider: ComputeProvider,
  environmentId: EnvironmentId,
  workspaceId: ComputeWorkspaceId,
  roots: ComputeRoots,
  policyRevision: PositiveInt,
  snapshotDigest: Schema.NullOr(ComputeDigest),
  skillDigest: Schema.NullOr(ComputeDigest),
  failure: Schema.optionalKey(ComputeFailure),
  /**
   * Its folder there was deleted once all of it was saved. `target` then names no sandbox, so that a
   * server that doesn't know this field also goes on from the save.
   */
  emptiedAtMs: Schema.optionalKey(NonNegativeInt),
});
export type ComputeBinding = typeof ComputeBinding.Type;

export const ComputeHold = Schema.Struct({
  holdId: ComputeHoldId,
  threadId: ThreadId,
  target: ComputeTargetRef,
  kind: Schema.Literals(["shared", "exclusive"]),
  state: Schema.Literals(["held", "consumed", "draining", "released"]),
  resources: ComputeResourceRequest,
  reservedMicros: NonNegativeInt,
  operationId: ComputeOperationId,
  createdAtMs: NonNegativeInt,
  expiresAtMs: PositiveInt,
});
export type ComputeHold = typeof ComputeHold.Type;

/** What a thread's sandbox has committed, read after each turn and each time commits came out. */
export const ComputeWork = Schema.Struct({
  /** Commits that are not on `branch`. */
  newCommits: NonNegativeInt,
  /** Changed files that are in no commit. */
  uncommitted: NonNegativeInt,
  /** The thread's own branch in the project. */
  branch: Id,
  /** Its first commits came out, so the name stays, whatever becomes of the title or the branch. */
  named: Schema.optionalKey(Schema.Literal(true)),
  /** The last of its other branches in the project, oldest first. `branch` is the newest. */
  earlier: Schema.optionalKey(Schema.Array(Id)),
  /** Those of its branches that are only here because their last push failed. */
  pushFailed: Schema.optionalKey(Schema.Array(Id)),
  /** `here` is this machine's repository. `pushed` means the remote has all of it. */
  branchState: Schema.Literals(["none", "here", "pushed"]),
  /** Where the branch goes when it is pushed, as `host/owner/repository`. */
  remote: Schema.NullOr(Id),
});
export type ComputeWork = typeof ComputeWork.Type;

export const ComputeContinued = Schema.Struct({
  atMs: NonNegativeInt,
  /** T3 moved it while the old sandbox still ran, so only files a snapshot leaves out are missing. */
  planned: Schema.optionalKey(Schema.Literal(true)),
  /** T3 had deleted the thread's folder, with all of it saved. Its sandbox can still run. */
  cleared: Schema.optionalKey(Schema.Literal(true)),
  /** When the files it has were saved. Absent where nothing was. */
  savedAtMs: Schema.optionalKey(NonNegativeInt),
  /** Files left out of the snapshot for their credential names. */
  withheldCount: Schema.optionalKey(NonNegativeInt),
  /** Other branches and stashes that did not fit in it or did not come back. */
  refsLeft: Schema.optionalKey(NonNegativeInt),
  leftOut: Schema.optionalKey(ComputeLeftOut),
  /** The old one was `gone` when the thread left it, given up as silent or for no known reason. */
  lost: Schema.optionalKey(Schema.Literal(true)),
  /** The one it left had Docker, and its containers, images and volumes are in no snapshot. */
  docker: Schema.optionalKey(Schema.Literal(true)),
  /** The one it left did not answer. It may still run, with newer files and these jobs. */
  silent: Schema.optionalKey(
    Schema.Struct({
      jobs: Schema.Array(Schema.Struct({ jobId: ComputeJobId, kind: ComputeJobKind })),
    }),
  ),
});
export type ComputeContinued = typeof ComputeContinued.Type;

/** What a thread that worked on the machine has in its new sandbox. */
const ComputeCameBack = Schema.Struct({
  atMs: NonNegativeInt,
  machine: Id,
  /** It never had a sandbox before, and began in this one with this commit. */
  started: Schema.optionalKey(
    Schema.Struct({
      commit: Id,
      branch: Schema.optionalKey(Id),
      /** The branch its folder was on when its agent asked, where that is another one now. */
      wasOn: Schema.optionalKey(Id),
      /**
       * `own`: those of its own worktree came along. `shared`: so did those of a worktree that others
       * can use too. `stayed`: those of the project's folder didn't. Absent where there were none.
       */
      uncommitted: Schema.optionalKey(Schema.Literals(["own", "shared", "stayed"])),
    }),
  ),
  /** Branches with the commits made there. */
  branches: Schema.Array(Id),
  /** Changed files there that are in no commit, and stayed. */
  uncommitted: Schema.optionalKey(NonNegativeInt),
  /** Commits made there could not be copied. */
  commitsLeft: Schema.optionalKey(Schema.Literal(true)),
  /** The files of the sandbox it had before are here again. */
  restored: Schema.optionalKey(Schema.Literal(true)),
  /** Branches and stashes of that one that did not come back. */
  refsLeft: Schema.optionalKey(NonNegativeInt),
});

/** A running sandbox the thread may use, or a new one that T3 makes there within the limits. */
export const ComputeMoveTo = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sandbox"), target: ComputeTargetRef }),
  Schema.Struct({ kind: Schema.Literal("new"), adapterId: ComputeAdapterId }),
]);
export type ComputeMoveTo = typeof ComputeMoveTo.Type;

/** A move that was asked for and is not done. Until it is, the thread stays where it is. */
export const ComputeMove = Schema.Struct({
  clientRequestId: Id,
  to: ComputeMoveTo,
  /** To a `new` one: the thread's pick until then, which it gets back if the move is taken back. */
  pickedBefore: Schema.optionalKey(ComputeAdapterId),
  requestedAtMs: NonNegativeInt,
  /** What the person who asked for the move was shown and gives up. */
  withoutFiles: Schema.optionalKey(ComputeLeftOut),
  /** `waiting` for the turn to end. */
  stage: Schema.Literals(["waiting", "creating", "copying"]),
  /** It failed, and the thread goes on in the sandbox it has. */
  problem: Schema.optionalKey(ComputeStartProblem),
  /**
   * With the problem `copy`: files that a save leaves out and `withoutFiles` does not name, or
   * branches or stashes that a snapshot has no room for.
   */
  unsaved: Schema.optionalKey(Schema.Literals(["approval", "refs"])),
});
export type ComputeMove = typeof ComputeMove.Type;

const ComputeSwitchProblem = Schema.Struct({
  /**
   * `unsaved`: the save would have left something out. `denied`: the thread's mode changed.
   * `children`: threads it started still work in the files it would leave. `one_way`: some of its
   * work is in no commit, and T3 may not make a sandbox to bring that back.
   */
  reason: Schema.Literals(["unsaved", "no_answer", "denied", "children", "one_way", "other"]),
  atMs: NonNegativeInt,
  /** The titles of those threads. */
  children: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Its commands had been ended for the save that failed. */
  jobsEnded: Schema.optionalKey(Schema.Literal(true)),
  /** With `other`: the sandbox did not start, and the thread went on on the machine. */
  start: Schema.optionalKey(ComputeStartProblem),
});
export type ComputeSwitchProblem = typeof ComputeSwitchProblem.Type;

/**
 * A change between the sandbox and the machine that was asked for. It happens when the thread's next
 * turn starts.
 */
export const ComputeSwitch = Schema.Struct({
  clientRequestId: Id,
  to: Schema.Literals(["machine", "sandbox"]),
  requestedAtMs: NonNegativeInt,
  /** What for, in the agent's words. Absent where a person asked. */
  reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  /** Its agent asked, which hears of it when a person takes that back. */
  byAgent: Schema.optionalKey(Schema.Literal(true)),
  /** The linked machine the thread moves on to. It leaves the sandbox as part of that move. */
  onwardTo: Schema.optionalKey(EnvironmentId),
  /** What a thread's first sandbox starts from, where its agent named something else than its folder. */
  base: Schema.optionalKey(Schema.Struct({ commit: Id, branch: Schema.optionalKey(Id) })),
  /** Without `base`: the branch that folder was on then. */
  wasOn: Schema.optionalKey(Id),
  /** A person let it go on although threads it started work in the files it leaves. */
  withChildren: Schema.optionalKey(Schema.Literal(true)),
  /** It failed, and the thread goes on where it was. */
  problem: Schema.optionalKey(ComputeSwitchProblem),
});
export type ComputeSwitch = typeof ComputeSwitch.Type;

/** A switch that its agent had asked for, and a person took back. */
const ComputeTakenBack = Schema.Struct({ to: ComputeSwitch.fields.to, atMs: NonNegativeInt });

/** A thread that left its sandbox to work on the machine, and what a sandbox starts from again. */
export const ComputeOnMachine = Schema.Struct({
  name: Id,
  sinceMs: NonNegativeInt,
  /** The sandbox's last save. Absent where nothing was saved. */
  snapshotDigest: Schema.optionalKey(ComputeDigest),
  workspaceId: Schema.optionalKey(ComputeWorkspaceId),
  savedAtMs: Schema.optionalKey(NonNegativeInt),
  /** Changed files in that save that are in no commit. */
  uncommitted: Schema.optionalKey(NonNegativeInt),
  /** Files that save leaves out for their credential names. */
  withheldCount: Schema.optionalKey(NonNegativeInt),
  /** It had Docker, and its containers, images and volumes are in no save. */
  docker: Schema.optionalKey(Schema.Literal(true)),
  /** Commits that are only in that save, because the project could not take them. */
  commitsLeft: Schema.optionalKey(Schema.Literal(true)),
  /** The changes it took into the sandbox are still in its own worktree too, as they were then. */
  copiesStayed: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The sandbox had ended before, and what came after `savedAtMs` is gone. Without that time nothing
   * was ever saved.
   */
  lost: Schema.optionalKey(
    Schema.Struct({
      leftOut: Schema.optionalKey(ComputeLeftOut),
      refsLeft: Schema.optionalKey(PositiveInt),
    }),
  ),
  /** What for, in the agent's words. Absent where a person asked. */
  reason: ComputeSwitch.fields.reason,
});
export type ComputeOnMachine = typeof ComputeOnMachine.Type;

// Retaining the last revision after unbind fences retries from earlier sessions.
export const ComputeBindingStatus = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
  binding: Schema.NullOr(ComputeBinding),
  work: Schema.optionalKey(ComputeWork),
  /** When it was last saved, whether or not a file had changed. */
  savedAtMs: Schema.optionalKey(NonNegativeInt),
  /** Every save fails since. `other` is returned only once that has lasted 15 minutes. */
  saveProblem: Schema.optionalKey(ComputeSaveProblem),
  /** What only saves by T3 itself have left out, so a person may not know. Never returned. */
  untold: Schema.optionalKey(Schema.Struct({ sinceMs: NonNegativeInt, leftOut: ComputeLeftOut })),
  /**
   * What the last save outside a turn's middle left out, or null for nothing. A later one that T3
   * made in the middle of a turn may have left out other files. Never returned.
   */
  listed: Schema.optionalKey(Schema.NullOr(ComputeLeftOut)),
  /** When a person last committed there, which no run or job tells of. Never returned. */
  committedAtMs: Schema.optionalKey(NonNegativeInt),
  /** The thread went on here after its last sandbox ended. Its agent is told once. */
  continued: Schema.optionalKey(ComputeContinued),
  move: Schema.optionalKey(ComputeMove),
  /** Set where the thread left a sandbox and its work came along to this machine. */
  cameAlong: Schema.optionalKey(
    Schema.Struct({
      commits: Schema.Boolean,
      /** Files that had uncommitted changes and have them here now. */
      uncommitted: NonNegativeInt,
      /** The save that came along. */
      snapshotDigest: Schema.optionalKey(ComputeDigest),
    }),
  ),
  /**
   * The save that has the thread's `keep` folder, from when it left its sandbox until a save of
   * another one has those files. Never returned.
   */
  keptIn: Schema.optionalKey(ComputeDigest),
  /** The thread came back from the machine. Its agent is told once. */
  cameBack: Schema.optionalKey(ComputeCameBack),
  switching: Schema.optionalKey(ComputeSwitch),
  /** Its agent is told once. */
  takenBack: Schema.optionalKey(ComputeTakenBack),
  /** Set while a thread that switched works on the machine. */
  onMachine: Schema.optionalKey(ComputeOnMachine),
  /**
   * The provider a person picked for the thread. T3 makes none of its sandboxes anywhere else. A
   * fork or child starts with its parent's.
   */
  pickedAdapterId: Schema.optionalKey(ComputeAdapterId),
  /**
   * Its agent asked for a sandbox that no other work shares, or made one and moved in, so T3 makes
   * all of its sandboxes `unshared`. Moving into a shared one by name ends that. A fork or child
   * starts with its parent's wish.
   */
  ownSandbox: Schema.optionalKey(Schema.Literal(true)),
  /** Only `compute.binding` returns what the sandbox is doing. `stopped` also covers one that is gone. */
  connection: Schema.optionalKey(
    Schema.Literals(["ready", "connecting", "stopped", "unreachable"]),
  ),
  /** Only `compute.binding` returns the fields below. */
  targetName: Schema.optionalKey(Id),
  adapterName: Schema.optionalKey(Id),
  /** What the sandbox costs an hour, 0 where it adds nothing. Absent when nobody knows. */
  hourlyMicros: Schema.optionalKey(NonNegativeInt),
  /** The linked machine that pays that. Absent: this machine does. */
  paidBy: Schema.optionalKey(Id),
  /** What the last save had to leave out. It is still in the sandbox, unless that has ended. */
  leftOut: Schema.optionalKey(ComputeLeftOut),
  /** Uncommitted changes that stayed on the machine when it took the others along. */
  stayed: Schema.optionalKey(ComputeLeftOut),
  /** When the provider ends the sandbox. Absent for one that isn't made for a time. */
  expiresAtMs: Schema.optionalKey(PositiveInt),
  /** T3 would let it run on while it is in use, but for this. It ends at `expiresAtMs`. */
  cannotExtend: Schema.optionalKey(ComputeStartProblem),
  holds: Schema.optionalKey(Schema.Array(ComputeHold)),
  /** Why the sandbox is `stopped`: its time was over, T3 or a person stopped it, or T3 can't tell. */
  ended: Schema.optionalKey(
    Schema.Struct({
      reason: Schema.Literals(["time", "idle", "settled", "stopped", "gone"]),
      atMs: Schema.optionalKey(NonNegativeInt),
      /**
       * `gone`, and so was the one before it less than an hour earlier. For an hour, only a
       * person's message makes the next one.
       */
      again: Schema.optionalKey(Schema.Literal(true)),
      /** T3 gave it up because it had not answered since then. It may still run. */
      silentSinceMs: Schema.optionalKey(NonNegativeInt),
    }),
  ),
  /** The sandbox ended, and the thread's next message makes a new one by itself. */
  continues: Schema.optionalKey(Schema.Boolean),
  /**
   * It doesn't answer, and the thread goes on in another one by itself if that lasts. False if it
   * would, but has no start for that now. Absent where a person decides.
   */
  continuesIfSilent: Schema.optionalKey(Schema.Boolean),
  /** Beside it: that would be the second in a row, as in `ended.again`, so it takes a person. */
  againIfSilent: Schema.optionalKey(Schema.Literal(true)),
  /** Where that one is made. */
  next: Schema.optionalKey(ComputeStartChoice),
  /** It would, but for this. A message sent now gives the failed start. */
  cannotContinue: Schema.optionalKey(ComputeStartProblem),
  /** Beside `next` or `cannotContinue`: where else it could go on, once a person chooses it. */
  otherChoices: Schema.optionalKey(Schema.Array(ComputeStartChoice)),
  /**
   * Not everything is saved: files may have changed after `savedAtMs`, or since the start where
   * nothing was, or the snapshot had no room for some branches or stashes, or has `leftOut`.
   */
  changedSinceSave: Schema.optionalKey(Schema.Literal(true)),
  /** T3 may not make a sandbox without asking, so one that switches can't go back by itself. */
  oneWay: Schema.optionalKey(Schema.Literal(true)),
  /** The other threads in the same sandbox. */
  sharedWith: Schema.optionalKey(Schema.Array(ThreadId)),
}).check(
  Schema.makeFilter(
    ({ threadId, revision, binding }) =>
      binding === null || (binding.threadId === threadId && binding.revision === revision),
    { expected: "the binding owner and revision" },
  ),
);
export type ComputeBindingStatus = typeof ComputeBindingStatus.Type;

/** What a project names for its own commands, under the root it is in. */
export const ComputeProjectTools = Schema.Struct({
  root: ComputePath,
  node: Schema.optionalKey(Schema.Struct({ version: Schema.String, file: Schema.String })),
  packageManager: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, version: Schema.String }),
  ),
  vitePlus: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeProjectTools = typeof ComputeProjectTools.Type;

export const ComputeSessionContext = Schema.Struct({
  binding: ComputeBinding,
  /** What the thread may do now, at the revisions a run is admitted with. */
  grants: Schema.Array(
    Schema.Struct({
      grantId: ComputeGrantId,
      revision: PositiveInt,
      scope: ComputeGrantScope,
    }),
  ),
  instructions: Schema.String.check(Schema.isMaxLength(262144)),
  skillIndex: Schema.String.check(Schema.isMaxLength(262144)),
  /** Whose uncommitted changes the sandbox started with, if any. */
  startChanges: Schema.optionalKey(Schema.Literals(["parent", "run", "machine"])),
  /** Those of the machine that stayed there. */
  stayed: Schema.optionalKey(ComputeLeftOut),
  /** The folder beside the project whose files come along to the thread's next sandbox. */
  keepFolder: Schema.optionalKey(Schema.String),
  /** Its jobs may use Docker. */
  docker: Schema.optionalKey(Schema.Literal(true)),
  unshared: ComputeSandboxTarget.fields.unshared,
  /** What the user calls the sandbox and the machine that runs it. */
  sandboxName: Schema.optionalKey(Id),
  hostName: Schema.optionalKey(Id),
  /** Those the thread may use now, and those it may ask for. */
  machines: Schema.optionalKey(Schema.Array(ComputeMachine)),
  /** It goes to one of them without asking. */
  maySwitch: Schema.optionalKey(Schema.Literal(true)),
  /** The thread's mode lets it ask only to put files on them. */
  machinesForDeploy: Schema.optionalKey(Schema.Boolean),
  /** The Node the sandbox came with, and what the projects in it ask for. */
  tools: Schema.optionalKey(
    Schema.Struct({ node: Schema.String, projects: Schema.Array(ComputeProjectTools) }),
  ),
  /** Agent settings of the project that T3 kept out of the sandbox since the thread's last run. */
  agentFilesLeft: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Set until the thread's first run in the new sandbox. */
  continued: Schema.optionalKey(ComputeContinued),
  /** Jobs that were cut off since the thread's last run, which its agent may still count on. */
  endedJobs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        jobId: ComputeJobId,
        kind: ComputeJobKind,
        endedAtMs: NonNegativeInt,
      }),
    ),
  ),
  /** Set until the thread's first run after it came back from the machine. */
  cameBack: Schema.optionalKey(ComputeCameBack),
  /** A switch to the machine that failed since the thread's last run. */
  switchProblem: Schema.optionalKey(ComputeSwitchProblem),
  /** Set if it is new since the thread's last run. */
  takenBack: Schema.optionalKey(ComputeTakenBack),
  /** Those the thread's last run had not heard of. */
  leftOut: Schema.optionalKey(ComputeLeftOut),
  /** Set if it is new since the thread's last run. */
  saveProblem: Schema.optionalKey(ComputeSaveProblem),
  savedAtMs: Schema.optionalKey(NonNegativeInt),
  /** Names of the project's saved values that its commands may use. */
  savedValues: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ComputeSessionContext = typeof ComputeSessionContext.Type;

/** Why the kernel ended a job for lack of memory. What it did not say is left out. */
export const ComputeOutOfMemory = Schema.Struct({
  /** What was used up: the job's own share, that of all jobs together, or the whole sandbox. */
  limit: Schema.optionalKey(
    Schema.Struct({ of: Schema.Literals(["job", "jobs", "sandbox"]), bytes: NonNegativeInt }),
  ),
  /** The process it picked. The rest of the job ended with it. */
  process: Schema.optionalKey(Id),
});
export type ComputeOutOfMemory = typeof ComputeOutOfMemory.Type;

export const ComputeExitProof = Schema.Struct({
  kind: Schema.Literals(["exited", "terminated"]),
  confirmedAtMs: NonNegativeInt,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Id),
  outOfMemory: Schema.optionalKey(ComputeOutOfMemory),
});
export type ComputeExitProof = typeof ComputeExitProof.Type;

export const ComputeJob = Schema.Struct({
  jobId: ComputeJobId,
  threadId: ThreadId,
  target: ComputeTargetRef,
  bindingRevision: NonNegativeInt,
  workspaceId: ComputeWorkspaceId,
  holdId: Schema.NullOr(ComputeHoldId),
  operationId: ComputeOperationId,
  kind: ComputeJobKind,
  sourceSnapshotDigest: Schema.optionalKey(ComputeDigest),
  state: Schema.Literals([
    "reserved",
    "not_started",
    "dispatching",
    "running",
    "unknown",
    "cancel_requested",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  handle: Schema.NullOr(Id),
  startedAtMs: NonNegativeInt,
  expiresAtMs: PositiveInt,
  exit: Schema.NullOr(ComputeExitProof),
}).check(
  Schema.makeFilter(
    ({ state, exit, handle }) => {
      if (state === "not_started") return handle === null && exit === null;
      const finished = state === "succeeded" || state === "failed" || state === "cancelled";
      return finished === (exit !== null);
    },
    { expected: "exit evidence for a finished job" },
  ),
);
export type ComputeJob = typeof ComputeJob.Type;

export const ComputeInventoryItem = Schema.Struct({
  target: ComputeSandboxTarget,
  stale: Schema.Boolean,
  reserved: ComputeResources,
  activeJobs: NonNegativeInt,
  distinctThreads: NonNegativeInt,
  threadIds: Schema.Array(ThreadId),
  /** When the last run or job in it ended. Absent while one goes on. */
  idleSinceMs: Schema.optionalKey(NonNegativeInt),
  /** The linked machine it was made for. Its threads and their work are only known there. */
  usedBy: Schema.optionalKey(Id),
  holds: Schema.Array(ComputeHold),
});
export type ComputeInventoryItem = typeof ComputeInventoryItem.Type;

export const ComputeInventory = Schema.Struct({
  observedAtMs: NonNegativeInt,
  items: Schema.Array(ComputeInventoryItem),
  adapters: Schema.Array(ComputeAdapter),
  budget: Schema.NullOr(ComputeBudget),
  /** What counts against the quota now, a create without an answer included. */
  inUse: ComputeResources,
  /** Of the products with a price, those whose size the provider fixes. */
  sizes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        adapterId: ComputeAdapterId,
        product: Id,
        cpuMillicores: PositiveInt,
        memoryBytes: PositiveInt,
      }),
    ),
  ),
});
export type ComputeInventory = typeof ComputeInventory.Type;

/** A size a provider offers. */
export const ComputeSize = Schema.Struct({
  product: Id,
  /** Absent where a sandbox gets the size that is asked for. */
  size: Schema.optionalKey(Schema.Struct({ cpuMillicores: PositiveInt, memoryBytes: PositiveInt })),
  /** What it costs. 0 is free, and null means that the provider doesn't tell. */
  hourlyMicros: Schema.NullOr(NonNegativeInt),
  /** The account's plan doesn't have it. */
  unavailable: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeSize = typeof ComputeSize.Type;

/** What a provider says of an account. Asking creates nothing. */
export const ComputeProviderCheck = Schema.Struct({
  account: Schema.optionalKey(Id),
  /** How many more sandboxes may run there. Null where the provider has no such limit. */
  canStart: Schema.NullOr(NonNegativeInt),
  /** All starts of the plan are used. Null where the provider doesn't say until when. */
  startsAgainAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** How many starts the plan still has today, where the provider says so. */
  startsLeft: Schema.optionalKey(NonNegativeInt),
  /** What the next one costs, if the plan has none left and money paid ahead covers it. */
  extraStartMicros: Schema.optionalKey(PositiveInt),
  /** What is left of the hours the plan includes. */
  hoursLeft: Schema.NullOr(Schema.Finite),
  /** When those are used up at the pace of the last day, if that is before the plan gets new ones. */
  hoursRunOutAtMs: Schema.optionalKey(NonNegativeInt),
  /** When the plan gets new hours, if they last until then. */
  hoursRenewAtMs: Schema.optionalKey(NonNegativeInt),
  sizes: Schema.Array(ComputeSize),
});
export type ComputeProviderCheck = typeof ComputeProviderCheck.Type;

export const ComputeProviderState = Schema.Literals([
  "ready",
  "signed_out",
  /** All starts of its plan are used for now. */
  "no_starts",
  "not_installed",
  "not_running",
  "needs_setting",
  "not_allowed",
  /** The link to its machine has ended. */
  "not_linked",
  /** Its machine was linked again after that, which an administrator has to confirm. */
  "new_link",
  "no_answer",
  // An app that doesn't know a later state still shows the provider.
]).pipe(Schema.catchDecoding(() => Effect.succeedSome("no_answer" as const)));
export type ComputeProviderState = typeof ComputeProviderState.Type;

/** What a linked machine lends: no accounts, and no limits but the ones it answers with. */
export const ComputeLentProviders = Schema.Struct({
  /** Names this link to the machine's administrator, who allows it. */
  link: Id,
  allowed: Schema.Boolean,
  /** None until it is allowed. */
  providers: Schema.Array(
    Schema.Struct({
      provider: ComputeProvider,
      name: Id,
      enabled: Schema.Boolean,
      state: ComputeProviderState,
      /** Of its cheapest size. */
      hourlyMicros: NonNegativeInt,
      /** How many more sandboxes fit. */
      room: NonNegativeInt,
      /** It runs on that machine itself, which has little to do. */
      idle: Schema.Boolean,
    }),
  ),
});
export type ComputeLentProviders = typeof ComputeLentProviders.Type;

export const ComputeProviderEntry = Schema.Struct({
  adapterId: ComputeAdapterId,
  /** The machine that runs it: the server's own, or a linked one. */
  environmentId: EnvironmentId,
  provider: ComputeProvider,
  name: Id,
  /** Off: nothing new there. What runs goes on. */
  enabled: Schema.Boolean,
  state: ComputeProviderState,
  /** `no_starts`, if the provider says when there are some again. */
  startsAgainAtMs: Schema.optionalKey(NonNegativeInt),
  /** `needs_setting`: what to run on the server's machine. */
  command: Schema.optionalKey(Id),
  running: NonNegativeInt,
  /** Of a linked machine that answers. */
  lent: Schema.optionalKey(ComputeLentProviders),
  /** How many of those are past their time. */
  overdue: Schema.optionalKey(PositiveInt),
  /** Only for administrators. */
  setup: Schema.optionalKey(
    Schema.Struct({
      revision: PositiveInt,
      account: Schema.optionalKey(ComputeAccount),
      /** Null while the provider doesn't answer. */
      check: Schema.NullOr(ComputeProviderCheck),
      /** The sizes that are on, with the price that counts. */
      sizes: Schema.Array(Schema.Struct({ product: Id, hourlyMicros: NonNegativeInt })),
      createWithoutAsking: Schema.Boolean,
      capMicros: Schema.optionalKey(NonNegativeInt),
      usedMicros: NonNegativeInt,
      /** A linked machine counts what was spent. */
      movedAway: Schema.optionalKey(Schema.Literal(true)),
      /** Its own limit starts again every month on this day, and next at `renewsAtMs`. */
      monthlyFromMs: Schema.optionalKey(NonNegativeInt),
      renewsAtMs: Schema.optionalKey(PositiveInt),
      /** Absent where the provider has none that T3 can pay for. `limits` is null while they are off. */
      extraStarts: Schema.optionalKey(
        Schema.Struct({
          limits: Schema.NullOr(ComputeExtraStartLimits),
          /** Spent this month. */
          usedMicros: NonNegativeInt,
        }),
      ),
    }),
  ),
});
export type ComputeProviderEntry = typeof ComputeProviderEntry.Type;

/** A kind that can be added, or why not. */
export const ComputeProviderKind = Schema.Struct({
  provider: ComputeProvider,
  /** `added`: it exists once per machine. */
  problem: Schema.optionalKey(Schema.Literals(["not_installed", "added"])),
  /** Whether it has accounts of its own, so that a key can be given. */
  accounts: Schema.Boolean,
  /** The account its client on the server's machine is signed in to. Absent: none, or in use. */
  machineAccount: Schema.optionalKey(Id),
  sizes: Schema.Array(ComputeSize),
});
export type ComputeProviderKind = typeof ComputeProviderKind.Type;

/** Getting Docker Sandboxes ready on the server's machine, up to where only a person can go on. */
export const ComputeSetupState = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("running"),
    step: Schema.Literals(["checking", "installing", "allowing", "signing_in", "turning_on"]),
    /** Docker's page for this sign-in, which any browser can open, and the code it shows. */
    signIn: Schema.optionalKey(
      Schema.Struct({ url: Schema.String, code: Schema.optionalKey(Schema.String) }),
    ),
    /** A person cancelled it, and a step that can't be cut short still ends. */
    stopping: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("needs"),
    need: Schema.Literals([
      /** Docker doesn't support this system. */
      "system",
      /**
       * `command` needs an administrator's password. With `file`, that is a source of Docker's
       * packages which may not have this one.
       */
      "password",
      /** Installations that something else left unfinished, which `command` ends. */
      "packages",
      /** The source of Docker's packages in `file` doesn't have this one, or is turned off. */
      "source",
      "homebrew",
      "winget",
      /** The machine has no virtualization, or it is off. */
      "virtualization",
      /** The same on Windows, where `command` turns it on. */
      "hypervisor",
      /** The right to run virtual machines only counts after a new login. */
      "new_login",
      /** The sign-in ran out or was refused. */
      "sign_in",
    ]),
    command: Schema.optionalKey(Schema.String),
    file: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("failed"),
    step: Schema.Literals(["checking", "installing", "signing_in", "turning_on"]),
    /** The last thing the program that failed said. */
    detail: Schema.optionalKey(Schema.String),
    failure: Schema.optionalKey(ComputeFailure),
  }),
]);
export type ComputeSetupState = typeof ComputeSetupState.Type;

export const ComputeSetup = Schema.Struct({
  /** What Docker tells people to install it with there. Null where Docker doesn't support it. */
  installer: Schema.NullOr(Schema.Literals(["apt", "homebrew", "winget"])).pipe(
    Schema.catchDecoding(() => Effect.succeedSome(null)),
  ),
  /** Null while nobody asked for it. */
  state: Schema.NullOr(ComputeSetupState).pipe(
    // An app that doesn't know a later state still shows the page.
    Schema.catchDecoding(() => Effect.succeedSome(null)),
  ),
});
export type ComputeSetup = typeof ComputeSetup.Type;

export const ComputeProviders = Schema.Struct({
  observedAtMs: NonNegativeInt,
  strategy: ComputeStrategy,
  /** In the order to use them. */
  providers: Schema.Array(ComputeProviderEntry),
  /** Only for administrators. */
  setup: Schema.optionalKey(
    Schema.Struct({
      /** Null until the first provider is added. */
      budget: Schema.NullOr(ComputeBudget),
      inUse: ComputeResources,
      kinds: Schema.Array(ComputeProviderKind),
      /** Absent on servers that can't set up Docker Sandboxes. */
      docker: Schema.optionalKey(ComputeSetup),
      /** What removed providers spent that still counts here, and that a linked machine can count. */
      removed: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            adapterId: ComputeAdapterId,
            provider: ComputeProvider,
            name: Id,
            usedMicros: PositiveInt,
            /** The linked machine it was on. Only that one can count it. */
            environmentId: Schema.optionalKey(EnvironmentId),
          }),
        ),
      ),
      /** The linked machines, once there is something to lend, and whether they may use it. */
      links: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            link: Id,
            name: Id,
            allowed: Schema.Boolean,
            running: NonNegativeInt,
          }),
        ),
      ),
    }),
  ),
});
export type ComputeProviders = typeof ComputeProviders.Type;

/** A sandbox for whoever operates threads: nothing of prices, limits or reservations. */
export const ComputeSandboxRow = Schema.Struct({
  ...Struct.pick(ComputeInventoryItem.fields, [
    "stale",
    "activeJobs",
    "threadIds",
    "idleSinceMs",
    "usedBy",
  ]),
  target: Schema.Struct(
    Struct.pick(ComputeSandboxTarget.fields, [
      "targetId",
      "generation",
      "environmentId",
      "provider",
      "via",
      "name",
      "status",
      "lastPingAtMs",
      "sample",
    ]),
  ),
  /** Its provider takes nothing new, and it is stopped once it is quiet. */
  emptying: Schema.Boolean,
});
export type ComputeSandboxRow = typeof ComputeSandboxRow.Type;

export const ComputeSandboxes = Schema.Struct({
  observedAtMs: NonNegativeInt,
  items: Schema.Array(ComputeSandboxRow),
});
export type ComputeSandboxes = typeof ComputeSandboxes.Type;

export const ComputeEligibleTarget = Schema.Struct({
  ...ComputeSandboxTarget.fields,
  status: Schema.Literal("running"),
  channelReady: Schema.Literal(true),
  sample: ComputeSample,
  lastPingAtMs: NonNegativeInt,
  cost: ComputeReuseQuote,
});
export type ComputeEligibleTarget = typeof ComputeEligibleTarget.Type;

export const ComputeEligibility = Schema.Struct({
  target: ComputeEligibleTarget,
  /** The folders a binding to this target would get. */
  roots: ComputeRoots,
  available: ComputeResources,
  reserved: ComputeResources,
  activeJobs: NonNegativeInt,
  distinctThreads: NonNegativeInt,
  operations: Schema.Array(ComputeSandboxPermission),
  /** T3 made it for another thread. It is used as it is, files included, and needs no reservation. */
  shared: Schema.optionalKey(Schema.Literal(true)),
});
export type ComputeEligibility = typeof ComputeEligibility.Type;
