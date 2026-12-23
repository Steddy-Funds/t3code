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
import { holds, nextSandbox, wantedFor } from "./Allowance.ts";
import type { ComputeAuthority } from "./ComputePorts.ts";
import {
  admits,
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
import { withoutByUser } from "./Jobs.ts";
import {
  BOATS_OWN_MEMORY,
  IDLE_SHARE,
  LASTS,
  LEAST,
  OWN_SIZE,
  SHARING,
  SPARE_DISK,
} from "./Limits.ts";
import {
  connectionOf,
  dimensions,
  isFresh,
  placements,
  roomIn,
  type Observation,
} from "./Placement.ts";
import { awaitConnection, CONNECTION_WAIT_MS, type ControllerPorts } from "./Routing.ts";
import { isTaken } from "./WorkspaceAccess.ts";

const GIB = 1024 ** 3;

/** The sandbox each thread is on its way to. It counts there from the choice until it is bound. */
export type Arrivals = Map<ThreadId, ComputeTargetRef>;

/** Whether a thread is on its way there, other than `besides`. */
export const isExpecting = (arrivals: Arrivals, target: ComputeTargetRef, besides?: ThreadId) =>
  [...arrivals].some(([threadId, to]) => threadId !== besides && sameTarget(to, target));

/** Then a thread stops looking for a shared one, however many run. */
const MOST_FAILED = 2;

/** A sandbox reports a little less memory than it was made with. */
const wholeMemory = (memoryBytes: number) => Math.ceil(memoryBytes / GIB) * GIB;

/** What a sandbox has. A linked machine may have made a smaller one than it was asked for. */
export const sizeOf = (
  { provider, sample }: Pick<ComputeSandboxTarget, "provider" | "sample">,
  asked: ComputeResources,
): ComputeResources =>
  provider === COMPUTE_MACHINE && sample
    ? { ...sample.total, memoryBytes: wholeMemory(sample.total.memoryBytes) }
    : asked;

/** How many threads can work there. */
const roomFor = (
  { cpuMillicores, memoryBytes }: Omit<ComputeResources, "diskBytes">,
  runner?: Pick<ComputeSandboxTarget, "provider" | "via">,
) => {
  const provider = runner?.via?.provider ?? runner?.provider;
  // Which of its providers a linked machine will take isn't known before.
  const own = provider === "boat" || provider === COMPUTE_MACHINE ? BOATS_OWN_MEMORY : 0;
  return Math.min(
    cpuMillicores / LEAST.cpuMillicores,
    (wholeMemory(memoryBytes) - own) / LEAST.memoryBytes,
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

type Wanted = Pick<Effect.Success<ReturnType<typeof wantedFor>>, "least" | "docker" | "own">;

/** As if those T3 is still connecting to were back, with the room they had when last measured. */
const onceConnected = (observation: Observation): Observation => {
  const { now, targets } = observation;
  return {
    ...observation,
    targets: targets.map((target) =>
      target.sample && connectionOf(target, target, now) === "connecting"
        ? {
            ...target,
            channelReady: true,
            lastPingAtMs: now,
            sample: { ...target.sample, receivedAtMs: now },
          }
        : target,
    ),
  };
};

/** Finds the sandbox a new thread shares with others of its project, each in an account of its own. */
export function sharing(ports: ControllerPorts, arrivals: Arrivals) {
  const { store, policy, workspaces } = ports;
  const choosing = Semaphore.makeUnsafe(1);
  const opening = new Map<
    ThreadId,
    {
      readonly project: ProjectId | null;
      readonly only: ComputeAdapterId | undefined;
      /** It takes only tasks of the thread it is made for. */
      readonly apart: boolean;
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
        (yield* withoutByUser(store, yield* store.jobs.forThread(threadId))).some(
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

  /** Whether one is what the thread needs, whatever is free there. */
  const suits = Effect.fn("ComputeSharing.suits")(function* (
    target: Pick<
      ComputeSandboxTarget,
      "targetId" | "generation" | "adapterId" | "docker" | "unshared" | "provider" | "sample"
    >,
    { docker, own, least }: Wanted,
    only: ComputeAdapterId | null | undefined,
  ) {
    if ((only && target.adapterId !== only) || (docker && !target.docker)) return false;
    // Only its parent's, since T3 lets no other thread into one.
    if (own && !target.unshared) return false;
    if (!least) return true;
    return (yield* store.operations.ofTarget(target.targetId)).some(
      ({ value: { verb, target: made, quote } }) =>
        verb === "create" &&
        made &&
        sameTarget(made, target) &&
        quote &&
        holds(sizeOf(target, quote.resources), least),
    );
  });

  /** Those T3 started for a thread of this project and lets others join. */
  const startedFor = Effect.fn("ComputeSharing.startedFor")(function* (
    { grants }: ComputeAuthority,
    project: ProjectId | null,
  ) {
    const shared = grants.flatMap((grant) =>
      isShared(grant) && grant.scope.kind === "sandbox" ? [grant.scope.target] : [],
    );
    const started: ComputeTargetRef[] = [];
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
        started.push(target);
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
    for (const to of started) {
      const target = (yield* store.targets.get(to.targetId))?.value;
      if (
        !target ||
        !sameTarget(target, to) ||
        !(yield* suits(target, wanted, only)) ||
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

  /**
   * The sandboxes a task goes to before any other of its project, also one that an agent made itself.
   * The first with room takes it.
   */
  const parentsOf = Effect.fn("ComputeSharing.parentsOf")(function* ({
    threadId,
    narrowed,
  }: ComputeAuthority) {
    // With fewer rights than its parent it has none there.
    if (narrowed || !SHARING.on) return [];
    const parent = yield* taskParent(store, threadId);
    const home = parent && (yield* readBinding(store, parent)).status.binding?.target;
    return home ? [home] : [];
  });

  /** A task goes to its parent's if one has room, any other to the fullest, so that few run. */
  const findRoom = Effect.fn("ComputeSharing.findRoom")(function* (
    threadId: ThreadId,
    project: ProjectId | null,
    only: ComputeAdapterId | undefined,
    wanted: Wanted,
    copyBytes: number,
    failed: ReadonlyArray<ComputeTargetRef>,
    connecting = false,
  ) {
    const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId);
    const parents = yield* parentsOf(authority);
    const joined = [...parents, ...(yield* startedFor(authority, project))];
    if (!joined.length) return null;
    const holders = yield* lineage(store, threadId);
    const now = yield* Clock.currentTimeMillis;
    const observed = yield* observe(store);
    const observation = connecting ? onceConnected(observed) : observed;
    const { candidates } = placements(observation, {
      authority,
      holders,
      current: null,
      exclusive: false,
      listing: true,
      ttlSeconds: 1,
    });
    let best: { readonly target: ComputeTargetRef; readonly rank: number } | null = null;
    for (const { eligibility } of candidates) {
      const { target } = eligibility;
      const here = (row: { readonly target: ComputeTargetRef }) => sameTarget(row.target, target);
      if (
        !joined.some((other) => sameTarget(other, target)) ||
        failed.some((other) => sameTarget(other, target)) ||
        !(yield* suits(target, wanted, only)) ||
        (target.expiresAtMs !== null && target.expiresAtMs - now < LASTS) ||
        observation.holds.some((hold) => here(hold) && !admits(hold, holders, authority.grants)) ||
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
      const rank =
        place < 0 ? roomFor(target.sample.total, target) - threads : place - parents.length;
      if (!best || rank < best.rank) best = { target: ref(target), rank };
    }
    return best?.target ?? null;
  });

  /** Whether the thread would join one now, which takes no start. */
  const hasRoom = Effect.fn("ComputeSharing.hasRoom")(function* (threadId: ThreadId) {
    const project = yield* policy.projectOf(threadId);
    const only = (yield* pickedProvider(store, threadId)) ?? undefined;
    const wanted = yield* wantedFor(ports, threadId);
    const copyBytes = yield* copySize(threadId);
    return (yield* findRoom(threadId, project, only, wanted, copyBytes, [])) !== null;
  }, publicResult);

  /**
   * While no sandbox has room, waits for those that `find` would name once they are connected, as
   * after a restart of T3. Together they get the time that a thread in one of them gives it.
   */
  const awaitRoom = Effect.fn("ComputeSharing.awaitRoom")(function* <E>(
    threadId: ThreadId,
    find: (
      besides: ReadonlyArray<ComputeTargetRef>,
      connecting: boolean,
    ) => Effect.Effect<ComputeTargetRef | null, E>,
  ) {
    const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId);
    while (!(yield* find([], false))) {
      const coming: ComputeTargetRef[] = [];
      for (let next = yield* find(coming, true); next; next = yield* find(coming, true))
        coming.push(next);
      if (!coming.length) return;
      yield* Effect.raceAllFirst(
        coming.map((target) => awaitConnection(ports, authority, target).pipe(Effect.ignore)),
      );
    }
  }, Effect.timeoutOption(CONNECTION_WAIT_MS));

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
    const apart = wanted.docker || wanted.own;
    const copyBytes = looks ? yield* copySize(threadId) : 0;
    const find = (besides: ReadonlyArray<ComputeTargetRef>, connecting: boolean) =>
      findRoom(threadId, project, only, wanted, copyBytes, besides, connecting);
    // Once for each start, so that one that stays away holds it up no second time.
    if (!failed.length) yield* awaitRoom(threadId, find);
    while (true) {
      const choice = yield* choosing.withPermit(
        Effect.gen(function* () {
          const target = looks ? yield* find(failed, false) : null;
          if (target) {
            arrivals.set(threadId, target);
            return { target };
          }
          const other = [...opening.values()].find(
            (one) =>
              SHARING.on &&
              looks &&
              project !== null &&
              one.project === project &&
              (!only || one.only === only) &&
              !one.apart &&
              !apart &&
              one.expected + 1 <= one.room,
          );
          if (other) {
            other.expected++;
            return { wait: other };
          }
          const next = yield* nextSandbox(ports, threadId, { picked: only });
          const room =
            next && "plan" in next ? roomFor(next.plan.resources, next.adapter) : roomFor(OWN_SIZE);
          opening.set(threadId, {
            project,
            only,
            apart,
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

  return { choose, opened, arrived, full, hasRoom };
}
