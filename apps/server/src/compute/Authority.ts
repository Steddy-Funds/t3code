import {
  ComputeGrantId,
  isRuntimeModeAbove,
  type ComputeDelegation,
  type ComputeGrant,
  type ComputeSandboxPermission,
  type ComputeTargetRef,
  type OrchestrationV2AppThread,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import {
  failure,
  fingerprint,
  isShared,
  mayRunInSandbox,
  ownGrants,
  publicResult,
  sameTarget,
  sharedGrantId,
  type Store,
} from "./Core.ts";
import { takesNew } from "./Routing.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";

export type ReadThreads = Pick<ProjectionStoreV2["Service"], "findThread">;

export const readThread = Effect.fn("ComputePolicy.readThread")(function* (
  threads: ReadThreads,
  threadId: ThreadId,
) {
  const thread = yield* threads
    .findThread(threadId)
    .pipe(Effect.mapError(() => failure("unavailable", "storage")));
  if (!thread || thread.deletedAt !== null) return yield* failure("not_found", "permission");
  return thread;
});

type ReadRuns = Pick<ProjectionStoreV2["Service"], "getThreadRecords">;

export const inTurn = (threads: ReadRuns, threadId: ThreadId) =>
  threads
    .getThreadRecords(threadId, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
    })
    .pipe(
      Effect.map(({ runs }) => runs.length > 0),
      Effect.mapError(() => failure("unavailable", "storage")),
    );

/** The titles of the threads that this one started and that are in a turn in the files it has. */
export const childrenAtWork = Effect.fn("ComputePolicy.childrenAtWork")(function* (
  store: Store,
  threads: ReadThreads & ReadRuns,
  threadId: ThreadId,
) {
  const workspaceOf = (id: ThreadId) =>
    Effect.map(store.bindings.get(id), (row) => row?.value.binding?.workspaceId);
  const { projectId, worktreePath } = yield* readThread(threads, threadId);
  const workspaceId = yield* workspaceOf(threadId);
  const titles: string[] = [];
  for (const { value } of yield* store.delegations.below(threadId)) {
    if ((yield* workspaceOf(value.threadId)) !== workspaceId) continue;
    if (!(yield* inTurn(threads, value.threadId))) continue;
    const child = yield* threads
      .findThread(value.threadId)
      .pipe(Effect.mapError(() => failure("unavailable", "storage")));
    if (!child || child.deletedAt !== null) continue;
    if (workspaceId || (child.projectId === projectId && child.worktreePath === worktreePath))
      titles.push(child.title);
  }
  return titles;
}, publicResult);

/** Another thread in a turn on this machine in `folder`. `own` if this one started it. */
export const atWorkIn = Effect.fn("ComputePolicy.atWorkIn")(function* (
  store: Store,
  threads: ReadThreads & ReadRuns & Pick<ProjectionStoreV2["Service"], "getThreadWorktreePaths">,
  threadId: ThreadId,
  folder: string,
) {
  const all = yield* threads
    .getThreadWorktreePaths()
    .pipe(Effect.mapError(() => failure("unavailable", "storage")));
  for (const { threadId: id, worktreePath } of all) {
    if (id === threadId || worktreePath !== folder) continue;
    if ((yield* store.bindings.get(id))?.value.binding) continue;
    if (!(yield* inTurn(threads, id))) continue;
    const { title } = yield* readThread(threads, id);
    const started = yield* store.delegations.below(threadId);
    return { threadId: id, title, own: started.some(({ value }) => value.threadId === id) };
  }
  return null;
}, publicResult);

/** No guest, workflow or other server answers for it. */
const isLocal = (thread: OrchestrationV2AppThread) =>
  !thread.linkOrigin && !thread.delegatedFrom && !thread.workflowRun && !thread.guestShare;

const isForeign = (thread: OrchestrationV2AppThread) =>
  Boolean(thread.linkOrigin || thread.delegatedFrom || thread.guestShare);

/** A top-level thread of this server that is not a fork, whoever started it. */
export const ownPrimary = (thread: OrchestrationV2AppThread) =>
  thread.lineage.parentThreadId === null &&
  thread.lineage.rootThreadId === thread.id &&
  !thread.forkedFrom &&
  isLocal(thread);

/** What the budget lets every own thread create. Never stored, so switching it off ends it. */
const createWithoutAsking = Effect.fn("ComputePolicy.createWithoutAsking")(function* (
  store: Store,
  threadId: ThreadId,
  now: number,
) {
  const policy = (yield* store.budget.get(1))?.value.policy;
  const grants: ComputeGrant[] = [];
  if (!policy || now < policy.startsAtMs || now >= policy.endsAtMs) return grants;
  for (const adapterId of policy.createWithoutAsking ?? []) {
    const adapter = (yield* store.adapters.get(adapterId))?.value;
    const products = policy.rates.filter((r) => r.adapterId === adapterId).map((r) => r.product);
    if (!adapter || !takesNew(adapter) || !products.length) continue;
    grants.push({
      grantId: ComputeGrantId.make(`setting:${adapterId}`),
      threadId,
      issuer: "setting",
      revision: 1,
      scope: { kind: "create", adapterId, products },
      expiresAtMs: policy.endsAtMs,
      revokedAtMs: null,
    });
  }
  return grants;
});

/** To stop or reserve a shared sandbox stays with the thread that has it. */
const KEPT = new Set<ComputeSandboxPermission>(["lease", "stop"]);

/**
 * The running sandboxes the setting made for other threads. This thread gets a folder of its own
 * there, beside the first thread's. A fork that works in its source's folder stays in that one.
 */
const sharedGrants = Effect.fn("ComputePolicy.sharedGrants")(function* (
  store: Store,
  threadId: ThreadId,
  now: number,
) {
  const binding = (yield* store.bindings.get(threadId))?.value.binding;
  const bound = binding?.state === "blocked" ? null : binding;
  // With Docker a job becomes root there, and could read or change another thread's work.
  const closed = (yield* store.targets.all()).flatMap(({ value }) => (value.docker ? [value] : []));
  return (yield* store.grants.bySetting(now)).flatMap(({ value }): ComputeGrant[] => {
    const { scope, revokedAtMs } = value;
    if (scope.kind !== "sandbox" || revokedAtMs !== null || value.threadId === threadId) return [];
    if (closed.some((target) => sameTarget(target, scope.target))) return [];
    const operations = scope.operations.filter((op) => !KEPT.has(op));
    const grantId = sharedGrantId(value.grantId);
    const own = fingerprint(threadId).slice(0, 8);
    const roots =
      bound && sameTarget(bound.target, scope.target)
        ? bound.roots
        : scope.roots.map((root) => `${root}-${own}`);
    return [{ ...value, threadId, grantId, scope: { ...scope, operations, roots } }];
  });
});

const narrower = (current: RuntimeMode, ceiling: RuntimeMode | undefined): RuntimeMode =>
  ceiling && isRuntimeModeAbove(current, ceiling) ? ceiling : current;

/** Whether a thread may also use what it was given outside its own sandbox. */
export const isFull = ({
  runtimeMode,
  interactionMode,
}: Pick<ComputeAuthority, "runtimeMode" | "interactionMode">) =>
  runtimeMode === "full-access" && interactionMode === "default";

/** Modes in which an agent changes files by itself. A person can let it deploy in them too. */
export const mayEdit = (mode: RuntimeMode, interaction: ProviderInteractionMode) =>
  interaction === "default" && mode !== "approval-required";

function scopeGrants(
  all: readonly ComputeGrant[],
  mode: RuntimeMode,
  interaction: ProviderInteractionMode,
  threadId: ThreadId,
  worksIn: ComputeTargetRef | null | undefined,
): ComputeGrant[] {
  if (isFull({ runtimeMode: mode, interactionMode: interaction })) return [...all];
  // One that works in a sandbox leaves those of the threads above it alone.
  const grants = all.filter(
    (grant) =>
      !worksIn ||
      grant.scope.kind !== "sandbox" ||
      grant.threadId === threadId ||
      sameTarget(grant.scope.target, worksIn),
  );
  if (mayRunInSandbox({ runtimeMode: mode, interactionMode: interaction }))
    return ownGrants(grants, worksIn).filter(
      ({ scope }) => scope.kind !== "raw" || scope.deploy !== undefined,
    );
  const allowed = new Set<ComputeSandboxPermission>(["bind", "read", "skills"]);
  const edits = mayEdit(mode, interaction);
  if (edits) {
    allowed.add("write");
    allowed.add("capture");
  }
  return grants.flatMap((grant): ComputeGrant[] => {
    if (grant.scope.kind === "raw") return grant.scope.deploy && edits ? [grant] : [];
    if (grant.scope.kind !== "sandbox" || isShared(grant)) return [];
    const operations = grant.scope.operations.filter((op) => allowed.has(op));
    return operations.length ? [{ ...grant, scope: { ...grant.scope, operations } }] : [];
  });
}

export function localParent(thread: OrchestrationV2AppThread) {
  return (
    thread.lineage.parentThreadId ??
    (thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : null)
  );
}

export const effectiveAuthority = Effect.fn("ComputePolicy.effectiveAuthority")(function* (
  store: Store,
  threads: ReadThreads,
  actor: ComputeActor,
  threadId: ThreadId,
  runtimeCeiling?: RuntimeMode,
) {
  if (actor.kind !== "client" && actor.threadId !== threadId)
    return yield* failure("denied", "permission");
  const now = yield* Clock.currentTimeMillis;
  const chain: Array<{ thread: OrchestrationV2AppThread; edge: ComputeDelegation | null }> = [];
  const seen = new Set<ThreadId>();
  let missing = false;
  let id: ThreadId | null = threadId;
  while (id !== null) {
    if (seen.has(id)) return yield* failure("denied", "policy");
    seen.add(id);
    const thread: OrchestrationV2AppThread | null = yield* readThread(threads, id).pipe(
      Effect.catchIf(
        // A deleted ancestor passes nothing on. The edge below it still limits the modes.
        ({ code }) => code === "not_found" && id !== threadId,
        () => Effect.succeed(null),
      ),
    );
    if (thread === null) {
      missing = true;
      break;
    }
    const edge: ComputeDelegation | null = (yield* store.delegations.get(id))?.value ?? null;
    if (edge && localParent(thread) !== edge.parentThreadId)
      return yield* failure("denied", "policy");
    chain.push({ thread, edge });
    id = edge?.parentThreadId ?? null;
  }
  let runtimeMode: RuntimeMode = runtimeCeiling ?? "full-access";
  let interactionMode: ProviderInteractionMode = "default";
  let grants: ComputeGrant[] = [];
  const worksIn = (yield* store.bindings.get(threadId))?.value.binding?.target;
  // Machine rights need a server on which full access is allowed, whatever the thread's mode is.
  const capped = runtimeCeiling !== undefined && runtimeCeiling !== "full-access";
  const inMode = (all: readonly ComputeGrant[]) =>
    actor.kind === "t3"
      ? [...all]
      : scopeGrants(all, runtimeMode, interactionMode, threadId, worksIn);
  // Whether the thread above is one of the user's own. A fork of such a thread is one too.
  let own = true;
  for (const { thread, edge } of chain.reverse()) {
    if (edge) {
      const inherited = new Set(edge.inheritedGrantIds);
      // A person gave the right to deploy to the one thread that asked.
      grants = grants.filter(
        ({ grantId, scope }) =>
          inherited.has(grantId) && !(scope.kind === "raw" && scope.deploy !== undefined),
      );
      runtimeMode = narrower(runtimeMode, edge.runtimeMode);
      if (edge.interactionMode === "plan") interactionMode = "plan";
    }
    runtimeMode = narrower(runtimeMode, thread.runtimeMode);
    if (thread.interactionMode === "plan") interactionMode = "plan";
    const direct = (yield* store.grants.forThread(thread.id)).flatMap(({ value: grant }) =>
      grant.revokedAtMs !== null ||
      grant.expiresAtMs <= now ||
      (grant.scope.kind === "raw" && (capped || !ownPrimary(thread) || edge))
        ? []
        : [grant],
    );
    own = edge ? own && edge.fork === true && isLocal(thread) : ownPrimary(thread);
    if (own) {
      // Only the right to create ends with the setting. A sandbox made by it stays usable.
      grants = grants.filter(
        (grant) =>
          !isShared(grant) && (grant.issuer !== "setting" || grant.scope.kind !== "create"),
      );
      // The first right to a sandbox names the folder, so its own come before the inherited ones.
      grants.unshift(...(yield* sharedGrants(store, thread.id, now)));
      grants.push(...(yield* createWithoutAsking(store, thread.id, now)));
    }
    grants.unshift(...direct);
    grants = inMode(grants);
  }
  if (actor.kind === "thread" && actor.modeLimit) {
    runtimeMode = narrower(runtimeMode, actor.modeLimit.runtimeMode);
    if (actor.modeLimit.interactionMode === "plan") interactionMode = "plan";
  }
  if (actor.kind === "t3") {
    runtimeMode = "full-access";
    interactionMode = "default";
  }
  grants = inMode(grants);
  const namespace = fingerprint(
    actor.kind === "client"
      ? ["client", actor.sessionId]
      : actor.kind === "scheduled"
        ? ["schedule", threadId, actor.taskId]
        : ["thread", threadId],
  );
  // The sandboxes of other threads come and go, which changes nothing for this thread's own work.
  const lasting = ownGrants(grants, null);
  const revision = fingerprint([
    runtimeMode,
    interactionMode,
    lasting.map((g) => [g.grantId, g.revision]).sort(),
  ]);
  return {
    threadId,
    namespace,
    runtimeMode,
    interactionMode,
    grants,
    own,
    // Nobody can say any more whom a missing one worked for.
    orphaned: missing,
    foreign: missing || chain.some(({ thread }) => isForeign(thread)),
    policyRevision: Number.parseInt(revision.slice(0, 12), 16) + 1,
  } satisfies ComputeAuthority;
}, publicResult);

export function delegation(
  parent: Pick<ComputeAuthority, "threadId" | "runtimeMode" | "interactionMode" | "grants">,
  child: OrchestrationV2AppThread,
  nowMs: number,
): ComputeDelegation {
  const runtimeMode = narrower(child.runtimeMode, parent.runtimeMode);
  const interactionMode = parent.interactionMode === "plan" ? "plan" : child.interactionMode;
  return {
    threadId: child.id,
    parentThreadId: parent.threadId,
    runtimeMode,
    interactionMode,
    inheritedGrantIds: parent.grants.map(({ grantId }) => grantId),
    ...(child.lineage.relationshipToParent === "fork" && !child.lineage.sideChat && { fork: true }),
    createdAtMs: nowMs,
  };
}
