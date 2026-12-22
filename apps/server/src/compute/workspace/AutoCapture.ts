import type { ComputeBinding } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { ComputeService } from "../ComputeService.ts";
import { publicResult, type Store } from "../Core.ts";
import { liveTarget } from "../Routing.ts";

type Capture = ComputeService["Service"]["capture"];

const lastMinutes = 5 * 60_000;

/** A snapshot nobody asked for. Whatever goes wrong, the thread keeps its last good one. */
export const captureQuietly = Effect.fn("ComputeSnapshots.captureQuietly")(function* (
  capture: Capture,
  { threadId, revision: bindingRevision }: ComputeBinding,
  clientRequestId: string,
) {
  yield* capture({ kind: "thread", threadId }, { threadId, bindingRevision, clientRequestId }).pipe(
    Effect.timeout("10 minutes"),
    Effect.catchCause((cause) => Effect.logInfo("Sandbox snapshot skipped", { threadId, cause })),
  );
});

/**
 * Saves bound threads through the last minutes of their sandbox, also in the middle of a turn, and
 * once after a start: the server may have stopped before a turn's own snapshot was done.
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
        saved.add(threadId);
        running.add(threadId);
        // Not awaited: a sandbox that hangs must not use up another one's last minutes.
        yield* captureQuietly(capture, binding, `unattended:${now}`).pipe(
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
