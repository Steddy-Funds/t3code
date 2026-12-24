import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureResult,
  ComputeTargetRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import type { ComputeService } from "../ComputeService.ts";
import { publicResult, sameTarget, type Store } from "../Core.ts";
import { STOP_AHEAD_MS } from "../Drivers.ts";
import { liveTarget } from "../Routing.ts";
import { isLate, KeptPatience, PATIENT } from "./Kept.ts";

type Capture = ComputeService["Service"]["capture"];

/** No save may take longer, unless a person asked for it. */
export const longestSave = 10 * 60_000;
const lastMinutes = 5 * 60_000;
/** T3's saves at a turn's end and when a person stops a sandbox, who see what was left out. */
export const ASKED = /^(turn|stop|stop-again):/;
export const RECLAIM = "reclaim:";
export const EMPTY = "empty:";
export const UNATTENDED = "unattended:";
/** Saves in the middle of a long turn. They change nothing that anyone is told of what was left out. */
export const BETWEEN = `${UNATTENDED}between:`;
/** From the end of one save to one in between, which is also ten times as long as the last one took. */
const betweenSaves = 10 * 60_000;
/** A save takes some hundred megabytes, which the thread's own commands need more. */
const memoryToSave = 1024 ** 3;
/** A list of files from any other save can go unseen, so it counts only once it was there this long. */
const toldAfter = 60 * 60_000;
/**
 * A later save looks at everything again after these. The last one before T3 leaves a sandbox by
 * itself is never among them, but the one before a sandbox runs out of its time is: all its folders
 * are saved at once then, and reading everything would take the memory that its jobs need.
 */
export const QUICK = /^(turn|unattended):/;
export const isTold = (untold: ComputeBindingStatus["untold"], nowMs: number) =>
  untold === undefined || nowMs - untold.sinceMs >= toldAfter;

const hasLate = (result: ComputeCaptureResult) =>
  result.kind === "captured" && isLate(result.snapshot.leftOut);

/**
 * A snapshot nobody asked for. Whatever goes wrong, the thread keeps its last good one. `partly`
 * means that it had to leave some files, branches or stashes out, `late` that files of the `keep`
 * folder are still on their way, and `later` that a new try can go better by itself: it can once the
 * sandbox answers again.
 */
const captureQuietly = Effect.fn("ComputeSnapshots.captureQuietly")(function* (
  capture: Capture,
  { threadId, revision: bindingRevision }: ComputeBinding,
  clientRequestId: string,
) {
  const input = { threadId, bindingRevision, clientRequestId };
  return yield* capture({ kind: "t3", threadId }, input).pipe(
    Effect.map((result) => {
      if (hasLate(result)) return "late" as const;
      return result.kind === "captured" && (result.snapshot.refsLeft || result.snapshot.leftOut)
        ? ("partly" as const)
        : ("saved" as const);
    }),
    Effect.catchCause((cause) =>
      Effect.logInfo("Sandbox snapshot skipped", { threadId, cause }).pipe(
        Effect.as(
          cause.reasons.some(
            (reason) =>
              Cause.isFailReason(reason) &&
              (reason.error._tag !== "ComputeFailure" || reason.error.code === "unavailable"),
          )
            ? ("later" as const)
            : ("failed" as const),
        ),
      ),
    ),
  );
});

/** Saves again for the files that the one with this id left on their way. That one stays. */
const saveKeptOf = (
  capture: Capture,
  binding: ComputeBinding,
  clientRequestId: string,
  patience: Duration.Input,
) =>
  captureQuietly(capture, binding, `${clientRequestId}:kept`).pipe(
    Effect.map((result) => (result === "saved" ? result : ("partly" as const))),
    Effect.provideService(KeptPatience, patience),
  );

/** A snapshot that nobody asked for, and then one that waits for the `keep` folder if it has to. */
export const captureWithKept = (
  capture: Capture,
  binding: ComputeBinding,
  clientRequestId: string,
  patience: Duration.Input = PATIENT,
) =>
  captureQuietly(capture, binding, clientRequestId).pipe(
    Effect.filterOrElse(
      (first) => first !== "late",
      () => saveKeptOf(capture, binding, clientRequestId, patience),
    ),
  );

/**
 * Repeats a save while files of the `keep` folder are still on their way, for who leaves the sandbox
 * after it. The first one is written before it waits for them, and counts if the others fail.
 */
export const untilKept = <E, R>(save: Effect.Effect<ComputeCaptureResult, E, R>, times = 3) =>
  save.pipe(
    Effect.filterOrElse(
      (first) => !hasLate(first),
      (first) =>
        save.pipe(
          Effect.repeat({ while: hasLate, times: times - 1 }),
          Effect.provideService(KeptPatience, PATIENT),
          Effect.orElseSucceed(() => first),
        ),
    ),
  );

/** Ends once a sandbox no longer answers. */
export const silence = (store: Store, target: ComputeTargetRef) =>
  liveTarget(store, target).pipe(Effect.repeat(Schedule.spaced("5 seconds")), Effect.ignore);

/**
 * Saves every workspace in a sandbox and answers with the threads whose work is not all saved, also
 * the ones in `skip`. A sandbox that stops answering ends the wait. Only once every project is saved
 * does it wait for `keep` folders.
 */
export const saveAll = Effect.fn("ComputeSnapshots.saveAll")(function* (
  store: Store,
  capture: Capture,
  target: ComputeTargetRef,
  clientRequestId: string,
  skip: readonly ThreadId[] = [],
) {
  const bound = (yield* store.bindings.forTarget(target.targetId)).flatMap(
    ({ value: { binding } }) =>
      binding?.state === "bound" && sameTarget(binding.target, target) ? [binding] : [],
  );
  const silent = silence(store, target).pipe(Effect.as("later" as const));
  const first = yield* Effect.forEach(
    bound,
    (binding) =>
      (skip.includes(binding.threadId)
        ? Effect.succeed("failed" as const)
        : captureQuietly(capture, binding, clientRequestId)
      ).pipe(
        Effect.raceFirst(silent),
        Effect.map((result) => ({ binding, result })),
      ),
    { concurrency: "unbounded" },
  );
  const results = yield* Effect.forEach(
    first,
    ({ binding, result }) =>
      (result === "late"
        ? Effect.raceFirst(
            saveKeptOf(capture, binding, clientRequestId, PATIENT),
            Effect.as(silent, "partly" as const),
          )
        : Effect.succeed(result)
      ).pipe(Effect.map((result) => ({ binding, result }))),
    { concurrency: "unbounded" },
  );
  const saved = new Set(
    results.flatMap(({ binding, result }) => (result === "saved" ? [binding.workspaceId] : [])),
  );
  // A subagent that may not save shares its parent's workspace.
  return results.flatMap(({ binding, result }) =>
    result === "partly" || !saved.has(binding.workspaceId) ? [binding] : [],
  );
});

/** A save reads all files of a thread, and a sandbox that does so for many at once stops answering. */
const savesAtOnce = 2;

/**
 * Saves bound threads once after a start, in a line for each sandbox, as T3 may have stopped before
 * a turn's own save was done. Then in a long turn, and while files of a thread's `keep` folder are
 * still on their way, one thread of a sandbox at a time and only while nothing else there is saved or
 * waits for it, and through the last minutes of the sandbox.
 */
export const captureUnattended = Effect.fn("ComputeSnapshots.captureUnattended")(function* (
  store: Store,
  capture: Capture,
  sinceSave: (
    binding: ComputeBinding,
    status: ComputeBindingStatus,
  ) => Effect.Effect<"changed" | "unsure" | "nothing">,
) {
  const saved = new Set<string>();
  const early = new Set<string>();
  /** Whether the thread's save with this digest left files of the `keep` folder on their way. */
  const late = new Map<ThreadId, { readonly digest: string | null; readonly is: boolean }>();
  /** A wait for them that brought nothing new. Any later save makes them due again. */
  const stuck = new Map<
    ThreadId,
    { readonly savedAtMs: number | undefined; readonly untilMs: number }
  >();
  const isLateNow = Effect.fnUntraced(function* (binding: ComputeBinding) {
    const { threadId, workspaceId, snapshotDigest: digest } = binding;
    const known = late.get(threadId);
    if (known?.digest === digest) return known.is;
    // A turn's own save, or one from before a restart.
    const snapshot = digest ? (yield* store.snapshots.get(digest))?.value : undefined;
    const is = snapshot?.workspaceId === workspaceId && snapshot.kept?.older === "late";
    late.set(threadId, { digest, is });
    return is;
  });
  const running = new Map<ThreadId, string>();
  const nextAt = new Map<ThreadId, number>();
  const lines = new Map<
    string,
    { places: Semaphore.Semaphore; waiting: Map<ThreadId, "changed" | "unsure"> }
  >();

  const save = Effect.fnUntraced(
    function* (threadId: ThreadId, requestId = UNATTENDED, patience?: Duration.Input) {
      // While it waited, its turn may have saved it, or it moved.
      const status = (yield* store.bindings.get(threadId))?.value;
      if (status?.binding?.state !== "bound" || running.has(threadId)) return;
      const { binding } = status;
      running.set(threadId, binding.target.targetId);
      yield* Effect.gen(function* () {
        yield* liveTarget(store, binding.target);
        const now = yield* Clock.currentTimeMillis;
        const result =
          (yield* sinceSave(binding, status)) === "nothing"
            ? "saved"
            : yield* captureQuietly(capture, binding, `${requestId}${now}`).pipe(
                Effect.provideService(KeptPatience, patience ?? (yield* KeptPatience)),
              );
        if (result !== "later") saved.add(threadId);
        const after = (yield* store.bindings.get(threadId))?.value;
        const digest = after?.binding?.snapshotDigest ?? null;
        if (result !== "later") late.set(threadId, { digest, is: result === "late" });
        const endedAtMs = yield* Clock.currentTimeMillis;
        const wait = Math.max(result === "later" ? 0 : betweenSaves, 10 * (endedAtMs - now));
        nextAt.set(threadId, endedAtMs + wait);
        if (patience !== undefined && digest === binding.snapshotDigest)
          stuck.set(threadId, {
            savedAtMs: after?.savedAtMs,
            untilMs: endedAtMs + Math.max(betweenSaves, wait),
          });
      }).pipe(Effect.ensuring(Effect.sync(() => running.delete(threadId))));
    },
    (effect) => Effect.ignore(effect),
  );

  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const joined: Array<NonNullable<ReturnType<typeof lines.get>>> = [];
    const between = new Map<string, { threadId: ThreadId; dueAtMs: number }>();
    const waiting = new Map<string, ThreadId>();
    const ending = new Map<string, ThreadId[]>();
    const starting = new Set<string>();
    yield* Effect.forEach(
      yield* store.bindings.active(),
      Effect.fnUntraced(function* ({ value: status }) {
        const { threadId, binding } = status;
        if (binding?.state !== "bound") return;
        const target = yield* liveTarget(store, binding.target).pipe(Effect.option);
        if (target._tag === "None") return;
        const { targetId } = binding.target;
        const { expiresAtMs, sample } = target.value.value;
        const left = expiresAtMs === null ? Infinity : expiresAtMs - STOP_AHEAD_MS - now;
        // The longest save has to be done in time too. The ones after it only add what is new.
        const first = `${threadId} ${targetId}`;
        if (left > longestSave) early.delete(first);
        const starts = left <= longestSave && !early.has(first);
        if (running.has(threadId)) return;
        if (left > lastMinutes && !starts && saved.has(threadId)) {
          const dueAtMs = Math.max(
            (status.savedAtMs ?? 0) + betweenSaves,
            nextAt.get(threadId) ?? 0,
          );
          const hasMemory = (sample?.available.memoryBytes ?? 0) >= memoryToSave;
          if (
            left > longestSave &&
            dueAtMs <= now &&
            dueAtMs < (between.get(targetId)?.dueAtMs ?? Infinity) &&
            hasMemory &&
            (yield* sinceSave(binding, status)) === "changed"
          )
            between.set(targetId, { threadId, dueAtMs });
          const last = stuck.get(threadId);
          if (last && last.savedAtMs === status.savedAtMs && last.untilMs > now) return;
          if (!(yield* isLateNow(binding))) return;
          if (left <= longestSave)
            ending.set(targetId, [...(ending.get(targetId) ?? []), threadId]);
          // In a turn, its own saves go first.
          else if (hasMemory && (yield* sinceSave(binding, status)) !== "changed")
            waiting.set(targetId, waiting.get(targetId) ?? threadId);
          return;
        }
        if (starts) early.add(first);
        const line = lines.get(targetId) ?? {
          places: Semaphore.makeUnsafe(savesAtOnce),
          waiting: new Map(),
        };
        lines.set(targetId, line);
        if (left <= longestSave) {
          line.waiting.delete(threadId);
          starting.add(targetId);
          // Not awaited: a sandbox that hangs must not use up another one's last minutes.
          yield* save(threadId).pipe(Effect.forkChild);
          return;
        }
        if (line.waiting.has(threadId)) return;
        const found = yield* sinceSave(binding, status);
        if (found === "nothing") return void saved.add(threadId);
        line.waiting.set(threadId, found);
        joined.push(line);
      }),
      { discard: true },
    );
    for (const [targetId, { threadId }] of between)
      if (!lines.get(targetId)?.waiting.size && ![...running.values()].includes(targetId))
        yield* save(threadId, BETWEEN).pipe(Effect.forkChild);
    for (const [targetId, threadId] of waiting)
      if (
        !between.has(targetId) &&
        !lines.get(targetId)?.waiting.size &&
        ![...running.values()].includes(targetId)
      )
        yield* save(threadId, UNATTENDED, "2 minutes").pipe(Effect.forkChild);
    // Once every thread there has its save, and with time left for one more of each.
    for (const [targetId, threads] of ending)
      if (!starting.has(targetId) && ![...running.values()].includes(targetId))
        for (const threadId of threads)
          yield* save(threadId, UNATTENDED, "2 minutes").pipe(Effect.forkChild);
    for (const { places, waiting } of joined)
      yield* Effect.suspend(() => {
        const [next] = [...waiting].find(([, found]) => found === "changed") ?? [...waiting.keys()];
        if (next === undefined) return Effect.void;
        waiting.delete(next);
        return save(next);
      }).pipe(places.withPermit, Effect.forkChild);
  });
  yield* pass.pipe(
    publicResult,
    Effect.catch(({ code }) => Effect.logWarning("Sandbox snapshots deferred", { code })),
    Effect.repeat(Schedule.spaced("30 seconds")),
  );
});
