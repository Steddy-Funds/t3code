import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeSandboxTarget,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { choiceOf, goesOn, otherChoices } from "./Allowance.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import { madeByThread, pickedProvider, sameTarget, STOP_FAILED_MS } from "./Core.ts";
import { STOP_AHEAD_MS } from "./Drivers.ts";
import { isGivenUp } from "./Placement.ts";
import { stopReason } from "./Reclaim.ts";
import type { ControllerPorts } from "./Routing.ts";

/** How long before its time the last answer of a sandbox can be that ran until it was stopped. */
const answersWithin = STOP_AHEAD_MS + 3 * 60_000;
/** A provider with a bad hour would use up the starts of a thread nobody watches. */
const AGAIN_WITHIN_MS = 60 * 60_000;

/**
 * Whether a sandbox that stays silent is the second in a row: the thread got it less than an hour
 * before, for one that had not answered. Only a person has it replaced then.
 */
export const isSilentAgain = (
  continued: ComputeBindingStatus["continued"],
  target: ComputeSandboxTarget | undefined,
  now: number,
) =>
  continued?.silent !== undefined &&
  (target?.silentSinceMs ?? now) - continued.atMs < AGAIN_WITHIN_MS;

const reasonOf = (
  receipts: ReadonlyArray<ComputeReceipt>,
  target: ComputeSandboxTarget | undefined,
  now: number,
): NonNullable<ComputeBindingStatus["ended"]> => {
  const silentSinceMs = target && isGivenUp(target, now) ? target.silentSinceMs : null;
  // One that it answered long after has failed, also where what the provider said was lost.
  const stop = receipts.find(
    ({ verb, state, updatedAtMs }) =>
      verb === "stop" &&
      state !== "failed" &&
      (silentSinceMs === null || silentSinceMs - updatedAtMs < STOP_FAILED_MS),
  );
  if (stop) return { reason: stopReason(stop) ?? "stopped", atMs: stop.updatedAtMs };
  if (silentSinceMs !== null) return { reason: "gone", silentSinceMs };
  const { expiresAtMs = null, lastPingAtMs = null } = target ?? {};
  return expiresAtMs !== null &&
    expiresAtMs - STOP_AHEAD_MS <= now &&
    (lastPingAtMs ?? 0) >= expiresAtMs - answersWithin
    ? { reason: "time", atMs: expiresAtMs }
    : { reason: "gone" };
};

/** Why a thread's sandbox ended, and whether the thread goes on in a new one by itself. */
export const readEnded = Effect.fn("ComputeController.readEnded")(function* (
  ports: ControllerPorts,
  { threadId, binding, continued }: ComputeBindingStatus,
  bound: ComputeBinding["target"],
  target: ComputeSandboxTarget | undefined,
  /** A person asked for the next one. */
  asked: boolean,
) {
  const { store } = ports;
  const now = yield* Clock.currentTimeMillis;
  const receipts = (yield* store.operations.ofTarget(bound.targetId)).flatMap(({ value }) =>
    value.target && sameTarget(value.target, bound) ? [value] : [],
  );
  // Its sandbox did not stop, so there is no time when it did.
  const emptied = binding?.emptiedAtMs !== undefined;
  const end = emptied ? { reason: "idle" as const } : reasonOf(receipts, target, now);
  const again = "silentSinceMs" in end && isSilentAgain(continued, target, now);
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
