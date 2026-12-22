import type { ComputeResources, ComputeTargetRef, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { observe } from "./Accounting.ts";
import { WANTED } from "./Allowance.ts";
import {
  isShared,
  lineage,
  publicResult,
  ref,
  sameTarget,
  START,
  taskParent,
  threadRoot,
} from "./Core.ts";
import { fits, LEAST, placements } from "./Placement.ts";
import type { ControllerPorts } from "./Routing.ts";
import { tailnetChoice } from "./Tailnet.ts";
import { isTaken } from "./WorkspaceAccess.ts";

/** One that ends sooner takes no new thread, which would soon have to go on in another. */
const LASTS_MS = 60 * 60_000;
/** What a thread that waits for its next message keeps of its room. */
const IDLE_SHARE = 1 / 4;
const GIB = 1024 ** 3;
/** What has to stay free on the disk beside a new copy, for what the thread installs and builds. */
const SPARE_DISK = 3 * GIB;

/** The sandbox each thread is on its way to. It counts there from the choice until it is bound. */
export type Arrivals = Map<ThreadId, ComputeTargetRef>;

/** Whether a thread is on its way there, other than `besides`. */
export const isExpecting = (arrivals: Arrivals, target: ComputeTargetRef, besides?: ThreadId) =>
  [...arrivals].some(([threadId, to]) => threadId !== besides && sameTarget(to, target));

/** Then a thread stops looking for a shared one, however many run. */
const MOST_FAILED = 2;

/** How many threads can work there. A sandbox reports a little less memory than it was made with. */
const roomFor = ({ cpuMillicores, memoryBytes }: Omit<ComputeResources, "diskBytes">) =>
  Math.min(
    cpuMillicores / LEAST.cpuMillicores,
    (Math.ceil(memoryBytes / GIB) * GIB) / LEAST.memoryBytes,
  );

/** Finds the sandbox a new thread shares with others of its project, each in an account of its own. */
export function sharing({ store, policy, workspaces }: ControllerPorts, arrivals: Arrivals) {
  const choosing = Semaphore.makeUnsafe(1);
  const opening = new Map<
    ThreadId,
    {
      readonly project: ProjectId | null;
      readonly ready: Deferred.Deferred<void>;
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

  /** The fullest that has room, so that few run. */
  const findRoom = Effect.fn("ComputeSharing.findRoom")(function* (
    threadId: ThreadId,
    project: ProjectId | null,
    copyBytes: number,
    failed: ReadonlyArray<ComputeTargetRef>,
    onlyRelated: boolean,
  ) {
    const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId);
    const shared = authority.grants.flatMap((grant) =>
      isShared(grant) && grant.scope.kind === "sandbox" ? [grant.scope.target] : [],
    );
    if (!shared.length || project === null) return null;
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
    const made = (yield* store.operations.provisions(now)).map(({ value }) => value);
    let best: { readonly target: ComputeTargetRef; readonly left: number } | null = null;
    for (const { eligibility } of candidates) {
      const { target } = eligibility;
      const here = (row: { readonly target: ComputeTargetRef }) => sameTarget(row.target, target);
      const create = made.find((receipt) => receipt.target && sameTarget(receipt.target, target));
      if (
        !shared.some((other) => sameTarget(other, target)) ||
        // Of those, it is only offered the ones of threads above it.
        (onlyRelated && !target.unshared) ||
        failed.some((other) => sameTarget(other, target)) ||
        !create?.threadId ||
        !create.clientRequestId.startsWith(START) ||
        (target.expiresAtMs !== null && target.expiresAtMs - now < LASTS_MS) ||
        !fits(LEAST, target.sample.available) ||
        target.sample.available.diskBytes < copyBytes + SPARE_DISK ||
        observation.holds.some((hold) => here(hold) && hold.operationId !== create.operationId) ||
        // Its sandbox has to run on until its time is up, and can't make room for others.
        observation.bindings.some(
          ({ binding, saveProblem }) => binding && here(binding) && saveProblem,
        ) ||
        (yield* policy.projectOf(create.threadId)) !== project ||
        (yield* isTaken(store, threadId, target, [threadRoot(threadId)]))
      )
        continue;
      const left = roomFor(target.sample.total) - (yield* load(target)) - 1;
      if (left >= 0 && (!best || left < best.left)) best = { target: ref(target), left };
    }
    return best?.target ?? null;
  });

  /**
   * Where the thread goes, or null when it has to make a sandbox. Threads that start together wait
   * for the one that makes theirs. Call `arrived` in the end, whatever became of it. `failed` are
   * those it could not start in.
   */
  const choose = Effect.fn("ComputeSharing.choose")(function* (
    threadId: ThreadId,
    failed: ReadonlyArray<ComputeTargetRef> = [],
  ) {
    const looks = failed.length < MOST_FAILED;
    const project = yield* policy.projectOf(threadId);
    const onTailnet = (yield* tailnetChoice(store, threadId)) !== "off";
    const copyBytes = looks
      ? yield* workspaces.copyBytes(threadId).pipe(Effect.orElseSucceed(() => 0))
      : 0;
    while (true) {
      const choice = yield* choosing.withPermit(
        Effect.gen(function* () {
          const target = looks
            ? yield* findRoom(threadId, project, copyBytes, failed, onTailnet)
            : null;
          if (target) {
            arrivals.set(threadId, target);
            return { target };
          }
          // No unrelated thread can join the one it makes, so none waits for it.
          if (onTailnet) return { target: null };
          const other = [...opening.values()].find(
            (one) =>
              looks &&
              project !== null &&
              one.project === project &&
              one.expected < roomFor(WANTED),
          );
          if (other) {
            other.expected++;
            return { wait: other };
          }
          opening.set(threadId, { project, ready: yield* Deferred.make<void>(), expected: 1 });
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

  return { choose, opened, arrived };
}
