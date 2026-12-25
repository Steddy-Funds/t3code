import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DelegateLaunches from "../orchestration-v2/DelegateLaunches.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

export interface GatewayBudgetOpening {
  readonly gatewayUrl: string;
  readonly provider: string;
}

export class GatewayBudgetOpenings extends Context.Service<
  GatewayBudgetOpenings,
  { readonly opened: (opening: GatewayBudgetOpening) => Effect.Effect<void> }
>()("t3/gatewayBudget/GatewayBudgetOpenings") {}

export const layer = Layer.effect(
  GatewayBudgetOpenings,
  Effect.gen(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    return GatewayBudgetOpenings.of({
      opened: Effect.fn("GatewayBudgetOpenings.opened")(function* ({ gatewayUrl }) {
        const origin = URL.parse(gatewayUrl)?.origin;
        if (origin === undefined) return;
        const behindIt = (yield* providers.getProviders).filter(
          ({ auth }) => auth.endpoint !== undefined && URL.parse(auth.endpoint)?.origin === origin,
        );
        yield* Effect.forEach(behindIt, ({ instanceId }) => launches.lookNow(instanceId), {
          concurrency: "unbounded",
          discard: true,
        });
      }),
    });
  }),
);
