import {
  ComputeFailure,
  type ComputeBinding,
  type ComputeOffloadInput,
  type ComputeProcessOperation,
  type ComputeResources,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeTargetRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import type { ComputeActor, ComputeAuthority, ComputeOffloadResult } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  isFailure,
  newReceipt,
  operationId,
  pickedProvider,
  publicResult,
  ref,
  sameTarget,
  sandboxScope,
} from "./Core.ts";
import { canRetryOffload, environmentOf, valuesFor, type dispatches } from "./Dispatch.ts";
import { withoutByUser } from "./Jobs.ts";
import { authorizeOperation } from "./Policy.ts";
import { OWN_SIZE } from "./Limits.ts";
import type { ControllerPorts } from "./Routing.ts";
import { secondOf, sizeThere, type Arrivals, type sharing } from "./Sharing.ts";
import type { snapshots } from "./Snapshots.ts";
import type { starts } from "./Start.ts";
import { checkBound } from "./WorkspaceAccess.ts";

const GIB = 1024 ** 3;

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

type Least = NonNullable<ComputeFailure["needed"]>;
/** Another size could be had where one of these is in the way. */
const BY_SIZE: ReadonlyArray<ComputeStartProblem["reason"]> = ["size", "no_room", "spending_cap"];
const noneOf = (problem: ComputeStartProblem, needed: Least) => {
  const refused = noSandbox(problem);
  const { code, reason, quota } = refused;
  return BY_SIZE.includes(problem.reason)
    ? new ComputeFailure({ code, ...(reason && { reason }), ...(quota && { quota }), needed })
    : refused;
};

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
  { addSandbox, connect }: Pick<ReturnType<typeof starts>, "addSandbox" | "connect">,
  { staysIn, arrived }: Pick<ReturnType<typeof sharing>, "staysIn" | "arrived">,
  arrivals: Arrivals,
) {
  const { store, policy } = ports;

  /** Whether the thread's next job can go to its second sandbox as well. */
  const goesOnIn = Effect.fn("ComputeOffload.goesOnIn")(function* (
    authority: ComputeAuthority,
    binding: ComputeBinding,
    second: ComputeSandboxTarget,
    needed: ComputeResources,
  ) {
    const { threadId } = binding;
    // The thread's rights and the provider picked for it can have changed since its last job.
    const scope = sandboxScope(authority, second, "offload");
    if (scope?.roots.length !== binding.roots.length) return false;
    const only = yield* pickedProvider(store, threadId);
    if (only && second.adapterId !== only) return false;
    if (!(yield* staysIn(threadId, second, needed))) return false;
    const running = yield* withoutByUser(store, yield* store.jobs.forThread(threadId));
    if (running.some(({ value }) => sameTarget(value.target, second))) return true;
    return yield* connect(threadId, second).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  const sizeAt = Effect.fnUntraced(function* ({ targetId }: ComputeTargetRef) {
    const target = (yield* store.targets.get(targetId))?.value;
    return target ? yield* sizeThere(store, target) : null;
  });

  /**
   * The least its second sandbox has: never less than its own, and what the agent says the job needs.
   * If it says nothing after one ran out of memory, twice what that one had, since the same size would
   * end the same way.
   */
  const leastFor = Effect.fn("ComputeOffload.leastFor")(function* (
    { threadId, revision, target }: ComputeBinding,
    asked: ComputeOffloadInput["resources"],
  ) {
    const own = yield* sizeAt(target);
    const least: Least = {
      cpuMillicores: Math.max(own?.cpuMillicores ?? 0, asked?.cpuMillicores ?? 1),
      memoryBytes: Math.max(own?.memoryBytes ?? 0, asked?.memoryBytes ?? 1),
    };
    const ended = asked ? null : (yield* store.jobs.lastOutOfMemory(threadId))?.value;
    const { outOfMemory, confirmedAtMs = 0 } = ended?.exit ?? {};
    const sentAtMs = (yield* store.jobs.lastOffload(threadId))?.value.startedAtMs ?? 0;
    if (!ended || !outOfMemory || ended.bindingRevision !== revision || confirmedAtMs < sentAtMs)
      return least;
    const had = outOfMemory.limit?.bytes ?? (yield* sizeAt(ended.target))?.memoryBytes ?? 0;
    const memoryBytes = Math.max(least.memoryBytes, Math.ceil((2 * had) / GIB) * GIB);
    return { ...least, memoryBytes, outOfMemory: true as const };
  });

  const pick = Effect.fn("ComputeOffload.pick")(function* (
    actor: ComputeActor,
    { threadId, bindingRevision, resources }: ComputeOffloadInput,
  ) {
    // A job goes where another is on its way to, and is told to wait.
    const going = arrivals.get(threadId);
    if (going) return going;
    const authority = yield* policy.resolve(actor, threadId);
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const least = yield* leastFor(binding, resources);
    const { cpuMillicores, memoryBytes } = least;
    const needed = { cpuMillicores, memoryBytes, diskBytes: OWN_SIZE.diskBytes };
    const second = yield* secondOf(store, threadId);
    if (second && (yield* goesOnIn(authority, binding, second, needed))) return ref(second);
    // Those that T3 makes or joins have one folder for the thread.
    if (binding.roots.length !== 1) return yield* failure("no_capacity", "roots");
    const besides = [binding.target, ...(second ? [ref(second)] : [])];
    const rights = authority.grants.flatMap(({ scope }) =>
      scope.kind === "create" ? [scope] : [],
    );
    return yield* addSandbox(threadId, besides, rights, needed).pipe(
      Effect.mapError(({ start }) => noneOf(start.problem ?? { reason: "other" }, least)),
    );
  }, publicResult);

  /** The sandbox a thread goes to counts as its own until the last of its calls has ended. */
  const calls = new Map<ThreadId, number>();
  const counted = <A, E, R>(threadId: ThreadId, call: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => calls.set(threadId, (calls.get(threadId) ?? 0) + 1)),
      () => call,
      () =>
        Effect.suspend(() => {
          const left = (calls.get(threadId) ?? 1) - 1;
          if (left > 0) return Effect.sync(() => void calls.set(threadId, left));
          calls.delete(threadId);
          picking.delete(threadId);
          return arrived(threadId);
        }),
    );

  const picking = new Map<ThreadId, Fiber.Fiber<ComputeTargetRef, ComputeFailure>>();
  /**
   * One at a time for a thread. It runs on when its call ends early, as where the user writes during
   * a turn, so that the next call takes the sandbox and pays for no other start.
   */
  const pickOnce = (actor: ComputeActor, asked: ComputeOffloadInput) =>
    Effect.suspend(() => {
      const { threadId } = asked;
      const going = picking.get(threadId);
      if (going && !going.pollUnsafe()) return Fiber.join(going);
      return counted(threadId, pick(actor, asked)).pipe(
        Effect.forkDetach,
        Effect.tap((fiber) => Effect.sync(() => picking.set(threadId, fiber))),
        Effect.uninterruptible,
        Effect.flatMap(Fiber.join),
      );
    });

  const offload = Effect.fn("ComputeService.offload")(function* (
    actor: ComputeActor,
    asked: ComputeOffloadInput,
  ): Effect.fn.Return<ComputeOffloadResult, ComputeFailure | ComputeStoreError> {
    const { threadId, bindingRevision, operation } = asked;
    let { target, snapshotDigest } = asked;
    if (target && snapshotDigest)
      return yield* dispatch(actor, { ...asked, target, snapshotDigest }, undefined, asked);
    if (asked.holdId && !target) return yield* failure("invalid_request", "lease");
    const authority = yield* policy.resolve(actor, threadId);
    const again = yield* newReceipt(authority.namespace, "offload", asked);
    const before = (yield* store.operations.byRequest(again))?.value;
    if (before?.target && before.snapshotDigest && !canRetryOffload(before, again))
      return yield* dispatch(
        actor,
        { ...asked, target: before.target, snapshotDigest: before.snapshotDigest },
        undefined,
        asked,
      );
    const binding = yield* checkBound(ports, authority, bindingRevision);
    // What the thread may not do in its own sandbox, it can't send to another.
    if (!sandboxScope(authority, binding.target, "offload"))
      return yield* failure("denied", "grant");
    if (!target) yield* authorizeOperation(authority, binding.target, operation);
    // Before a sandbox is started for it.
    yield* environmentOf(operation, yield* valuesFor(ports, actor, threadId), authority);

    let saved: Pick<ComputeOffloadResult, "snapshot"> = {};
    if (!snapshotDigest) {
      const clientRequestId = operationId();
      const result = yield* capture(actor, { threadId, bindingRevision, clientRequestId });
      if (result.kind === "approval") return yield* failure("approval_required", "workspace");
      saved = { snapshot: result.snapshot };
      snapshotDigest = result.snapshot.digest;
    }
    const send = Effect.gen(function* () {
      const chosen = target ?? (yield* pickOnce(actor, asked));
      const live = yield* policy.resolve(actor, threadId);
      const scope = sandboxScope(live, chosen, "offload");
      if (!scope) return yield* failure("denied", "grant");
      const there = target ? operation : movedInto(operation, binding.roots, scope.roots);
      return yield* dispatch(
        actor,
        { ...asked, operation: there, target: chosen, snapshotDigest: snapshotDigest! },
        undefined,
        asked,
      );
    }).pipe(
      // Said apart from one of the thread's own sandbox, which has just saved the files.
      Effect.mapError((error) =>
        isFailure(error) && error.code === "unavailable" && error.reason === "channel"
          ? failure("unavailable", "provider")
          : error,
      ),
    );
    const sent = yield* target ? send : counted(threadId, send);
    return { ...sent, ...saved };
  }, publicResult);

  return { offload };
}
