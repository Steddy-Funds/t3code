import {
  COMPUTE_MACHINE,
  type ComputeAdapterId,
  type ComputeResources,
  type ComputeSample,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { observe } from "./Accounting.ts";
import { nextSandbox, wantedFor } from "./Allowance.ts";
import type { ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  isShared,
  lineage,
  pickedProvider,
  publicResult,
  readBinding,
  ref,
  sameTarget,
  START,
  taskParent,
  threadRoot,
} from "./Core.ts";
import { BOATS_OWN_MEMORY, IDLE_SHARE, LASTS, LEAST, SPARE_DISK } from "./Limits.ts";
import { dimensions, isFresh, placements, roomIn } from "./Placement.ts";
import type { ControllerPorts } from "./Routing.ts";
import { isTaken } from "./WorkspaceAccess.ts";

const GIB = 1024 ** 3;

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
  runner?: Pick<ComputeSandboxTarget, "provider" | "via">,
) => {
  const provider = runner?.via?.provider ?? runner?.provider;
  // Which of its providers a linked machine will take isn't known before.
  const own = provider === "boat" || provider === COMPUTE_MACHINE ? BOATS_OWN_MEMORY : 0;
  return Math.min(
    cpuMillicores / LEAST.cpuMillicores,
    (Math.ceil(memoryBytes / GIB) * GIB - own) / LEAST.memoryBytes,
  );
};

/** What keeps one more thread out: a resource that is short, or else those that work there. */
const shortage = (
  target: Pick<ComputeSandboxTarget, "provider" | "via" | "recentlyFree"> & {
    sample: ComputeSample;
  },
  threads: number,
  copyBytes: number,
) => {
  const free = roomIn(target);
  const needs = { ...LEAST, diskBytes: copyBytes + SPARE_DISK };
  const { total } = target.sample;
  const short = dimensions.find((key) => free[key] < needs[key]);
  if (short) return { short, free: free[short], total: total[short], needs: needs[short] };
  return threads + 1 > roomFor(total, target) ? { short: null } : null;
};
export type Shortage = NonNullable<ReturnType<typeof shortage>>;

type Wanted = Pick<Effect.Success<ReturnType<typeof wantedFor>>, "size" | "docker" | "whole">;
/** Whether one is what the thread needs, whatever is free there. */
const suits = (
  target: Pick<ComputeSandboxTarget, "adapterId" | "docker">,
  { quote }: ComputeReceipt,
  { size, docker, whole }: Wanted,
  only: ComputeAdapterId | null | undefined,
) =>
  (!only || target.adapterId === only) &&
  (!docker || target.docker === true) &&
  (!whole ||
    (quote !== undefined &&
      quote.resources.cpuMillicores >= size.cpuMillicores &&
      quote.resources.memoryBytes >= size.memoryBytes));

/** Finds the sandbox a new thread shares with others of its project, each in an account of its own. */
export function sharing(ports: ControllerPorts, arrivals: Arrivals) {
  const { store, policy, workspaces } = ports;
  const choosing = Semaphore.makeUnsafe(1);
  const opening = new Map<
    ThreadId,
    {
      readonly project: ProjectId | null;
      readonly only: ComputeAdapterId | undefined;
      readonly docker: boolean;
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
  const load = Effect.fn("ComputeSharing.load")(function* (target: ComputeTargetRef) {
    const arriving = new Set(
      [...arrivals].flatMap(([threadId, to]) => (sameTarget(to, target) ? [threadId] : [])),
    );
    const shares = new Map<string, number>();
    for (const { value } of yield* store.bindings.forTarget(target.targetId)) {
      const { binding, threadId } = value;
      if (!binding || binding.state === "blocked" || !sameTarget(binding.target, target)) continue;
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
    const wanted = yield* wantedFor(ports, threadId);
    const only = yield* pickedProvider(store, threadId);
    const now = yield* Clock.currentTimeMillis;
    for (const { target: to, by } of started) {
      const target = (yield* store.targets.get(to.targetId))?.value;
      if (
        !target ||
        !sameTarget(target, to) ||
        !suits(target, by, wanted, only) ||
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

  /** A task goes to its parent's if that has room, any other to the fullest, so that few run. */
  const findRoom = Effect.fn("ComputeSharing.findRoom")(function* (
    threadId: ThreadId,
    project: ProjectId | null,
    only: ComputeAdapterId | undefined,
    wanted: Wanted,
    copyBytes: number,
    failed: ReadonlyArray<ComputeTargetRef>,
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
    const parent = yield* taskParent(store, threadId);
    const home = parent && (yield* readBinding(store, parent)).status.binding?.target;
    let best: { readonly target: ComputeTargetRef; readonly rank: number } | null = null;
    for (const { eligibility } of candidates) {
      const { target } = eligibility;
      const here = (row: { readonly target: ComputeTargetRef }) => sameTarget(row.target, target);
      const by = started.find(here)?.by;
      if (
        !by ||
        failed.some((other) => sameTarget(other, target)) ||
        !suits(target, by, wanted, only) ||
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
      const rank =
        home && sameTarget(home, target) ? -1 : roomFor(target.sample.total, target) - threads;
      if (!best || rank < best.rank) best = { target: ref(target), rank };
    }
    return best?.target ?? null;
  });

  /**
   * Where the thread goes, or null when it has to make a sandbox. Threads that start together wait
   * for the one that makes theirs. Call `arrived` in the end, whatever became of it. `failed` are
   * those it could not start in, and `only` the provider a person picked.
   */
  const choose = Effect.fn("ComputeSharing.choose")(function* (
    threadId: ThreadId,
    only: ComputeAdapterId | undefined,
    failed: ReadonlyArray<ComputeTargetRef> = [],
  ) {
    const looks = failed.length < MOST_FAILED;
    const project = yield* policy.projectOf(threadId);
    const wanted = yield* wantedFor(ports, threadId);
    const copyBytes = looks ? yield* copySize(threadId) : 0;
    while (true) {
      const choice = yield* choosing.withPermit(
        Effect.gen(function* () {
          const target = looks
            ? yield* findRoom(threadId, project, only, wanted, copyBytes, failed)
            : null;
          if (target) {
            arrivals.set(threadId, target);
            return { target };
          }
          const other = [...opening.values()].find(
            (one) =>
              looks &&
              project !== null &&
              one.project === project &&
              (!only || one.only === only) &&
              // One with Docker takes only tasks of the thread it is made for.
              !one.docker &&
              !wanted.docker &&
              one.expected + 1 <= one.room,
          );
          if (other) {
            other.expected++;
            return { wait: other };
          }
          const next = yield* nextSandbox(ports, threadId, { picked: only });
          const room =
            next && "plan" in next
              ? roomFor(next.plan.resources, next.adapter)
              : roomFor(wanted.size);
          opening.set(threadId, {
            project,
            only,
            docker: wanted.docker,
            ready: yield* Deferred.make<void>(),
            room,
            expected: 1,
          });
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

  return { choose, opened, arrived, full };
}
