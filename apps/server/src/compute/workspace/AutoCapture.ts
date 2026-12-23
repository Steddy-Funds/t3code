import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeTargetRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { ComputeService } from "../ComputeService.ts";
import { publicResult, sameTarget, type Store } from "../Core.ts";
import { STOP_AHEAD_MS } from "../Drivers.ts";
import { liveTarget } from "../Routing.ts";

type Capture = ComputeService["Service"]["capture"];

/** No save may take longer, unless a person asked for it. */
export const longestSave = 10 * 60_000;
const lastMinutes = 5 * 60_000;
/** T3's saves at a turn's end and when a person stops a sandbox, who see what was left out. */
export const ASKED = /^(turn|stop|stop-again):/;
export const RECLAIM = "reclaim:";
export const EMPTY = "empty:";
export const UNATTENDED = "unattended:";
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

/**
 * A snapshot nobody asked for. Whatever goes wrong, the thread keeps its last good one. `partly`
 * means that it had to leave some files, branches or stashes out, and `later` that a new try can go
 * better by itself: it can once the sandbox answers again.
 */
export const captureQuietly = Effect.fn("ComputeSnapshots.captureQuietly")(function* (
  capture: Capture,
  { threadId, revision: bindingRevision }: ComputeBinding,
  clientRequestId: string,
) {
  const input = { threadId, bindingRevision, clientRequestId };
  return yield* capture({ kind: "t3", threadId }, input).pipe(
    Effect.map((result) =>
      result.kind === "captured" && (result.snapshot.refsLeft || result.snapshot.leftOut)
        ? ("partly" as const)
        : ("saved" as const),
    ),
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

/** Ends once a sandbox no longer answers. */
export const silence = (store: Store, target: ComputeTargetRef) =>
  liveTarget(store, target).pipe(Effect.repeat(Schedule.spaced("5 seconds")), Effect.ignore);

/**
 * Saves every workspace in a sandbox and answers with the threads whose work is not all saved, also
 * the ones in `skip`. A sandbox that stops answering ends the wait.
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
  const results = yield* Effect.forEach(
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
  const saved = new Set(
    results.flatMap(({ binding, result }) => (result === "saved" ? [binding.workspaceId] : [])),
  );
  // A subagent that may not save shares its parent's workspace.
  return results.flatMap(({ binding, result }) =>
    result === "partly" || !saved.has(binding.workspaceId) ? [binding] : [],
  );
});

/**
 * Saves bound threads through the last minutes of their sandbox, also in the middle of a turn, and
 * once after a start: the server may have stopped before a turn's own snapshot was done. T3 may
 * still be connecting to the sandbox then, so that one waits until it answers.
 */
export const captureUnattended = Effect.fn("ComputeSnapshots.captureUnattended")(function* (
  store: Store,
  capture: Capture,
) {
  const saved = new Set<string>();
  const early = new Set<string>();
  const running = new Set<string>();
  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      yield* store.bindings.active(),
      Effect.fnUntraced(function* ({ value: { threadId, binding } }) {
        if (binding?.state !== "bound") return;
        const target = yield* liveTarget(store, binding.target).pipe(Effect.option);
        if (target._tag === "None") return;
        const { expiresAtMs } = target.value.value;
        const left = expiresAtMs === null ? Infinity : expiresAtMs - STOP_AHEAD_MS - now;
        // The longest save has to be done in time too. The ones after it only add what is new.
        const first = `${threadId} ${binding.target.targetId}`;
        if (left > longestSave) early.delete(first);
        const starts = left <= longestSave && !early.has(first);
        if (running.has(threadId) || (left > lastMinutes && !starts && saved.has(threadId))) return;
        if (starts) early.add(first);
        running.add(threadId);
        // Not awaited: a sandbox that hangs must not use up another one's last minutes.
        yield* captureQuietly(capture, binding, `${UNATTENDED}${now}`).pipe(
          Effect.tap((result) => Effect.sync(() => result === "later" || saved.add(threadId))),
          Effect.ensuring(Effect.sync(() => running.delete(threadId))),
          Effect.forkChild,
        );
      }),
      { discard: true },
    );
  });
  yield* pass.pipe(
    publicResult,
    Effect.catch(({ code }) => Effect.logWarning("Sandbox snapshots deferred", { code })),
    Effect.repeat(Schedule.spaced("30 seconds")),
  );
});
