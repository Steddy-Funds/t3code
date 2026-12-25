import type { GatewayAccess } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { GatewayBudgetKey, GatewayBudgetStatus } from "./GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";

const WHOLE_SECONDS_SLACK_MS = 3_000;

type Refusal =
  | { readonly by: "keyBudget"; readonly opensAt: number | undefined }
  | {
      readonly by: "usedUpLogins";
      readonly opensAt: number | undefined;
      readonly vendor: string | undefined;
    };
type Refused = GatewayBudgetKey["last_refused"][number];

const KEY_BUDGET_REASONS = ["pace", "hold", "spare"];

function refusalOf({ reason, provider, retry_at }: Refused): Refusal | undefined {
  const opensAt = retry_at?.epochMilliseconds;
  if (reason === "empty") return { by: "usedUpLogins", opensAt, vendor: provider ?? undefined };
  return reason !== null && KEY_BUDGET_REASONS.includes(reason)
    ? { by: "keyBudget", opensAt }
    : undefined;
}

function refusalSince(
  status: GatewayBudgetStatus,
  model: string,
  agoMs: number,
): Refusal | undefined {
  if (!status.enabled) return undefined;
  const { now, keys, you } = status;
  const since = now.epochMilliseconds - agoMs - WHOLE_SECONDS_SLACK_MS;
  const [latest] = (keys.find(({ key }) => key === you.key)?.last_refused ?? [])
    .filter((entry) => entry.model === model && entry.at.epochMilliseconds >= since)
    .toSorted((a, b) => b.at.epochMilliseconds - a.at.epochMilliseconds);
  return latest && refusalOf(latest);
}

export class GatewayKeyBudget extends Context.Reference<{
  readonly refusalOf: (
    gateway: GatewayAccess,
    model: string,
    askedAt: number,
  ) => Effect.Effect<Refusal | undefined>;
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
