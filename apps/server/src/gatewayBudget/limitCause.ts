import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";

import type { RefusalCause } from "./GatewayKeyBudget.ts";

export const REFUSED_BEFORE_THE_END_MS = 60_000;
const SOONEST_MS = 5_000;
const UNDATED_MS = 60_000;

export const namesOf = ({ snapshot }: Pick<ProviderInstance, "snapshot">, model: string) =>
  Effect.map(snapshot.getSnapshot, ({ models }) => {
    const slug = models.find(({ aliases }) => aliases?.includes(model))?.slug;
    return slug === undefined || slug === model ? [model] : [model, slug];
  });

export function withBudgetReset(
  failure: OrchestrationV2ProviderFailure,
  failedAt: DateTime.Utc,
): OrchestrationV2ProviderFailure {
  if (failure.outage !== "key_budget") return failure;
  const failedAtMs = DateTime.toEpochMillis(failedAt);
  const opensAtMs = failure.resetAt == null ? NaN : Date.parse(failure.resetAt);
  const resetAtMs = Number.isNaN(opensAtMs)
    ? failedAtMs + UNDATED_MS
    : Math.max(opensAtMs, failedAtMs + SOONEST_MS);
  return resetAtMs === opensAtMs
    ? failure
    : { ...failure, resetAt: DateTime.formatIso(DateTime.makeUnsafe(resetAtMs)) };
}

export function withLimitCause(
  { causeUnread: _causeUnread, ...failure }: OrchestrationV2ProviderFailure,
  cause: RefusalCause,
): OrchestrationV2ProviderFailure {
  if (cause.by === "unread") return { ...failure, causeUnread: true };
  if (cause.by !== "keyBudget") return failure;
  return {
    ...failure,
    outage: "key_budget",
    ...(cause.opensAt !== undefined && {
      resetAt: DateTime.formatIso(DateTime.makeUnsafe(cause.opensAt)),
    }),
  };
}
