// A sandbox T3 started runs on while it is in use. Its next hour is paid for first, and its provider
// asked then, so what is left after a crash or a lost answer is one that has paid for more time than
// it has. The next look asks for that again and pays nothing.
import {
  ComputeGrantId,
  ComputeHoldId,
  type ComputeBudgetPolicy,
  type ComputeFailure,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeTargetRef,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { charge } from "./Accounting.ts";
import { capProblem } from "./Allowance.ts";
import type { ComputeQuote, ComputeReceipt } from "./ComputeReceipt.ts";
import {
  endingAt,
  failure,
  fingerprint,
  publicResult,
  ref,
  refused,
  required,
  sameTarget,
  START,
  written,
} from "./Core.ts";
import { LEFT_IN_USE, LONGEST, retryAfter, SILENT_FOR, STEP } from "./Limits.ts";
import { costMicros } from "./Placement.ts";
import { getAdapter, route, transport, type ControllerPorts } from "./Routing.ts";

const WORTHWHILE = 60_000;

/** Why sandboxes in use get no more time, by their target. */
export type Refusals = Map<string, ComputeStartProblem>;
export const refusalKey = (target: ComputeTargetRef) => fingerprint(ref(target));

/** How long a sandbox may run at most, or null for one whose end somebody chose. */
export const latestEnd = (
  policy: ComputeBudgetPolicy | undefined,
  { adapterId, clientRequestId, createdAtMs }: ComputeReceipt,
) =>
  policy &&
  adapterId &&
  clientRequestId.startsWith(START) &&
  policy.createWithoutAsking?.includes(adapterId)
    ? Math.min(createdAtMs + Math.min(LONGEST, policy.maxTtlSeconds * 1000), policy.endsAtMs)
    : null;

const quoteUntil = (quote: ComputeQuote, createdAtMs: number, validUntilMs: number) => {
  const ttlSeconds = Math.ceil((validUntilMs - createdAtMs) / 1000);
  const reservedMicros = costMicros(quote.hourlyMicros, ttlSeconds);
  return { ...quote, ttlSeconds, reservedMicros, validUntilMs };
};

export function extension(ports: ControllerPorts, refusals: Refusals) {
  const { store } = ports;
  const asking = new Set<string>();
  const retryAt = new Map<string, number>();

  const holdOf = ({ operationId }: ComputeReceipt) =>
    Effect.map(store.holds.get(ComputeHoldId.make(operationId)), (row) =>
      row && row.value.state !== "released" ? row : null,
    );

  /** Pays for more time, or says what is in the way. Null for one whose end somebody chose. */
  const pay = Effect.fn("ComputeExtension.pay")(function* (
    target: ComputeSandboxTarget,
    { operationId }: ComputeReceipt,
  ) {
    const { value: receipt, version } = yield* required(yield* store.operations.get(operationId));
    const { value: budget } = yield* required(yield* store.budget.get(1), "policy");
    const right = yield* store.grants.get(ComputeGrantId.make(operationId));
    const { quote, createdAtMs, namespace } = receipt;
    const latest = latestEnd(budget.policy, receipt);
    if (!quote || !latest || !target.expiresAtMs || !right || right.value.revokedAtMs !== null)
      return null;
    // A right the setting gave follows the limits, which may have been raised since.
    const grant = right.value;
    const rightEndsAtMs = grant.issuer === "setting" ? Infinity : grant.expiresAtMs;
    const hold = yield* holdOf(receipt);
    const endsAtMs = Math.min(target.expiresAtMs, hold?.value.expiresAtMs ?? Infinity);
    const untilMs = Math.min(endsAtMs + STEP, latest, rightEndsAtMs);
    if (untilMs - endsAtMs < WORTHWHILE) {
      if (latest === budget.policy.endsAtMs)
        return { problem: { reason: "limits_ended", limitsEndAtMs: latest } as const };
      const canBeRaised = budget.policy.maxTtlSeconds * 1000 < LONGEST && latest <= rightEndsAtMs;
      return { problem: { reason: canBeRaised ? "time_limit" : "other" } as const };
    }
    if (untilMs > quote.validUntilMs) {
      const next = quoteUntil(quote, createdAtMs, untilMs);
      const added = next.reservedMicros - quote.reservedMicros;
      const problem = capProblem(budget, added);
      if (problem) return { problem };
      yield* charge(store, added, "reserve");
      yield* charge(store, added, "commit");
      yield* written(yield* store.operations.replace({ ...receipt, quote: next }, version));
    }
    if (grant.expiresAtMs < untilMs)
      yield* written(
        yield* store.grants.replace({ ...grant, expiresAtMs: latest }, right.version),
      );
    const adapter = yield* getAdapter(store, target.adapterId, "create");
    const rights = {
      namespace,
      runtimeMode: "full-access",
      interactionMode: "default",
    } as const;
    return { untilMs, route: route(adapter, rights, operationId) };
  });

  const giveBack = Effect.fn("ComputeExtension.giveBack")(function* (
    { targetId }: ComputeTargetRef,
    { operationId }: ComputeReceipt,
  ) {
    const { value: receipt, version } = yield* required(yield* store.operations.get(operationId));
    const endsAtMs = (yield* store.targets.get(targetId))?.value.expiresAtMs;
    const { quote, createdAtMs } = receipt;
    if (!quote || !endsAtMs || quote.validUntilMs <= endsAtMs) return;
    const next = quoteUntil(quote, createdAtMs, endsAtMs);
    yield* charge(store, quote.reservedMicros - next.reservedMicros, "refund");
    yield* written(yield* store.operations.replace({ ...receipt, quote: next }, version));
  });

  const record = Effect.fn("ComputeExtension.record")(function* (
    target: ComputeTargetRef,
    receipt: ComputeReceipt,
    untilMs: number,
  ) {
    const row = yield* required(yield* store.targets.get(target.targetId), "provider");
    if (sameTarget(row.value, target) && (row.value.expiresAtMs ?? untilMs) < untilMs)
      yield* written(yield* store.targets.replace(endingAt(row.value, untilMs), row.version));
    const hold = yield* holdOf(receipt);
    if (hold && hold.value.expiresAtMs < untilMs)
      yield* written(
        yield* store.holds.replace({ ...hold.value, expiresAtMs: untilMs }, hold.version),
      );
  });

  const ask = Effect.fn("ComputeExtension.ask")(function* (
    target: ComputeSandboxTarget,
    receipt: ComputeReceipt,
  ) {
    const paid = yield* store.transaction(pay(target, receipt));
    if (!paid || "problem" in paid) return paid?.problem ?? null;
    const { untilMs, route } = paid;
    yield* transport(ports, target.environmentId)
      .extend(route, ref(target), untilMs)
      .pipe(
        Effect.timeoutOrElse({
          duration: "1 minute",
          orElse: () => Effect.fail(failure("outcome_unknown", "provider")),
        }),
        Effect.tapError((error) =>
          refused(error) ? store.transaction(giveBack(target, receipt)) : Effect.void,
        ),
      );
    yield* store.transaction(record(target, receipt, untilMs));
    return null;
  }, publicResult);

  /** Gives one that is in use now another hour in time. It never fails, and asks again later. */
  return Effect.fn("ComputeExtension.extend")(function* (
    target: ComputeSandboxTarget,
    receipt: ComputeReceipt,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = refusalKey(target);
    if (target.expiresAtMs === null || target.expiresAtMs - now >= LEFT_IN_USE) {
      refusals.delete(key);
      return;
    }
    if (now - (target.lastPingAtMs ?? 0) > SILENT_FOR) return;
    if (asking.has(key) || now < (retryAt.get(key) ?? 0)) return;
    asking.add(key);
    yield* ask(target, receipt).pipe(
      Effect.catch((error: ComputeFailure) =>
        Effect.logWarning("Sandbox in use got no more time", {
          targetId: target.targetId,
          code: error.code,
        }).pipe(
          Effect.tap(() => Effect.sync(() => retryAt.set(key, now + retryAfter))),
          Effect.as({
            reason: error.reason === "signed_out" ? "signed_out" : "other",
          } satisfies ComputeStartProblem),
        ),
      ),
      Effect.map((problem) => (problem ? refusals.set(key, problem) : refusals.delete(key))),
      Effect.ensuring(Effect.sync(() => asking.delete(key))),
      Effect.forkChild,
    );
  });
}
