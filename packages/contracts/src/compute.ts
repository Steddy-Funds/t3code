import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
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
export const ComputeHoldId = Id.pipe(Schema.brand("ComputeHoldId"));
export type ComputeHoldId = typeof ComputeHoldId.Type;
export const ComputeOperationId = Id.pipe(Schema.brand("ComputeOperationId"));
export type ComputeOperationId = typeof ComputeOperationId.Type;
export const ComputeDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type ComputeDigest = typeof ComputeDigest.Type;
export const ComputePath = NonBlankString.check(Schema.isMaxLength(4096));
export const ComputeClientRequestId = Id;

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
  "unsupported_harness",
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
]);
export type ComputeFailureReason = typeof ComputeFailureReason.Type;

// Only bounded categories cross the transport. Provider errors may contain credentials or output.
export class ComputeFailure extends Schema.TaggedError<ComputeFailure>()("ComputeFailure", {
  code: ComputeFailureCode,
  reason: Schema.optionalKey(ComputeFailureReason),
  operationId: Schema.optionalKey(ComputeOperationId),
}) {
  override get message(): string {
    return this.reason === undefined ? this.code : `${this.code} (${this.reason})`;
  }
}

export const ComputeProvider = Schema.Literals(["sbx", "boat"]);
export type ComputeProvider = typeof ComputeProvider.Type;

export const ComputeAdapter = Schema.Struct({
  adapterId: ComputeAdapterId,
  environmentId: EnvironmentId,
  linkId: Schema.NullOr(Id),
  provider: ComputeProvider,
  revision: PositiveInt,
  name: Id,
  enabled: Schema.Boolean,
  capabilities: Schema.Array(Schema.Literals(["inventory", "channel", "create", "stop"])),
});
export type ComputeAdapter = typeof ComputeAdapter.Type;

export const ComputeTargetRef = Schema.Struct({
  targetId: ComputeTargetId,
  generation: PositiveInt,
});
export type ComputeTargetRef = typeof ComputeTargetRef.Type;

export const ComputeResources = Schema.Struct({
  cpuMillicores: NonNegativeInt,
  memoryBytes: NonNegativeInt,
  diskBytes: NonNegativeInt,
});
export type ComputeResources = typeof ComputeResources.Type;

export const ComputeResourceRequest = Schema.Struct({
  cpuMillicores: PositiveInt,
  memoryBytes: PositiveInt,
  diskBytes: PositiveInt,
});
export type ComputeResourceRequest = typeof ComputeResourceRequest.Type;

export const ComputeSample = Schema.Struct({
  sampledAtMs: NonNegativeInt,
  receivedAtMs: NonNegativeInt,
  total: ComputeResourceRequest,
  available: ComputeResources,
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
  /** Adapters whose priced products full-access threads may create and use without a grant. */
  createWithoutAsking: Schema.optionalKey(
    Schema.Array(ComputeAdapterId).check(Schema.isMaxLength(256)),
  ),
});
export type ComputeBudgetPolicy = typeof ComputeBudgetPolicy.Type;

export const ComputeBudget = Schema.Struct({
  policy: ComputeBudgetPolicy,
  reservedMicros: NonNegativeInt,
  committedMicros: NonNegativeInt,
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
  managed: Schema.Boolean,
  lastPingAtMs: Schema.NullOr(NonNegativeInt),
  expiresAtMs: Schema.NullOr(PositiveInt),
  sample: Schema.NullOr(ComputeSample),
  cost: ComputeReuseCost,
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
    target.managed &&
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
  ttlSeconds: PositiveInt,
  maxCostMicros: NonNegativeInt,
});

// A raw exec grant is a shell as the peer's OS user. Roots constrain only file operations.
export const ComputeRawPermission = Schema.Literals(["read", "write", "exec"]);
export type ComputeRawPermission = typeof ComputeRawPermission.Type;

export const ComputeCommit = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
);
export const ComputeSkillSource = Schema.Struct({
  repository: TrimmedNonEmptyString,
  commit: ComputeCommit,
  selection: Schema.Array(ComputePath).check(Schema.isMaxLength(4096)),
});
export type ComputeSkillSource = typeof ComputeSkillSource.Type;

export const ComputeSandboxGrant = Schema.Struct({
  kind: Schema.Literal("sandbox"),
  target: ComputeTargetRef,
  roots: ComputeRoots,
  operations: Schema.Array(ComputeSandboxPermission).check(Schema.isMinLength(1)),
  skills: Schema.optionalKey(ComputeSkillSource),
}).check(
  Schema.makeFilter(
    ({ skills, operations }) => skills === undefined || operations.includes("skills"),
    { expected: "skills permission for an approved skill source" },
  ),
);

export const ComputeCreateGrant = Schema.Struct({
  kind: Schema.Literal("create"),
  adapterId: ComputeAdapterId,
  products: Schema.Array(Id).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});

export const ComputeRawScope = Schema.Struct({
  kind: Schema.Literal("raw"),
  roots: ComputeRoots,
  operations: Schema.Array(ComputeRawPermission).check(Schema.isMinLength(1)),
});
export const ComputeRawGrant = Schema.Struct({
  ...ComputeRawScope.fields,
  target: ComputeRawTarget,
});
export type ComputeRawGrant = typeof ComputeRawGrant.Type;

export const ComputeGrantScope = Schema.Union([
  ComputeSandboxGrant,
  ComputeCreateGrant,
  ComputeRawGrant,
]);
export type ComputeGrantScope = typeof ComputeGrantScope.Type;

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

export function computeInheritedGrantIds(input: {
  readonly effectiveGrants: readonly ComputeGrant[];
  readonly parentMode: RuntimeMode;
  readonly childMode: RuntimeMode;
  readonly parentInteraction: ProviderInteractionMode;
  readonly childInteraction: ProviderInteractionMode;
  readonly nowMs: number;
}): readonly ComputeGrantId[] {
  const allowRaw =
    input.parentMode === "full-access" &&
    input.childMode === "full-access" &&
    input.parentInteraction === "default" &&
    input.childInteraction === "default";
  return input.effectiveGrants
    .filter(
      (grant) =>
        grant.revokedAtMs === null &&
        grant.expiresAtMs > input.nowMs &&
        (grant.scope.kind !== "raw" || allowRaw),
    )
    .map((grant) => grant.grantId);
}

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
  state: Schema.Literals(["preparing", "bound", "blocked", "replacing", "draining"]),
  target: ComputeTargetRef,
  provider: ComputeProvider,
  environmentId: EnvironmentId,
  workspaceId: ComputeWorkspaceId,
  roots: ComputeRoots,
  policyRevision: PositiveInt,
  snapshotDigest: Schema.NullOr(ComputeDigest),
  skillDigest: Schema.NullOr(ComputeDigest),
  failure: Schema.optionalKey(ComputeFailure),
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

// Retaining the last revision after unbind fences retries from earlier sessions.
export const ComputeBindingStatus = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
  binding: Schema.NullOr(ComputeBinding),
  /** Only `compute.binding` returns what the sandbox is doing. `stopped` also covers one that is gone. */
  connection: Schema.optionalKey(
    Schema.Literals(["ready", "connecting", "stopped", "unreachable"]),
  ),
  /** Only `compute.binding` returns when and why T3 stopped the sandbox before its deadline. */
  stoppedByT3: Schema.optionalKey(
    Schema.Struct({ reason: Schema.Literals(["idle", "settled"]), atMs: NonNegativeInt }),
  ),
  /** Only `compute.binding` returns the target's name and this thread's open reservations. */
  targetName: Schema.optionalKey(Id),
  holds: Schema.optionalKey(Schema.Array(ComputeHold)),
}).check(
  Schema.makeFilter(
    ({ threadId, revision, binding }) =>
      binding === null || (binding.threadId === threadId && binding.revision === revision),
    { expected: "the binding owner and revision" },
  ),
);
export type ComputeBindingStatus = typeof ComputeBindingStatus.Type;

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
});
export type ComputeSessionContext = typeof ComputeSessionContext.Type;

export const ComputeExitProof = Schema.Struct({
  kind: Schema.Literals(["exited", "terminated"]),
  confirmedAtMs: NonNegativeInt,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Id),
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
  kind: Schema.Literals(["exec", "test", "git", "terminal", "service"]),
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
  holds: Schema.Array(ComputeHold),
});
export type ComputeInventoryItem = typeof ComputeInventoryItem.Type;

export const ComputeInventory = Schema.Struct({
  observedAtMs: NonNegativeInt,
  items: Schema.Array(ComputeInventoryItem),
  adapters: Schema.Array(ComputeAdapter),
  budget: Schema.NullOr(ComputeBudget),
});
export type ComputeInventory = typeof ComputeInventory.Type;

export const ComputeEligibleTarget = Schema.Struct({
  ...ComputeSandboxTarget.fields,
  status: Schema.Literal("running"),
  managed: Schema.Literal(true),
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
});
export type ComputeEligibility = typeof ComputeEligibility.Type;
