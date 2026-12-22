import type {
  ComputeBinding,
  ComputeJobId,
  ComputeSandboxTarget,
  ComputeTargetRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { stopTarget } from "./Capacity.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeService } from "./ComputeService.ts";
import {
  fingerprint,
  lineage,
  newReceipt,
  publicResult,
  ref,
  sameTarget,
  START,
  taskParent,
  written,
  type Store,
} from "./Core.ts";
import { getAdapter, route, type ControllerPorts } from "./Routing.ts";
import { captureQuietly } from "./workspace/AutoCapture.ts";

const idleAfter = 60 * 60_000;
/** A task is over once its run is, and a sandbox has no work once its threads have left. */
const doneIdleAfter = 5 * 60_000;
/** Settling can be undone, so its sandbox stays that long. */
const undoWithin = 60_000;
const retryAfter = 5 * 60_000;
const monitor = {
  namespace: fingerprint(["compute-reclaim"]),
  runtimeMode: "approval-required",
  interactionMode: "plan",
} as const;

/** How many connections a preview has open, and when it last had one. */
export type Previews = Map<ComputeJobId, { open: number; lastMs: number }>;

export const watchPreview = (previews: Previews, jobId: ComputeJobId) => {
  const count = (change: 1 | -1) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((lastMs) => {
        const open = (previews.get(jobId)?.open ?? 0) + change;
        previews.set(jobId, { open, lastMs });
      }),
    );
  return Effect.acquireRelease(count(1), () => count(-1));
};

type Reason = "idle" | "settled";

const requestOf = (target: ComputeTargetRef, reason: Reason) => ({
  clientRequestId: `${reason}:${fingerprint(ref(target))}`,
});
const receiptOf = (store: Store, target: ComputeTargetRef, reason: Reason) =>
  store.operations.byRequest({
    namespace: monitor.namespace,
    threadId: null,
    verb: "stop",
    ...requestOf(target, reason),
  });

/** Why T3 stopped a sandbox by itself, or null where someone asked for it. */
export const stopReason = ({ namespace, clientRequestId }: ComputeReceipt): Reason | null =>
  namespace !== monitor.namespace ? null : clientRequestId.startsWith("idle:") ? "idle" : "settled";

const settledAt = Effect.fn("ComputeReclaim.settledAt")(function* (
  store: Store,
  threadId: ThreadId,
) {
  return (yield* store.settlements.get(threadId))?.value.settledAtMs ?? null;
});

const inUse = Effect.fn("ComputeReclaim.inUse")(function* (store: Store, target: ComputeTargetRef) {
  const { targetId } = target;
  for (const { value: job } of yield* store.jobs.forTarget(targetId)) {
    // A service alone does not count: agents leave them running. Watching one does.
    if (job.kind === "service") continue;
    if (job.kind !== "terminal" || (yield* settledAt(store, job.threadId)) === null) return true;
  }
  for (const { value } of yield* store.bindings.forTarget(targetId)) {
    if (value.binding?.state === "preparing" || value.binding?.state === "replacing") return true;
    if (yield* store.runs.active(value.threadId)) return true;
  }
  for (const { value: hold } of yield* store.holds.forTarget(targetId)) {
    const receipt = (yield* store.operations.get(hold.operationId))?.value;
    const own = receipt?.namespace === fingerprint(["thread", hold.threadId]);
    if (receipt?.verb !== "create" && !own) return true;
  }
  return (yield* store.operations.pending()).some(
    ({ value }) =>
      (value.state === "reserved" || value.state === "dispatched") &&
      value.jobId === undefined &&
      value.target !== undefined &&
      sameTarget(value.target, target),
  );
});

/**
 * Whether nobody works in a thread's workspace. With `sinceMs`, that also nobody has since then: a
 * snapshot begun at that time has everything.
 */
export const isQuiet = Effect.fn("ComputeReclaim.isQuiet")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  { target, workspaceId }: ComputeBinding,
  sinceMs?: number,
) {
  // A subagent can work in the same files.
  for (const { value } of yield* store.bindings.forTarget(target.targetId)) {
    if (value.binding?.workspaceId !== workspaceId) continue;
    const { threadId } = value;
    if ((yield* store.runs.active(threadId)) || (yield* policy.inTurn(threadId))) return false;
    if (sinceMs === undefined) continue;
    if ((yield* store.operations.sentSince(threadId, sinceMs)).length > 0) return false;
  }
  return (
    sinceMs === undefined ||
    !(yield* store.jobs.forTarget(target.targetId)).some(
      ({ value }) => value.workspaceId === workspaceId,
    )
  );
});

/** When the last run or job in a sandbox ended, or null while it is in use or if none ever ran. */
export const idleSince = Effect.fn("ComputeReclaim.idleSince")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  if (yield* inUse(store, target)) return null;
  return (yield* store.lastEnded(target.targetId)) || null;
});

/** Since when everyone a sandbox was made for or is used by is settled or deleted. */
const settledSince = Effect.fn("ComputeReclaim.settledSince")(function* (
  store: Store,
  target: ComputeTargetRef,
  creator: ThreadId,
) {
  const users = [creator];
  for (const { value } of yield* store.bindings.forTarget(target.targetId))
    if (value.binding && value.binding.state !== "blocked") users.push(value.threadId);
  let since = 0;
  for (const user of users) {
    // A subagent is done when the thread it works for is.
    const owner = [...(yield* lineage(store, user, "fork"))].at(-1) ?? user;
    const at = yield* settledAt(store, owner);
    if (at === null) return null;
    since = Math.max(since, at);
  }
  return since;
});

/**
 * Stops sandboxes whose threads are all settled, and those nobody has used for an hour that cost
 * money or that T3 started by itself: a thread goes on in a new one. After a task, or once no thread
 * works in it, it takes only minutes. First comes a last snapshot of every workspace in them. One
 * that can't be saved runs on to its deadline.
 */
export const stopUnused = Effect.fn("ComputeReclaim.stopUnused")(function* (
  ports: ControllerPorts,
  previews: Previews,
  capture: ComputeService["Service"]["capture"],
) {
  const { store } = ports;
  const lastUsed = new Map<string, number>();
  const lastBound = new Map<string, number>();
  const retryAt = new Map<string, number>();
  const stopping = new Set<string>();

  const save = Effect.fn("ComputeReclaim.save")(function* (target: ComputeTargetRef, now: number) {
    const unsaved = new Set<string>();
    const saved = new Set<string>();
    let whole = true;
    for (const { value } of yield* store.bindings.forTarget(target.targetId)) {
      const { binding } = value;
      if (binding?.state !== "bound" || !sameTarget(binding.target, target)) continue;
      const result = yield* captureQuietly(capture, binding, `reclaim:${now}`);
      if (result === "partly") whole = false;
      (result === "saved" ? saved : unsaved).add(binding.workspaceId);
    }
    // A subagent that may not save shares its parent's workspace.
    return whole && [...unsaved].every((workspaceId) => saved.has(workspaceId));
  });

  const stop = Effect.fn("ComputeReclaim.stop")(function* (
    target: ComputeTargetRef,
    creator: ThreadId,
    reason: Reason,
    since: number,
  ) {
    const receipt = yield* newReceipt(monitor.namespace, "stop", requestOf(target, reason));
    const dispatched = yield* store.transaction(
      Effect.gen(function* () {
        const row = yield* store.targets.get(target.targetId);
        if (!row || !sameTarget(row.value, target) || row.value.status !== "running") return null;
        if (yield* inUse(store, target)) return null;
        // Reopened meanwhile.
        if (reason === "settled" && (yield* settledSince(store, target, creator)) === null)
          return null;
        // Used while the snapshot was taken.
        if ((yield* store.lastEnded(target.targetId)) > since) return null;
        const adapter = yield* getAdapter(store, row.value.adapterId, "stop");
        const next = { ...row.value, status: "stopping" as const, channelReady: false };
        yield* written(yield* store.targets.replace(next, row.version));
        const old = yield* receiptOf(store, target, reason);
        const operationId = old?.value.operationId ?? receipt.operationId;
        const sent = { ...receipt, operationId, state: "dispatched" as const, target };
        yield* written(
          old
            ? yield* store.operations.replace(sent, old.version)
            : yield* store.operations.insert(sent),
        );
        return route(adapter, monitor, operationId);
      }),
    );
    if (dispatched) yield* stopTarget(ports, dispatched, target);
  });

  /** Since when nobody has used it. */
  const quietSince = Effect.fn("ComputeReclaim.quietSince")(function* (
    target: ComputeSandboxTarget,
    now: number,
    after: number,
  ) {
    const { targetId } = target;
    const key = fingerprint(ref(target));
    const watched = (yield* store.jobs.forTarget(targetId)).map(({ value }) => {
      const preview = previews.get(value.jobId);
      return preview?.open ? now : (preview?.lastMs ?? 0);
    });
    if (yield* inUse(store, target)) watched.push(now);
    // What was in use before a restart is not known, so the hour starts again with the server.
    const last = Math.max(lastUsed.get(key) ?? now, ...watched);
    lastUsed.set(key, last);
    if (now - last < after) return last;
    // A short run or job can start and end between two looks.
    const since = Math.max(last, yield* store.lastEnded(targetId));
    lastUsed.set(key, since);
    return since;
  });

  const look = Effect.fn("ComputeReclaim.look")(function* (
    target: ComputeSandboxTarget,
    { threadId: creator, clientRequestId }: ComputeReceipt & { readonly threadId: ThreadId },
    now: number,
  ) {
    const { targetId, cost } = target;
    const started = clientRequestId.startsWith(START);
    const key = fingerprint(ref(target));
    const threads = (yield* store.bindings.forTarget(targetId)).map(({ value }) => value.threadId);
    const bound = threads.length > 0;
    if (bound || !lastBound.has(key)) lastBound.set(key, now);
    const parents = yield* Effect.forEach(threads, (id) => taskParent(store, id));
    const after = started && !parents.includes(null) ? doneIdleAfter : idleAfter;
    const settled = yield* settledSince(store, target, creator);
    const unused = yield* quietSince(target, now, after);
    // A thread that was idle for long before it left can still come back.
    const quiet = bound ? unused : Math.max(unused, lastBound.get(key) ?? now);
    const reason: Reason | null =
      settled !== null && now - settled >= undoWithin && !(yield* inUse(store, target))
        ? "settled"
        : (started || (cost.kind === "metered" && cost.hourlyMicros > 0)) && now - quiet >= after
          ? "idle"
          : null;
    if (!reason || now < (retryAt.get(key) ?? 0) || stopping.has(key)) return;
    stopping.add(key);
    retryAt.set(key, now + retryAfter);
    // Not awaited: one that hangs must not keep the others running.
    yield* save(target, now).pipe(
      Effect.flatMap((saved) => (saved ? stop(target, creator, reason, now) : Effect.void)),
      publicResult,
      Effect.catch(({ code }) =>
        Effect.logWarning("Unused sandbox not stopped", { targetId, code }),
      ),
      Effect.ensuring(Effect.sync(() => stopping.delete(key))),
      Effect.forkChild,
    );
  });

  yield* Effect.gen(function* () {
    // Only what this server created. A linked server's sandboxes are listed here too, and whoever
    // uses those is recorded there.
    const now = yield* Clock.currentTimeMillis;
    for (const { value: receipt } of yield* store.operations.provisions(now)) {
      const created = receipt.target;
      const target = created && (yield* store.targets.get(created.targetId))?.value;
      if (
        target &&
        sameTarget(target, created) &&
        target.managed &&
        target.status === "running" &&
        receipt.threadId
      )
        yield* look(target, { ...receipt, threadId: receipt.threadId }, now);
    }
  }).pipe(
    publicResult,
    Effect.catch(({ code }) => Effect.logWarning("Unused sandboxes not checked", { code })),
    Effect.repeat(Schedule.spaced("30 seconds")),
  );
});
