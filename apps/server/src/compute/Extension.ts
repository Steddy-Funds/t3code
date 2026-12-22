// A sandbox T3 started runs on while it is in use. Its next hour is paid for first, and its provider
// asked then, so what is left after a crash or a lost answer is one that has paid for more time than
// it has. The next look asks for that again and pays nothing.
import {
  ComputeGrantId,
  ComputeHoldId,
  type ComputeBudget,
  type ComputeFailure,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeTargetRef,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { currentBudget, requote } from "./Accounting.ts";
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
  type Store,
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
  budget: ComputeBudget | undefined,
  { adapterId, clientRequestId, createdAtMs }: ComputeReceipt,
) => {
  const policy = budget?.policy;
  // What runs on after a month counts in the next one.
  const endsAtMs = budget?.monthlyFromMs === undefined ? policy?.endsAtMs : undefined;
  return policy &&
    adapterId &&
    clientRequestId.startsWith(START) &&
    policy.createWithoutAsking?.includes(adapterId)
    ? Math.min(createdAtMs + Math.min(LONGEST, policy.maxTtlSeconds * 1000), endsAtMs ?? Infinity)
    : null;
};

const holdOf = (store: Store, { operationId }: ComputeReceipt) =>
  Effect.map(store.holds.get(ComputeHoldId.make(operationId)), (row) =>
    row && row.value.state !== "released" ? row : null,
  );

const quoteUntil = (quote: ComputeQuote, createdAtMs: number, validUntilMs: number) => {
  const ttlSeconds = Math.ceil((validUntilMs - createdAtMs) / 1000);
  const reservedMicros = costMicros(quote.hourlyMicros, ttlSeconds);
  return { ...quote, ttlSeconds, reservedMicros, validUntilMs };
};

/** The next time it would get, or what is in the way. Null for one whose end somebody chose. */
const moreTime = Effect.fn("ComputeExtension.moreTime")(function* (
  store: Store,
  { adapterId, expiresAtMs }: ComputeSandboxTarget,
  receipt: ComputeReceipt,
) {
  const { value: budget } = yield* required(yield* currentBudget(store), "policy");
  const right = yield* store.grants.get(ComputeGrantId.make(receipt.operationId));
  const { quote, createdAtMs, unsettled } = receipt;
  const latest = latestEnd(budget, receipt);
  if (!quote || !latest || !expiresAtMs || !right || right.value.revokedAtMs !== null) return null;
  // Its money was counted already, so it has ended. One that costs nothing never has the mark.
  if (quote.reservedMicros > 0 && !unsettled) return null;
  const grant = right.value;
  const rightEndsAtMs = grant.issuer === "setting" ? Infinity : grant.expiresAtMs;
  const hold = yield* holdOf(store, receipt);
  const endsAtMs = Math.min(expiresAtMs, hold?.value.expiresAtMs ?? Infinity);
  const untilMs = Math.min(endsAtMs + STEP, latest, rightEndsAtMs);
  if (untilMs - endsAtMs < WORTHWHILE) {
    if (budget.monthlyFromMs === undefined && latest === budget.policy.endsAtMs)
      return { problem: { reason: "limits_ended", limitsEndAtMs: latest } as const };
    const canBeRaised = budget.policy.maxTtlSeconds * 1000 < LONGEST && latest <= rightEndsAtMs;
    return { problem: { reason: canBeRaised ? "time_limit" : "other" } as const };
  }
  if (untilMs <= quote.validUntilMs) return { untilMs, before: quote, next: null };
  const next = quoteUntil(quote, createdAtMs, untilMs);
  const problem = capProblem(budget, adapterId, next.reservedMicros - quote.reservedMicros);
  return problem ? { problem } : { untilMs, before: quote, next };
});

/** Whether a sandbox that is in use runs on past its end. Its provider may still refuse. */
export const getsMoreTime = Effect.fn("ComputeExtension.getsMoreTime")(function* (
  store: Store,
  refusals: Refusals,
  target: ComputeSandboxTarget,
  receipt: ComputeReceipt,
) {
  if (refusals.has(refusalKey(target))) return false;
  const more = yield* moreTime(store, target, receipt);
  return more?.before !== undefined;
});

export function extension(ports: ControllerPorts, refusals: Refusals) {
  const { store } = ports;
  const asking = new Set<string>();
  const retryAt = new Map<string, number>();

  /**
   * A right the setting gave follows the limits, which may have been raised since. It does so before
   * more time is due, since a command ends with the right it was started by.
   */
  const follow = Effect.fn("ComputeExtension.follow")(function* (receipt: ComputeReceipt) {
    const right = yield* store.grants.get(ComputeGrantId.make(receipt.operationId));
    if (right?.value.issuer !== "setting" || right.value.revokedAtMs !== null) return;
    const latest = latestEnd((yield* currentBudget(store))?.value, receipt);
    if (latest && right.value.expiresAtMs < latest)
      yield* written(
        yield* store.grants.replace({ ...right.value, expiresAtMs: latest }, right.version),
      );
  });

  /** Pays for more time, or says what is in the way. Null for one whose end somebody chose. */
  const pay = Effect.fn("ComputeExtension.pay")(function* (
    target: ComputeSandboxTarget,
    { operationId }: ComputeReceipt,
  ) {
    const { value: receipt, version } = yield* required(yield* store.operations.get(operationId));
    const more = yield* moreTime(store, target, receipt);
    if (!more?.before) return more && { problem: more.problem };
    const { untilMs, before, next } = more;
    if (next) yield* requote(store, { value: receipt, version }, next);
    const adapter = yield* getAdapter(store, target.adapterId, "create");
    const rights = {
      namespace: receipt.namespace,
      runtimeMode: "full-access",
      interactionMode: "default",
    } as const;
    return { untilMs, before, route: route(adapter, rights, operationId) };
  });

  /** Only what this try paid. An earlier one may have worked, though its answer was lost. */
  const giveBack = Effect.fn("ComputeExtension.giveBack")(function* (
    { operationId }: ComputeReceipt,
    before: ComputeQuote,
  ) {
    const { value: receipt, version } = yield* required(yield* store.operations.get(operationId));
    const { quote } = receipt;
    if (!quote || quote.validUntilMs <= before.validUntilMs) return;
    if (before.reservedMicros > 0 && !receipt.unsettled) return;
    yield* requote(store, { value: receipt, version }, before);
  });

  const record = Effect.fn("ComputeExtension.record")(function* (
    target: ComputeTargetRef,
    receipt: ComputeReceipt,
    untilMs: number,
  ) {
    const row = yield* required(yield* store.targets.get(target.targetId), "provider");
    if (sameTarget(row.value, target) && (row.value.expiresAtMs ?? untilMs) < untilMs)
      yield* written(yield* store.targets.replace(endingAt(row.value, untilMs), row.version));
    const hold = yield* holdOf(store, receipt);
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
    if (!paid?.route) return paid?.problem ?? null;
    const { untilMs, before, route } = paid;
    yield* transport(ports, target.environmentId)
      .extend(route, ref(target), untilMs)
      .pipe(
        Effect.timeoutOrElse({
          duration: "1 minute",
          orElse: () => Effect.fail(failure("outcome_unknown", "provider")),
        }),
        Effect.tapError((error) =>
          refused(error) ? store.transaction(giveBack(receipt, before)) : Effect.void,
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
    if (target.expiresAtMs !== null && target.expiresAtMs <= now) return;
    yield* store.transaction(follow(receipt)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Right to a sandbox kept its end", {
          targetId: target.targetId,
          cause,
        }),
      ),
    );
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
