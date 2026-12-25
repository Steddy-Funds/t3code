import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { RefusalCause } from "./GatewayKeyBudget.ts";

export const REFUSED_BEFORE_THE_END_MS = 60_000;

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
