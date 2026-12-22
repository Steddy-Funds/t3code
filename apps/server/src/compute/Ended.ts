import type { ComputeBindingStatus, ComputeSandboxTarget, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { allowance, readChoices } from "./Allowance.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import { fingerprint, lineage, sameTarget, type Store } from "./Core.ts";
import { stopReason } from "./Reclaim.ts";

/** How late the last answer of a sandbox can be that then ran to its end. */
const answersWithin = 3 * 60_000;

const reasonOf = (
  receipts: ReadonlyArray<ComputeReceipt>,
  target: ComputeSandboxTarget | undefined,
  now: number,
): NonNullable<ComputeBindingStatus["ended"]> => {
  const stop = receipts.find(({ verb, state }) => verb === "stop" && state !== "failed");
  if (stop) return { reason: stopReason(stop) ?? "stopped", atMs: stop.updatedAtMs };
  const { expiresAtMs = null, lastPingAtMs = null } = target ?? {};
  return expiresAtMs !== null &&
    expiresAtMs <= now &&
    (lastPingAtMs ?? 0) >= expiresAtMs - answersWithin
    ? { reason: "time", atMs: expiresAtMs }
    : { reason: "gone" };
};

/** Why a thread's sandbox ended, and whether the thread goes on in a new one by itself. */
export const readEnded = Effect.fn("ComputeController.readEnded")(function* (
  store: Store,
  threadId: ThreadId,
  bound: NonNullable<ComputeBindingStatus["binding"]>["target"],
  target: ComputeSandboxTarget | undefined,
) {
  const now = yield* Clock.currentTimeMillis;
  const receipts = (yield* store.operations.ofTarget(bound.targetId)).flatMap(({ value }) =>
    value.target && sameTarget(value.target, bound) ? [value] : [],
  );
  const ended = reasonOf(receipts, target, now);
  // One that a person made or chose is not replaced without them.
  const creator = receipts.find(({ verb }) => verb === "create");
  const own =
    creator?.threadId &&
    creator.namespace === fingerprint(["thread", creator.threadId]) &&
    (yield* lineage(store, threadId)).has(creator.threadId);
  const found = own ? yield* readChoices(store) : null;
  if (!found || now < found.budget.policy.startsAtMs) return { ended };
  let first = null;
  for (const { rate } of found.choices) {
    const { problem } = {
      problem: null,
      ...(yield* allowance(store, threadId, found.budget, rate)),
    };
    if (!problem) return { ended, continues: true };
    first ??= problem;
  }
  return first ? { ended, cannotContinue: first } : { ended };
});
