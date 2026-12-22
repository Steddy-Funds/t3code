import type {
  ComputeProvider,
  ComputeResources,
  ComputeSample,
  ComputeSandboxTarget,
  ComputeTargetRef,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { observe } from "./Accounting.ts";
import { nextSandbox } from "./Allowance.ts";
import type { ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  isShared,
  lineage,
  publicResult,
  readBinding,
  ref,
  sameTarget,
  START,
  type Store,
  taskParent,
  threadRoot,
} from "./Core.ts";
import { BOATS_OWN_MEMORY, IDLE_SHARE, LASTS, LEAST, SHARED_SIZE, SPARE_DISK } from "./Limits.ts";
import { dimensions, hasEnded, isFresh, placements, roomIn } from "./Placement.ts";
import type { ControllerPorts } from "./Routing.ts";
import { isTaken } from "./WorkspaceAccess.ts";

const GIB = 1024 ** 3;

/**
 * The other sandbox a thread works in: where its last offloaded job went, for as long as that runs.
 * Null for a thread that works on this machine.
 */
export const secondOf = Effect.fn("ComputeSharing.secondOf")(function* (
  store: Store,
  threadId: ThreadId,
) {
  const { binding } = (yield* readBinding(store, threadId)).status;
  const last = binding && (yield* store.jobs.lastOffload(threadId))?.value.target;
  const target = last && (yield* store.targets.get(last.targetId))?.value;
  return target &&
    target.status === "running" &&
    !hasEnded(target, last, yield* Clock.currentTimeMillis) &&
    !sameTarget(binding.target, target)
    ? target
    : null;
});

/** The threads that have it as their second one. */
export const secondFor = Effect.fn("ComputeSharing.secondFor")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  const sent = yield* store.jobs.offloaded(target.targetId);
  return yield* Effect.filter([...new Set(sent.map(({ value }) => value.threadId))], (threadId) =>
    Effect.map(
      secondOf(store, threadId),
      (second) => second !== null && sameTarget(second, target),
    ),
  );
});

/** The sandbox each thread is on its way to. It counts there from the choice until it is bound. */
export type Arrivals = Map<ThreadId, ComputeTargetRef>;

/** Whether a thread is on its way there, other than `besides`. */
export const isExpecting = (arrivals: Arrivals, target: ComputeTargetRef, besides?: ThreadId) =>
  [...arrivals].some(([threadId, to]) => threadId !== besides && sameTarget(to, target));

/** Then a thread stops looking for a shared one, however many run. */
const MOST_FAILED = 2;

/** How many threads can work there. A sandbox reports a little less memory than it was made with. */
const roomFor = (
  { cpuMillicores, memoryBytes }: Omit<ComputeResources, "diskBytes">,
  provider?: ComputeProvider,
) =>
  Math.min(
    cpuMillicores / LEAST.cpuMillicores,
    (Math.ceil(memoryBytes / GIB) * GIB - (provider === "boat" ? BOATS_OWN_MEMORY : 0)) /
      LEAST.memoryBytes,
  );

/** What keeps one more thread out: a resource that is short, or else those that work there. */
const shortage = (
  target: Pick<ComputeSandboxTarget, "provider" | "recentlyFree"> & { sample: ComputeSample },
  threads: number,
  copyBytes: number,
) => {
  const free = roomIn(target);
  const needs = { ...LEAST, diskBytes: copyBytes + SPARE_DISK };
  const { total } = target.sample;
  const short = dimensions.find((key) => free[key] < needs[key]);
  if (short) return { short, free: free[short], total: total[short], needs: needs[short] };
  return threads + 1 > roomFor(total, target.provider) ? { short: null } : null;
};
export type Shortage = NonNullable<ReturnType<typeof shortage>>;

/** Finds the sandbox a new thread shares with others of its project, each in an account of its own. */
export function sharing(ports: ControllerPorts, arrivals: Arrivals) {
  const { store, policy, workspaces } = ports;
  const choosing = Semaphore.makeUnsafe(1);
  const opening = new Map<
    ThreadId,
    {
      readonly project: ProjectId | null;
      readonly ready: Deferred.Deferred<void>;
      /** How many threads can work in the one that is made. */
      readonly room: number;
      expected: number;
    }
  >();

  const endWait = Effect.fnUntraced(function* (threadId: ThreadId) {
    const own = opening.get(threadId);
    opening.delete(threadId);
    if (own) yield* Deferred.succeed(own.ready, undefined);
  });

  /** What is measured lags behind threads that just began, so those that work there count too. */
  const load = Effect.fn("ComputeSharing.load")(function* (
    target: ComputeTargetRef,
    besides?: ThreadId,
  ) {
    const arriving = new Set(
      [...arrivals].flatMap(([threadId, to]) => (sameTarget(to, target) ? [threadId] : [])),
    );
    // A thread that works elsewhere and sent a job here takes the room of one that works here.
    for (const { value: job } of yield* store.jobs.forTarget(target.targetId))
      if (job.sourceSnapshotDigest && sameTarget(job.target, target)) arriving.add(job.threadId);
    if (besides) arriving.delete(besides);
    const shares = new Map<string, number>();
    for (const { value } of yield* store.bindings.forTarget(target.targetId)) {
      const { binding, threadId } = value;
      if (
        !binding ||
        binding.state === "blocked" ||
        threadId === besides ||
        !sameTarget(binding.target, target)
      )
        continue;
      const works =
        arriving.delete(threadId) ||
        binding.state !== "bound" ||
        (yield* policy.inTurn(threadId)) ||
        (yield* store.jobs.forThread(threadId)).some(
          ({ value: job }) => job.kind !== "service" && job.kind !== "terminal",
        );
      const over =
        (yield* taskParent(store, threadId)) !== null ||
        ((yield* store.settlements.get(threadId))?.value.settledAtMs ?? null) !== null;
      // A subagent in its parent's files takes no room of its own.
      const share = Math.max(
        works ? 1 : over ? 0 : IDLE_SHARE,
        shares.get(binding.workspaceId) ?? 0,
      );
      shares.set(binding.workspaceId, share);
    }
    return [...shares.values()].reduce((sum, share) => sum + share, arriving.size);
  });

  /** Those T3 started for a thread of this project and lets others join. */
  const startedFor = Effect.fn("ComputeSharing.startedFor")(function* (
    { grants }: ComputeAuthority,
    project: ProjectId | null,
  ) {
    const shared = grants.flatMap((grant) =>
      isShared(grant) && grant.scope.kind === "sandbox" ? [grant.scope.target] : [],
    );
    const started: { readonly target: ComputeTargetRef; readonly by: ComputeReceipt }[] = [];
    if (!shared.length || project === null) return started;
    const made = yield* store.operations.provisions(yield* Clock.currentTimeMillis);
    for (const { value: by } of made) {
      const target = by.target && shared.find((other) => sameTarget(other, by.target!));
      if (
        target &&
        by.threadId &&
        by.clientRequestId.startsWith(START) &&
        (yield* policy.projectOf(by.threadId)) === project
      )
        started.push({ target, by });
    }
    return started;
  });

  /** Whether the thread's jobs go on there. One that still runs keeps the next from going elsewhere. */
  const staysIn = Effect.fn("ComputeSharing.staysIn")(function* (
    threadId: ThreadId,
    target: ComputeSandboxTarget,
  ) {
    const running = yield* store.jobs.forThread(threadId);
    if (running.some(({ value }) => sameTarget(value.target, target))) return true;
    const now = yield* Clock.currentTimeMillis;
    if (target.expiresAtMs !== null && target.expiresAtMs - now < LASTS) return false;
    const { total } = target.sample ?? {};
    return !total || (yield* load(target, threadId)) + 1 <= roomFor(total, target.provider);
  });

  const copySize = (threadId: ThreadId) =>
    workspaces.copyBytes(threadId).pipe(Effect.orElseSucceed(() => 0));

  /** Those a new thread of its project would join, if they had room. */
  const full = Effect.fn("ComputeSharing.full")(function* (
    authority: ComputeAuthority,
    besides?: ComputeTargetRef,
  ) {
    const { threadId } = authority;
    const started = yield* startedFor(authority, yield* policy.projectOf(threadId));
    const found: { readonly target: ComputeSandboxTarget; readonly why: Shortage }[] = [];
    if (!started.length) return found;
    const copyBytes = yield* copySize(threadId);
    const now = yield* Clock.currentTimeMillis;
    for (const { target: to } of started) {
      const target = (yield* store.targets.get(to.targetId))?.value;
      if (
        !target ||
        !sameTarget(target, to) ||
        (besides && sameTarget(besides, to)) ||
        target.status !== "running" ||
        !isFresh(target, now)
      )
        continue;
      const why = shortage(target, yield* load(target), copyBytes);
      if (why) found.push({ target, why });
    }
    return found;
  });

  /** Where a task goes before any other sandbox of its project. The first with room takes it. */
  const parentsOf = Effect.fn("ComputeSharing.parentsOf")(function* (threadId: ThreadId) {
    const parent = yield* taskParent(store, threadId);
    if (!parent) return [];
    const home = (yield* readBinding(store, parent)).status.binding?.target;
    const second = yield* secondOf(store, parent);
    return [...(home ? [home] : []), ...(second ? [second] : [])];
  });

  /**
   * A task goes to one of its parent's if that has room, any other thread to the fullest, so that few
   * run, and a job that is sent away for more room, `besides` where its thread is, to the emptiest.
   */
  const findRoom = Effect.fn("ComputeSharing.findRoom")(function* (
    threadId: ThreadId,
    project: ProjectId | null,
    copyBytes: number,
    failed: ReadonlyArray<ComputeTargetRef>,
    besides?: ReadonlyArray<ComputeTargetRef>,
  ) {
    const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId);
    const started = yield* startedFor(authority, project);
    if (!started.length) return null;
    const now = yield* Clock.currentTimeMillis;
    const observation = yield* observe(store);
    const { candidates } = placements(observation, {
      authority,
      holders: yield* lineage(store, threadId),
      current: null,
      exclusive: false,
      listing: true,
      ttlSeconds: 1,
    });
    const parents = besides ? [] : yield* parentsOf(threadId);
    let best: { readonly target: ComputeTargetRef; readonly rank: number } | null = null;
    for (const { eligibility } of candidates) {
      const { target } = eligibility;
      const here = (row: { readonly target: ComputeTargetRef }) => sameTarget(row.target, target);
      const by = started.find(here)?.by;
      if (
        !by ||
        [...failed, ...(besides ?? [])].some((other) => sameTarget(other, target)) ||
        (target.expiresAtMs !== null && target.expiresAtMs - now < LASTS) ||
        observation.holds.some((hold) => here(hold) && hold.operationId !== by.operationId) ||
        // Its sandbox has to run on until its time is up, and can't make room for others.
        observation.bindings.some(
          ({ binding, saveProblem }) => binding && here(binding) && saveProblem,
        ) ||
        (yield* isTaken(store, threadId, target, [threadRoot(threadId)]))
      )
        continue;
      const threads = yield* load(target);
      if (shortage(target, threads, copyBytes)) continue;
      const place = parents.findIndex((home) => sameTarget(home, target));
      const room = roomFor(target.sample.total, target.provider) - threads;
      const rank = place >= 0 ? place - parents.length : besides ? -room : room;
      if (!best || rank < best.rank) best = { target: ref(target), rank };
    }
    return best?.target ?? null;
  });

  /**
   * Where the thread goes, or null when it has to make a sandbox. Threads that start together wait
   * for the one that makes theirs. Call `arrived` in the end, whatever became of it. `failed` are
   * those it could not start in. With `besides`, it is for a job of a thread that works in those.
   */
  const choose = Effect.fn("ComputeSharing.choose")(function* (
    threadId: ThreadId,
    failed: ReadonlyArray<ComputeTargetRef> = [],
    besides?: ReadonlyArray<ComputeTargetRef>,
  ) {
    const looks = failed.length < MOST_FAILED;
    const project = yield* policy.projectOf(threadId);
    const copyBytes = looks ? yield* copySize(threadId) : 0;
    while (true) {
      const choice = yield* choosing.withPermit(
        Effect.gen(function* () {
          const target = looks
            ? yield* findRoom(threadId, project, copyBytes, failed, besides)
            : null;
          if (target) {
            arrivals.set(threadId, target);
            return { target };
          }
          const other = [...opening.values()].find(
            (one) =>
              looks && project !== null && one.project === project && one.expected + 1 <= one.room,
          );
          if (other) {
            other.expected++;
            return { wait: other };
          }
          const next = yield* nextSandbox(ports);
          const room =
            next && "plan" in next
              ? roomFor(next.plan.resources, next.adapter.provider)
              : roomFor(SHARED_SIZE);
          const ready = yield* Deferred.make<void>();
          opening.set(threadId, { project, ready, room, expected: 1 });
          return { target: null };
        }),
      );
      const { wait } = choice;
      if (!wait) return choice.target;
      yield* Deferred.await(wait.ready).pipe(
        Effect.onInterrupt(() => Effect.sync(() => void wait.expected--)),
      );
    }
  }, publicResult);

  /** The sandbox the thread made is connected, so those that wait can look at its room. */
  const opened = (threadId: ThreadId, target: ComputeTargetRef) =>
    Effect.suspend(() => {
      arrivals.set(threadId, ref(target));
      return endWait(threadId);
    });

  const arrived = (threadId: ThreadId) =>
    Effect.suspend(() => {
      arrivals.delete(threadId);
      return endWait(threadId);
    });

  return { choose, opened, arrived, full, staysIn };
}
