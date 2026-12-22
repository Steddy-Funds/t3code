import {
  ComputeFailure,
  type ComputeOffloadInput,
  type ComputeProcessOperation,
  type ComputeStartProblem,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeOffloadResult } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { failure, newReceipt, operationId, publicResult, ref, sandboxScope } from "./Core.ts";
import { canRetryOffload, type dispatches } from "./Dispatch.ts";
import { authorizeOperation } from "./Policy.ts";
import type { ControllerPorts } from "./Routing.ts";
import { secondOf, type Arrivals, type sharing } from "./Sharing.ts";
import type { snapshots } from "./Snapshots.ts";
import type { starts } from "./Start.ts";
import { checkBound } from "./WorkspaceAccess.ts";

/** Why there is no other sandbox for a job, as the tools say it. */
function noSandbox({
  reason,
  quota,
  startsAgainAtMs,
  startsKept,
  extraStart,
}: ComputeStartProblem) {
  switch (reason) {
    case "no_room":
      return new ComputeFailure({
        code: "budget_exceeded",
        reason: "quota",
        ...(quota && { quota }),
      });
    case "spending_cap":
      return failure("budget_exceeded", "cap");
    case "limits_ended":
      return failure("budget_exceeded", "expired");
    case "signed_out":
      return failure("unavailable", "signed_out");
    case "no_starts":
      return new ComputeFailure({
        code: "busy",
        reason: "rate",
        ...(startsAgainAtMs !== undefined && { startsAgainAtMs }),
        ...(startsKept && { startsKept }),
        ...(extraStart && { extraStart }),
      });
    case "needs_setting":
      return failure("denied", "provider");
    case "not_running":
    case "no_answer":
      return failure("unavailable", "channel");
    default:
      return failure("no_capacity", "quota");
  }
}

/** The agent names a folder of its own sandbox, which can have another path in the other one. */
function movedInto<A extends ComputeProcessOperation>(
  operation: A,
  from: readonly string[],
  to: readonly string[],
): A {
  const { cwd } = operation;
  const at = from.findIndex((root) => cwd === root || cwd.startsWith(`${root}/`));
  const root = to[at];
  return root === undefined ? operation : { ...operation, cwd: root + cwd.slice(from[at]!.length) };
}

/**
 * Sends a job to the thread's second sandbox: the one its last job went to, while that has room, or
 * else one that runs, or a new one. The thread goes on where it is.
 */
export function offloads(
  ports: ControllerPorts,
  { dispatch }: ReturnType<typeof dispatches>,
  { capture }: Pick<ReturnType<typeof snapshots>, "capture">,
  { addSandbox }: Pick<ReturnType<typeof starts>, "addSandbox">,
  { staysIn, arrived }: Pick<ReturnType<typeof sharing>, "staysIn" | "arrived">,
  arrivals: Arrivals,
) {
  const { store, policy } = ports;
  const locks = new Map<ThreadId, Semaphore.Semaphore>();
  const pick = Effect.fn("ComputeOffload.pick")(function* (
    actor: ComputeActor,
    { threadId, bindingRevision }: ComputeOffloadInput,
  ) {
    // Of two jobs at once, the second goes where the first is on its way to, and is told to wait.
    const going = arrivals.get(threadId);
    if (going) return going;
    const authority = yield* policy.resolve(actor, threadId);
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const second = yield* secondOf(store, threadId);
    if (second && (yield* staysIn(threadId, second))) return ref(second);
    const besides = [binding.target, ...(second ? [ref(second)] : [])];
    const rights = authority.grants.flatMap(({ scope }) =>
      scope.kind === "create" ? [scope] : [],
    );
    return yield* addSandbox(threadId, besides, rights).pipe(
      Effect.mapError(({ start }) => noSandbox(start.problem ?? { reason: "other" })),
    );
  }, publicResult);

  const offload = Effect.fn("ComputeService.offload")(function* (
    actor: ComputeActor,
    asked: ComputeOffloadInput,
  ): Effect.fn.Return<ComputeOffloadResult, ComputeFailure | ComputeStoreError> {
    const { threadId, bindingRevision, operation } = asked;
    let { target, snapshotDigest } = asked;
    if (target && snapshotDigest)
      return yield* dispatch(actor, { ...asked, target, snapshotDigest }, asked);
    if (asked.holdId && !target) return yield* failure("invalid_request", "lease");
    const authority = yield* policy.resolve(actor, threadId);
    const again = yield* newReceipt(authority.namespace, "offload", asked);
    const before = (yield* store.operations.byRequest(again))?.value;
    if (before?.target && before.snapshotDigest && !canRetryOffload(before, again))
      return yield* dispatch(
        actor,
        { ...asked, target: before.target, snapshotDigest: before.snapshotDigest },
        asked,
      );
    const binding = yield* checkBound(ports, authority, bindingRevision);
    // What the thread may not do in its own sandbox, it can't send to another.
    if (!sandboxScope(authority, binding.target, "offload"))
      return yield* failure("denied", "grant");
    if (!target) yield* authorizeOperation(authority, binding.target, operation);

    let saved: Pick<ComputeOffloadResult, "snapshot"> = {};
    if (!snapshotDigest) {
      const clientRequestId = operationId();
      const result = yield* capture(actor, { threadId, bindingRevision, clientRequestId });
      if (result.kind === "approval") return yield* failure("approval_required", "workspace");
      saved = { snapshot: result.snapshot };
      snapshotDigest = result.snapshot.digest;
    }
    const send = Effect.gen(function* () {
      const lock = locks.get(threadId) ?? Semaphore.makeUnsafe(1);
      locks.set(threadId, lock);
      const chosen = target ?? (yield* lock.withPermit(pick(actor, asked)));
      const live = yield* policy.resolve(actor, threadId);
      const scope = sandboxScope(live, chosen, "offload");
      if (!scope) return yield* failure("denied", "grant");
      const there = target ? operation : movedInto(operation, binding.roots, scope.roots);
      return yield* dispatch(
        actor,
        { ...asked, operation: there, target: chosen, snapshotDigest: snapshotDigest! },
        asked,
      );
    });
    const sent = yield* target ? send : Effect.ensuring(send, arrived(threadId));
    return { ...sent, ...saved };
  }, publicResult);

  return { offload };
}
