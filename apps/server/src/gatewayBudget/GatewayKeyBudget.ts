import type { GatewayAccess } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { GatewayBudgetStatus } from "./GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";

const WHOLE_SECONDS_SLACK_MS = 3_000;

interface KeyRefusal {
  readonly opensAt: number | undefined;
}

function refusalSince(
  status: GatewayBudgetStatus,
  model: string,
  agoMs: number,
): KeyRefusal | undefined {
  if (!status.enabled) return undefined;
  const { now, keys, you } = status;
  const since = now.epochMilliseconds - agoMs - WHOLE_SECONDS_SLACK_MS;
  const refusal = keys
    .find(({ key }) => key === you.key)
    ?.last_refused.find((entry) => entry.model === model && entry.at.epochMilliseconds >= since);
  return refusal && { opensAt: refusal.retry_at?.epochMilliseconds };
}

export class GatewayKeyBudget extends Context.Reference<{
  readonly refusalOf: (
    gateway: GatewayAccess,
    model: string,
    askedAt: number,
  ) => Effect.Effect<KeyRefusal | undefined>;
}>("t3/gatewayBudget/GatewayKeyBudget", {
  defaultValue: () => ({ refusalOf: () => Effect.undefined }),
}) {}

export const layer = Layer.effect(
  GatewayKeyBudget,
  Effect.gen(function* () {
    const client = yield* GatewayBudgetClient.GatewayBudgetClient;
    return {
      refusalOf: Effect.fn("GatewayKeyBudget.refusalOf")(
        function* (gateway, model, askedAt) {
          const status = yield* client.status(gateway);
          return refusalSince(status, model, (yield* Clock.currentTimeMillis) - askedAt);
        },
        Effect.orElseSucceed(() => undefined),
      ),
    };
  }),
);
