import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface GatewayBudgetOpening {
  readonly gatewayUrl: string;
  readonly provider: string;
}

export class GatewayBudgetOpenings extends Context.Service<
  GatewayBudgetOpenings,
  { readonly opened: (opening: GatewayBudgetOpening) => Effect.Effect<void> }
>()("t3/gatewayBudget/GatewayBudgetOpenings") {}

export const layerIgnored = Layer.succeed(
  GatewayBudgetOpenings,
  GatewayBudgetOpenings.of({
    opened: Effect.fn("GatewayBudgetOpenings.opened")(() => Effect.void),
  }),
);
