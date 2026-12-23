import type { ComputeBindingStatus, ComputeSandboxTarget } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { choiceOf, goesOn, otherChoices } from "./Allowance.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import { madeByThread, pickedProvider, sameTarget, type Store } from "./Core.ts";
import { STOP_AHEAD_MS } from "./Drivers.ts";
import { isGivenUp } from "./Placement.ts";
import { stopReason } from "./Reclaim.ts";
import type { ControllerPorts } from "./Routing.ts";

/** How long before its time the last answer of a sandbox can be that ran until it was stopped. */
const answersWithin = STOP_AHEAD_MS + 3 * 60_000;
/** A provider with a bad hour would use up the starts of a thread nobody watches. */
const AGAIN_WITHIN_MS = 60 * 60_000;

type Bound = NonNullable<ComputeBindingStatus["binding"]>["target"];

const receiptsOf = (store: Store, bound: Bound) =>
  Effect.map(store.operations.ofTarget(bound.targetId), (rows) =>
    rows.flatMap(({ value }) => (value.target && sameTarget(value.target, bound) ? [value] : [])),
  );

/**
 * Whether a sandbox that is lost now is the second in a row: the thread got it less than an hour
 * before, for one that had not answered or was gone. Only a person has it replaced then.
 */
export const isLostAgain = (
  continued: ComputeBindingStatus["continued"],
  target: ComputeSandboxTarget | undefined,
  now: number,
) =>
  (continued?.silent !== undefined || continued?.unexplained === true) &&
  (target?.silentSinceMs ?? now) - continued.atMs < AGAIN_WITHIN_MS;

const reasonOf = (
  receipts: ReadonlyArray<ComputeReceipt>,
  target: ComputeSandboxTarget | undefined,
  now: number,
): NonNullable<ComputeBindingStatus["ended"]> => {
  const stop = receipts.find(({ verb, state }) => verb === "stop" && state !== "failed");
  if (stop) return { reason: stopReason(stop) ?? "stopped", atMs: stop.updatedAtMs };
  if (target && isGivenUp(target, now))
    return { reason: "gone", silentSinceMs: target.silentSinceMs };
  const { expiresAtMs = null, lastPingAtMs = null } = target ?? {};
  return expiresAtMs !== null &&
    expiresAtMs - STOP_AHEAD_MS <= now &&
    (lastPingAtMs ?? 0) >= expiresAtMs - answersWithin
    ? { reason: "time", atMs: expiresAtMs }
    : { reason: "gone" };
};

/** Whether T3 can't tell why a sandbox ended. */
export const isUnexplained = Effect.fn("ComputeController.isUnexplained")(function* (
  store: Store,
  bound: Bound,
) {
  const target = (yield* store.targets.get(bound.targetId))?.value;
  const now = yield* Clock.currentTimeMillis;
  const { reason, silentSinceMs } = reasonOf(yield* receiptsOf(store, bound), target, now);
  // One that T3 gave up is `gone` too, but there T3 knows why.
  return reason === "gone" && silentSinceMs === undefined;
});

/** Why a thread's sandbox ended, and whether the thread goes on in a new one by itself. */
export const readEnded = Effect.fn("ComputeController.readEnded")(function* (
  ports: ControllerPorts,
  { threadId, binding, continued }: ComputeBindingStatus,
  bound: Bound,
  target: ComputeSandboxTarget | undefined,
  /** A person asked for the next one. */
  asked: boolean,
) {
  const { store } = ports;
  const now = yield* Clock.currentTimeMillis;
  const receipts = yield* receiptsOf(store, bound);
  // Its sandbox did not stop, so there is no time when it did.
  const emptied = binding?.emptiedAtMs !== undefined;
  const end = emptied ? { reason: "idle" as const } : reasonOf(receipts, target, now);
  const again = end.reason === "gone" && isLostAgain(continued, target, now);
  const ended = { ...end, ...(again && { again }) };
  // One that a person made is not replaced without them.
  const creator = receipts.find(({ verb }) => verb === "create");
  const next =
    asked || emptied || (creator && madeByThread(creator)) ? yield* goesOn(ports, threadId) : null;
  if (!next) return { ended };
  const fails = "problem" in next;
  const here = fails ? yield* pickedProvider(store, threadId) : next.adapter.adapterId;
  const others = yield* otherChoices(ports, threadId, here);
  return {
    ended,
    ...(fails ? { cannotContinue: next.problem } : { continues: true, next: choiceOf(next) }),
    ...(others.length && { otherChoices: others }),
  };
});
