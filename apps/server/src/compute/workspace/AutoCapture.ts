import type { ComputeBinding } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { ComputeService } from "../ComputeService.ts";
import { publicResult, type Store } from "../Core.ts";
import { liveTarget } from "../Routing.ts";

type Capture = ComputeService["Service"]["capture"];

const lastMinutes = 5 * 60_000;

/**
 * A snapshot nobody asked for. Whatever goes wrong, the thread keeps its last good one. `partly`
 * means that some branches or stashes did not fit, and `later` that a new try can go better by
 * itself: it can once the sandbox answers again.
 */
export const captureQuietly = Effect.fn("ComputeSnapshots.captureQuietly")(function* (
  capture: Capture,
  { threadId, revision: bindingRevision }: ComputeBinding,
  clientRequestId: string,
) {
  const input = { threadId, bindingRevision, clientRequestId };
  return yield* capture({ kind: "thread", threadId }, input).pipe(
    Effect.timeout("10 minutes"),
    Effect.map((result) =>
      result.kind === "captured" && result.snapshot.refsLeft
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
        const ending = expiresAtMs !== null && expiresAtMs - now <= lastMinutes;
        if (running.has(threadId) || (!ending && saved.has(threadId))) return;
        running.add(threadId);
        // Not awaited: a sandbox that hangs must not use up another one's last minutes.
        yield* captureQuietly(capture, binding, `unattended:${now}`).pipe(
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
