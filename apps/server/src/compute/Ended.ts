import type { ComputeBindingStatus, ComputeSandboxTarget, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { choiceOf, goesOn, otherChoices } from "./Allowance.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import { madeByThread, pickedProvider, sameTarget } from "./Core.ts";
import { stopReason } from "./Reclaim.ts";
import type { ControllerPorts } from "./Routing.ts";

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
  ports: ControllerPorts,
  threadId: ThreadId,
  bound: NonNullable<ComputeBindingStatus["binding"]>["target"],
  target: ComputeSandboxTarget | undefined,
) {
  const { store } = ports;
  const now = yield* Clock.currentTimeMillis;
  const receipts = (yield* store.operations.ofTarget(bound.targetId)).flatMap(({ value }) =>
    value.target && sameTarget(value.target, bound) ? [value] : [],
  );
  const ended = reasonOf(receipts, target, now);
  // One that a person made is not replaced without them.
  const creator = receipts.find(({ verb }) => verb === "create");
  const next = creator && madeByThread(creator) ? yield* goesOn(ports, threadId) : null;
  if (!next) return { ended };
  if (!("problem" in next)) return { ended, continues: true, next: choiceOf(next) };
  const cannotContinue = next.problem;
  const { reason } = cannotContinue;
  // Those are the thread's own modes, which no other provider changes.
  const picked =
    reason === "access_mode" || reason === "interaction_mode"
      ? null
      : yield* pickedProvider(store, threadId);
  const others = picked ? yield* otherChoices(ports, threadId, picked) : [];
  return { ended, cannotContinue, ...(others.length && { otherChoices: others }) };
});
