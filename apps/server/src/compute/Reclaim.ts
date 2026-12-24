import {
  COMPUTE_MACHINE,
  type ComputeAdapter,
  type ComputeBinding,
  type ComputeBindingStatus,
  type ComputeJobId,
  type ComputeQuotaUse,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ComputeWorkspaceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import {
  goesOn,
  isLinkAllowed,
  linkRights,
  mayStart,
  readChoices,
  wantedFor,
} from "./Allowance.ts";
import { hasChanged, lastSave } from "./Bindings.ts";
import { stopTarget } from "./Capacity.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeService } from "./ComputeService.ts";
import {
  fingerprint,
  lineage,
  madeByThread,
  newReceipt,
  pickedProvider,
  publicResult,
  readBinding,
  ref,
  sameTarget,
  START,
  taskParent,
  written,
  type Store,
} from "./Core.ts";
import type { jobFiles } from "./OffloadWork.ts";
import { extension, refusalKey, type Refusals } from "./Extension.ts";
import { doneIdleAfter, drainIdleAfter, idleAfter, retryAfter, settledAfter } from "./Limits.ts";
import { dimensions, isGivenUp } from "./Placement.ts";
import { getAdapter, route, type ControllerPorts } from "./Routing.ts";
import { isExpecting, type Arrivals } from "./Sharing.ts";
import { isTold, RECLAIM, saveAll } from "./workspace/AutoCapture.ts";
import { allLeftOut } from "./workspace/Kept.ts";

const monitor = {
  namespace: fingerprint(["compute-reclaim"]),
  runtimeMode: "full-access",
  interactionMode: "default",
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

const lastSaved = Effect.fn("ComputeReclaim.lastSaved")(function* (
  store: Store,
  threadId: ThreadId,
) {
  const status = (yield* store.bindings.get(threadId))?.value;
  const digest = status?.binding?.snapshotDigest;
  const snapshot = digest && (yield* store.snapshots.get(digest))?.value;
  return snapshot && snapshot.workspaceId === status.binding?.workspaceId
    ? { atMs: status.savedAtMs ?? 0, untold: status.untold, ...snapshot }
    : null;
});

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

/** Whether T3 made a sandbox by itself, and then for which thread. */
const startOf = (store: Store, { targetId }: ComputeTargetRef) =>
  store.operations
    .ofTarget(targetId)
    .pipe(
      Effect.map(
        (operations) =>
          operations.find(
            ({ value }) => value.verb === "create" && value.clientRequestId.startsWith(START),
          )?.value,
      ),
    );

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
  const create = yield* startOf(store, target);
  // A move that waits for a turn needs the sandbox it leaves and the one it goes to.
  for (const { value } of yield* store.bindings.active()) {
    const { threadId, binding, move } = value;
    if (!binding || !move || move.problem) continue;
    const goesHere =
      move.to.kind === "sandbox"
        ? sameTarget(move.to.target, target)
        : create?.threadId === threadId;
    if (goesHere || sameTarget(binding.target, target)) return true;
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
 * The thread T3 made a sandbox for, if T3 can end it now that its last thread left. Null for one that
 * a person made or reserved, which is theirs.
 */
export const spareOf = Effect.fn("ComputeReclaim.spareOf")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  if ((yield* store.bindings.forTarget(target.targetId)).length > 0) return null;
  const maker = (yield* startOf(store, target))?.threadId;
  return maker && !(yield* inUse(store, target)) ? maker : null;
});

/** What a thread and its subagents run in its workspace. A fork there keeps its own when they move. */
export const ownJobs = Effect.fn("ComputeReclaim.ownJobs")(function* (
  store: Store,
  { threadId, target, workspaceId }: ComputeBinding,
) {
  const there = (yield* store.jobs.forTarget(target.targetId)).filter(
    ({ value }) => value.workspaceId === workspaceId,
  );
  return yield* Effect.filter(there, ({ value }) =>
    Effect.map(lineage(store, value.threadId, "fork"), (family) => family.has(threadId)),
  );
});

/**
 * Whether nobody works in a thread's workspace. With `sinceMs`, that also nobody has since then: a
 * snapshot begun at that time has everything that the thread did.
 */
export const isQuiet = Effect.fn("ComputeReclaim.isQuiet")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  binding: ComputeBinding,
  sinceMs?: number,
) {
  const { target, workspaceId } = binding;
  // A subagent can work in the same files.
  for (const { value } of yield* store.bindings.forTarget(target.targetId)) {
    if (value.binding?.workspaceId !== workspaceId) continue;
    const { threadId } = value;
    if ((yield* store.runs.active(threadId)) || (yield* policy.inTurn(threadId))) return false;
    if (sinceMs === undefined) continue;
    if ((yield* store.operations.sentSince(threadId, sinceMs)).length > 0) return false;
  }
  return sinceMs === undefined || (yield* ownJobs(store, binding)).length === 0;
});

/** The home of an account that only one thread's commands run as. */
const OWN_HOME = /^\/home\/t3-[0-9a-f]{8}\//;

/**
 * What a save would find new in a bound thread's files. `unsure` where something may write there
 * that T3 hears nothing of, or where the last save lacks something.
 */
export const sinceSave = Effect.fn("ComputeReclaim.sinceSave")(
  function* (
    ports: Pick<ControllerPorts, "store" | "policy">,
    binding: ComputeBinding,
    status: ComputeBindingStatus,
  ) {
    const { store } = ports;
    const { workspaceId, roots } = binding;
    const { targetId } = binding.target;
    const saved = yield* lastSave(store, status);
    if (!saved) return "changed" as const;
    const committed = (yield* store.bindings.forTarget(targetId)).some(
      ({ value }) =>
        value.binding?.workspaceId === workspaceId && (value.committedAtMs ?? 0) >= saved.atMs,
    );
    const jobs = yield* store.jobs.forTarget(targetId);
    if (
      committed ||
      jobs.some(({ value }) => value.workspaceId === workspaceId) ||
      (yield* store.lastEnded(targetId, workspaceId)) > saved.atMs ||
      !(yield* isQuiet(ports, binding, saved.atMs))
    )
      return "changed" as const;
    const sure =
      status.savedAtMs !== undefined &&
      !status.saveProblem &&
      !saved.partly &&
      // A container goes on after the command that started it.
      !(yield* store.targets.get(targetId))?.value.docker &&
      roots.every((root) => OWN_HOME.test(root));
    return sure ? ("nothing" as const) : ("unsure" as const);
  },
  Effect.orElseSucceed(() => "unsure" as const),
);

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
 * Gives up sandboxes that no thread needs now. A thread goes on in a new one, so first comes a last
 * snapshot of every workspace in them, and of what jobs left there. One that can't be saved runs on
 * to its deadline.
 */
export function reclaim(
  ports: ControllerPorts,
  previews: Previews,
  arrivals: Arrivals,
  capture: ComputeService["Service"]["capture"],
  keepAll: ReturnType<typeof jobFiles>["keepAll"],
  refusals: Refusals = new Map(),
) {
  const { store, policy } = ports;
  const extend = extension(ports, refusals);
  const lastUsed = new Map<string, number>();
  const lastBound = new Map<string, number>();
  const retryAt = new Map<string, number>();
  const stopping = new Set<string>();
  const isNeeded = (target: ComputeTargetRef) =>
    isExpecting(arrivals, target) ? Effect.succeed(true) : inUse(store, target);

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
        if (yield* isNeeded(target)) return null;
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
    return dispatched !== null;
  });

  const usersOf = Effect.fn("ComputeReclaim.usersOf")(function* ({ targetId }: ComputeTargetRef) {
    return (yield* store.bindings.forTarget(targetId)).map(({ value }) => value.threadId);
  });

  const saveAndStop = Effect.fn("ComputeReclaim.saveAndStop")(
    function* (target: ComputeSandboxTarget, creator: ThreadId, reason: Reason, now: number) {
      const complete = new Set<ComputeWorkspaceId>();
      const open = new Set<ComputeWorkspaceId>();
      for (const binding of yield* saveAll(store, capture, target, `${RECLAIM}${now}`)) {
        const { threadId, workspaceId } = binding;
        const saved = yield* lastSaved(store, threadId);
        if (!isTold(saved?.untold, now)) return false;
        if (complete.has(workspaceId)) continue;
        // No later save takes a file with a saved value, so the sandbox would never stop.
        const { count, files } = (saved && allLeftOut(saved)) ?? { count: 0, files: [] };
        const onlyValues = count > 0 && files.filter((file) => file.savedValue).length === count;
        if (saved && onlyValues && !saved.refsLeft && saved.atMs >= now) {
          complete.add(workspaceId);
          continue;
        }
        // One whose stop came to nothing can't be saved again, but nothing has changed since.
        const last = yield* lastSave(store, (yield* readBinding(store, threadId)).status);
        const busy = (yield* ownJobs(store, binding)).length > 0;
        if (last && !busy && !(yield* hasChanged(store, binding, last))) complete.add(workspaceId);
        else open.add(workspaceId);
      }
      if ([...open].some((id) => !complete.has(id))) return false;
      if ((yield* keepAll(target)).length > 0) return false;
      return yield* stop(target, creator, reason, now);
    },
    (effect, target, _creator, _reason, now) => {
      const key = fingerprint(ref(target));
      stopping.add(key);
      retryAt.set(key, now + retryAfter);
      return effect.pipe(
        publicResult,
        Effect.catch(({ code }) =>
          Effect.logWarning("Unused sandbox not stopped", { targetId: target.targetId, code }).pipe(
            Effect.as(false),
          ),
        ),
        Effect.ensuring(Effect.sync(() => stopping.delete(key))),
      );
    },
  );

  /**
   * What this server created and still runs. A linked server's own are listed here too. One that was
   * given up can hold newer files, so it gets no more time and ends when that is over, not before.
   */
  const running = Effect.fn("ComputeReclaim.running")(function* (now: number) {
    const found = [];
    for (const { value: receipt } of yield* store.operations.provisions(now)) {
      const { target: created, threadId } = receipt;
      const target = created && (yield* store.targets.get(created.targetId))?.value;
      if (!target || (isGivenUp(target, now) && target.expiresAtMs !== null)) continue;
      if (sameTarget(target, created) && target.status === "running" && threadId)
        found.push({ target, receipt: { ...receipt, threadId } });
    }
    return found;
  });

  /** Whether everyone there gets a new one by itself. */
  const allGoOn = Effect.fn("ComputeReclaim.allGoOn")(function* (
    receipt: ComputeReceipt,
    users: ReadonlyArray<ThreadId>,
  ) {
    if (!madeByThread(receipt)) return false;
    for (const user of users) {
      const next = yield* goesOn(ports, user);
      // Its own room is free by then.
      if (!next || ("problem" in next && next.problem.reason !== "no_room")) return false;
    }
    return true;
  });

  /** Whether everyone there may get a start, which `goesOn` doesn't ask the providers. */
  const allMayStart = Effect.fn("ComputeReclaim.allMayStart")(function* (
    users: ReadonlyArray<ThreadId>,
  ) {
    for (const user of users) {
      const picked = yield* pickedProvider(store, user);
      const wanted = yield* wantedFor(ports, user);
      const rights = yield* linkRights(ports, user);
      const choices = (yield* readChoices(ports, wanted, rights))?.choices ?? [];
      const found = yield* Effect.findFirst(choices, ({ adapter }) =>
        picked && adapter.adapterId !== picked
          ? Effect.succeed(false)
          : mayStart(ports, user, adapter),
      );
      if (Option.isNone(found)) return false;
    }
    return true;
  });

  /** Whether it is the task's own, which others can't be waiting for. */
  const isTasksAlone = Effect.fn("ComputeReclaim.isTasksAlone")(function* ({
    targetId,
  }: ComputeTargetRef) {
    const there = (yield* store.bindings.forTarget(targetId)).map(({ value }) => value);
    if (new Set(there.map(({ binding }) => binding?.workspaceId)).size !== 1) return false;
    for (const { threadId } of there)
      if ((yield* taskParent(store, threadId)) === null || (yield* policy.isSideChat(threadId)))
        return false;
    return true;
  });

  /** Since when nobody has used it, and whether somebody does now. */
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
    if (yield* isNeeded(target)) watched.push(now);
    const used = watched.includes(now);
    // What was in use before a restart is not known, so the hour starts again with the server.
    const last = Math.max(lastUsed.get(key) ?? now, ...watched);
    lastUsed.set(key, last);
    if (now - last < after) return { since: last, used };
    // A short run or job can start and end between two looks.
    const since = Math.max(last, yield* store.lastEnded(targetId));
    lastUsed.set(key, since);
    return { since, used };
  });

  const look = Effect.fn("ComputeReclaim.look")(function* (
    target: ComputeSandboxTarget,
    receipt: ComputeReceipt & { readonly threadId: ThreadId },
    now: number,
  ) {
    const { threadId: creator, clientRequestId, link } = receipt;
    const { cost } = target;
    const started = clientRequestId.startsWith(START);
    const key = fingerprint(ref(target));
    const threads = yield* usersOf(target);
    const bound = threads.length > 0;
    if (bound || !lastBound.has(key)) lastBound.set(key, now);
    const leaving =
      // Its threads get no other one, but what they did there is saved first.
      (link !== undefined && !(yield* isLinkAllowed(ports, link))) ||
      ((target.leaving === true ||
        (yield* store.adapters.get(target.adapterId))?.value.draining === true) &&
        (yield* allGoOn(receipt, threads)));
    const after = leaving
      ? drainIdleAfter
      : started && (yield* isTasksAlone(target))
        ? doneIdleAfter
        : idleAfter;
    const settled = yield* settledSince(store, target, creator);
    const { since: unused, used } = yield* quietSince(target, now, after);
    // What still runs once all are settled may end in the time that is paid for.
    if (used && settled === null) yield* extend(target, receipt);
    else refusals.delete(refusalKey(target));
    // A thread that was idle for long before it left can still come back.
    const quiet = bound ? unused : Math.max(unused, lastBound.get(key) ?? now);
    const reason: Reason | null =
      settled !== null && now - settled >= settledAfter && !(yield* isNeeded(target))
        ? "settled"
        : (leaving || started || (cost.kind === "metered" && cost.hourlyMicros > 0)) &&
            now - quiet >= after
          ? "idle"
          : null;
    if (!reason || now < (retryAt.get(key) ?? 0) || stopping.has(key)) return;
    // Not awaited: one that hangs must not keep the others running.
    yield* saveAndStop(target, creator, reason, now).pipe(Effect.forkChild);
  });

  /**
   * Stops sandboxes whose threads have all been settled for a while, and those nobody has used for an
   * hour that cost money or that T3 started by itself. That is sooner for a task that has its own,
   * and where the provider is to be emptied.
   * One that T3 started runs on while it is in use.
   */
  const stopUnused = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { target, receipt } of yield* running(now)) yield* look(target, receipt, now);
  }).pipe(
    publicResult,
    Effect.catch(({ code }) => Effect.logWarning("Unused sandboxes not checked", { code })),
    Effect.repeat(Schedule.spaced("30 seconds")),
  );

  /**
   * As many of the sandboxes T3 started as a new one needs the room of, those that have been quiet
   * the longest first. Null where that is not enough.
   */
  const quietest = Effect.fn("ComputeReclaim.quietest")(function* (
    threadId: ThreadId,
    { asked, inUse, limit }: ComputeQuotaUse,
    { provider, adapterId }: ComputeAdapter,
    now: number,
  ) {
    const quiet = [];
    for (const { target, receipt } of yield* running(now)) {
      const users = yield* usersOf(target);
      // A linked machine has limits of its own, so only what runs there makes room there.
      const elsewhere =
        provider === COMPUTE_MACHINE
          ? target.adapterId !== adapterId
          : target.provider === COMPUTE_MACHINE;
      if (
        elsewhere ||
        !receipt.clientRequestId.startsWith(START) ||
        stopping.has(fingerprint(ref(target))) ||
        users.includes(threadId) ||
        !(yield* allGoOn(receipt, users))
      )
        continue;
      const { since } = yield* quietSince(target, now, doneIdleAfter);
      if (now - since >= doneIdleAfter) quiet.push({ target, receipt, users, since });
    }
    quiet.sort((a, b) => a.since - b.since);
    const used = { ...inUse };
    const fits = () => dimensions.every((key) => used[key] + asked[key] <= limit[key]);
    const chosen = [];
    for (const one of quiet) {
      if (fits()) break;
      if (!(yield* allMayStart(one.users))) continue;
      chosen.push(one);
      for (const key of dimensions) used[key] -= one.receipt.quote?.resources[key] ?? 0;
    }
    return fits() ? chosen : null;
  });

  const canMakeRoom = Effect.fn("ComputeReclaim.canMakeRoom")(function* (
    threadId: ThreadId,
    quota: ComputeQuotaUse,
    adapter: ComputeAdapter,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return (yield* quietest(threadId, quota, adapter, now)) !== null;
  }, publicResult);

  /** Stops those. Answers false, and stops none, where that is not enough. */
  const makeRoom = Effect.fn("ComputeReclaim.makeRoom")(
    function* (threadId: ThreadId, quota: ComputeQuotaUse, adapter: ComputeAdapter) {
      const now = yield* Clock.currentTimeMillis;
      const chosen = yield* quietest(threadId, quota, adapter, now);
      if (!chosen) return false;
      const stopped = yield* Effect.forEach(
        chosen,
        ({ target, receipt }) => saveAndStop(target, receipt.threadId, "idle", now),
        { concurrency: 4 },
      );
      return !stopped.includes(false);
    },
    publicResult,
    Effect.catch(({ code }) =>
      Effect.logWarning("No room made for a sandbox", { code }).pipe(Effect.as(false)),
    ),
  );

  return { stopUnused, makeRoom, canMakeRoom };
}
