import {
  COMPUTE_MACHINE,
  ComputeWorkspaceId,
  computeReuseIsIncluded,
  type ComputeBinding,
  type ComputeHoldId,
  type ComputeOperationId,
  type ComputeSandboxPermission,
  type ComputeTargetRef,
  type ComputeWorkspace,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { ownedHold } from "./Accounting.ts";
import type { ComputeActor, ComputeAuthority, ComputeWorkspaceAccess } from "./ComputePorts.ts";
import {
  commandRoot,
  failure,
  fingerprint,
  lineage,
  openThread,
  operationId,
  publicResult,
  readBinding,
  sameTarget,
  sandboxScope,
  type Store,
} from "./Core.ts";
import { hasEnded } from "./Placement.ts";
import { authorizeOperation } from "./Policy.ts";
import { channel, liveTarget, type ControllerPorts } from "./Routing.ts";
import { hideSavedValues } from "./SavedValues.ts";

export const verifyAccess = Effect.fn("ComputeController.verifyAccess")(function* (
  ports: ControllerPorts,
  authority: ComputeAuthority,
  target: ComputeTargetRef,
  holdId?: ComputeHoldId,
) {
  const { store } = ports;
  const { value } = yield* liveTarget(store, target);
  const hold = yield* ownedHold(store, authority, target, holdId);
  const now = yield* Clock.currentTimeMillis;
  if (value.cost.kind === "unknown") return yield* failure("no_capacity", "unknown_cost");
  if (!computeReuseIsIncluded(value, { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 }, 1, now)) {
    if (!hold) return yield* failure("no_capacity", "lease");
    const quote = (yield* store.operations.get(hold.value.operationId))?.value.quote;
    // The machine that lends one pays its price, and checks that itself.
    const lent = value.provider === COMPUTE_MACHINE;
    if (
      !quote ||
      quote.validUntilMs <= now ||
      value.cost.kind !== "metered" ||
      (!lent &&
        (quote.source !== "budget" ||
          quote.hourlyMicros < value.cost.hourlyMicros ||
          value.cost.validUntilMs < hold.value.expiresAtMs))
    )
      return yield* failure("budget_exceeded", "rate");
  }
  return { target: value, hold };
}, publicResult);

/**
 * Whether another thread works in one of these folders, as a fork does that stayed behind. Threads
 * that share one workspace share its folder.
 */
export const isTaken = Effect.fn("ComputeController.isTaken")(function* (
  store: Store,
  threadId: ThreadId,
  target: ComputeTargetRef,
  roots: readonly string[],
) {
  const own = (yield* readBinding(store, threadId)).status.binding?.workspaceId;
  return (yield* store.bindings.forTarget(target.targetId)).some(
    ({ value: { binding } }) =>
      binding !== null &&
      binding.state !== "blocked" &&
      binding.threadId !== threadId &&
      binding.workspaceId !== own &&
      sameTarget(binding.target, target) &&
      binding.roots.some((root) => roots.includes(root)),
  );
});

/**
 * Whether a thread that does no task for this one works in its sandbox, as a fork in the same folder
 * or a job sent there does too. It runs commands as the same account, so it can read every file there.
 */
export const isAmongOthers = Effect.fn("ComputeController.isAmongOthers")(function* (
  store: Store,
  { threadId, target }: ComputeBinding,
) {
  const bound = (yield* store.bindings.forTarget(target.targetId)).flatMap(
    ({ value: { binding } }) => (binding && binding.state !== "blocked" ? [binding] : []),
  );
  const jobs = (yield* store.jobs.forTarget(target.targetId)).map(({ value }) => value);
  const others = new Set(
    [...bound, ...jobs]
      .filter((work) => sameTarget(work.target, target))
      .map((work) => work.threadId),
  );
  const families = yield* Effect.forEach(others, (other) => lineage(store, other, "fork"));
  return families.some((family) => !family.has(threadId));
});

export const checkBound = Effect.fn("ComputeController.checkBound")(function* (
  ports: ControllerPorts,
  authority: ComputeAuthority,
  revision: number,
) {
  const {
    status: { binding },
  } = yield* readBinding(ports.store, authority.threadId, revision);
  if (binding?.state !== "bound" || binding.emptiedAtMs !== undefined)
    return yield* failure("stale_binding", "workspace");
  const scope = sandboxScope(authority, binding.target, "bind");
  if (!scope || !binding.roots.every((root) => scope.roots.includes(root)))
    return yield* failure("denied", "grant");
  return binding;
}, publicResult);

/** Whether the thread's files in its sandbox are gone for good. Then nothing newer is left behind. */
export const isGone = Effect.fn("ComputeController.isGone")(function* (
  store: ControllerPorts["store"],
  { target }: Pick<ComputeBinding, "target">,
) {
  const row = yield* store.targets.get(target.targetId);
  return !row || hasEnded(row.value, target, yield* Clock.currentTimeMillis);
});

/** Hides the project's saved values from an agent. A person sees everything as it is. */
export const hidesFrom = Effect.fn("ComputeController.hidesFrom")(function* (
  { workspaces }: Pick<ControllerPorts, "workspaces">,
  actor: ComputeActor,
  threadId: ThreadId,
) {
  return hideSavedValues(actor.kind === "thread" ? yield* workspaces.savedValues(threadId) : []);
});

export const workspaceId = () => ComputeWorkspaceId.make(operationId());

/** Runs after each answer of a worker, so that a slow copy isn't taken for a stuck one. */
export const CopyMoved = Context.Reference<Effect.Effect<void>>("t3/compute/CopyMoved", {
  defaultValue: () => Effect.void,
});

type WorkspaceCommand = Parameters<ComputeWorkspaceAccess["request"]>[0];

export function workspaceAccess(
  ports: ControllerPorts,
  actor: ComputeActor,
  authority: ComputeAuthority,
  binding: Pick<ComputeBinding, "threadId" | "workspaceId" | "target" | "roots" | "revision">,
  permission: ComputeSandboxPermission,
): ComputeWorkspaceAccess {
  const { threadId, workspaceId, target, roots, revision } = binding;
  const skills = sandboxScope(authority, target, "skills");
  const source = skills?.skills ?? null;
  const covers = (allowed: readonly string[]) =>
    roots.every(
      (root) =>
        allowed.includes(root) || allowed.some((own) => commandRoot(own, workspaceId) === root),
    );
  const admit = Effect.fnUntraced(function* (command: WorkspaceCommand, id: ComputeOperationId) {
    const connection = yield* channel(ports, authority, target, id);
    const live = yield* ports.policy.resolve(actor, threadId);
    const scope = sandboxScope(live, target, permission);
    if (!scope || !covers(scope.roots)) return yield* failure("denied", "grant");
    // Settling a thread ends its work, not the saving of it or a look at it.
    if (permission !== "capture" && permission !== "read") yield* openThread(ports.store, threadId);
    const { status } = yield* readBinding(ports.store, threadId, revision);
    // What its job left elsewhere is saved also once the thread itself works on the machine, and what
    // a failed start left is deleted for a thread that works nowhere yet. From the machine a person's
    // command can go to a sandbox too.
    if (
      !status.binding &&
      permission !== "capture" &&
      permission !== "offload" &&
      command.kind !== "empty"
    )
      return yield* failure("stale_binding", "workspace");
    if (
      command.kind === "installSkills" &&
      (!source ||
        fingerprint(sandboxScope(live, target, "skills")?.skills ?? null) !== fingerprint(source))
    )
      return yield* failure("denied", "skill_bundle");
    if (command.kind === "dispatch") {
      const allowed = yield* authorizeOperation(live, target, command.operation);
      if (allowed.raw || !covers(allowed.roots)) return yield* failure("denied", "roots");
    }
    yield* verifyAccess(ports, live, target);
    return { connection, atMs: yield* Clock.currentTimeMillis };
  });
  // A copy can be a thousand requests, and to check each took as long as sending them. Publishing
  // what was copied checks again.
  let admitted: Effect.Success<ReturnType<typeof admit>> | null = null;
  return {
    threadId,
    workspaceId,
    target,
    roots,
    policyRevision: authority.policyRevision,
    skills: source,
    request: Effect.fn("ComputeWorkspaceAccess.request")(function* (command: WorkspaceCommand) {
      const id = operationId();
      const copies = command.kind === "stageBlob" || command.kind === "fetchBlob";
      if (!copies || !admitted || (yield* Clock.currentTimeMillis) - admitted.atMs >= 1000)
        admitted = yield* admit(command, id);
      const answer = yield* admitted.connection.request({
        version: 1,
        operationId: id,
        target,
        command,
        context: {
          threadId,
          bindingRevision: revision,
          workspaceId,
          roots,
          policyRevision: authority.policyRevision,
        },
      });
      yield* yield* CopyMoved;
      return answer;
    }, publicResult),
  };
}

export function matchesWorkspace(binding: ComputeBinding, workspace: ComputeWorkspace) {
  return (
    binding.workspaceId === workspace.workspaceId &&
    sameTarget(binding.target, workspace.target) &&
    fingerprint(binding.roots) === fingerprint(workspace.roots)
  );
}
