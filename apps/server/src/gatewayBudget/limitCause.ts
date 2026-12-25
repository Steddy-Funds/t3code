import type {
  GatewayKeyName,
  OrchestrationV2ProviderFailure,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import type { GatewayKeyBudget, RefusalCause } from "./GatewayKeyBudget.ts";
import { accessOnKey, type GatewayKeys } from "./GatewayKeys.ts";

const REFUSED_BEFORE_THE_END_MS = 60_000;
const SOONEST_MS = 5_000;
const UNDATED_MS = 60_000;

export const limitCauseOf = Effect.fn("GatewayBudget.limitCauseOf")(function* (
  instances: ProviderInstanceRegistry["Service"],
  keyBudget: Pick<Effect.Success<typeof GatewayKeyBudget>, "causeOf">,
  gatewayKeys: Pick<Effect.Success<typeof GatewayKeys>, "choiceOf">,
  run: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly model: string;
    readonly gatewayKey?: GatewayKeyName | undefined;
  },
  failedAtMs: number,
) {
  const { providerInstanceId, model, gatewayKey = "own" } = run;
  const instance = yield* instances.getInstance(providerInstanceId);
  if (instance === undefined) return { by: "unknown" } satisfies RefusalCause;
  const choice = yield* gatewayKeys.choiceOf(providerInstanceId, gatewayKey);
  const access = choice.name === gatewayKey ? yield* accessOnKey(instance, choice) : undefined;
  if (access === undefined) return { by: "unknown" } satisfies RefusalCause;
  const { models } = yield* instance.snapshot.getSnapshot;
  const slug = models.find(({ aliases }) => aliases?.includes(model))?.slug ?? model;
  const names = [...new Set([model, slug])];
  return yield* keyBudget.causeOf(access, names, failedAtMs - REFUSED_BEFORE_THE_END_MS);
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
