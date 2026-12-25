import type { GatewayKeyName, ProviderOutage, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { GatewayKeys } from "../gatewayBudget/GatewayKeys.ts";
import type { ProviderRegistry } from "./ProviderRegistry.ts";

export const outagesOnKey = (
  outages: ReadonlyArray<ProviderOutage>,
  key: GatewayKeyName,
): ReadonlyArray<ProviderOutage> =>
  outages.flatMap(({ gatewayKeys, ...outage }) =>
    gatewayKeys === undefined || gatewayKeys.includes(key) ? [outage] : [],
  );

export function withOutages(
  { outages: _outages, ...provider }: ServerProvider,
  outages: ReadonlyArray<ProviderOutage> | undefined,
): ServerProvider {
  return outages?.length ? { ...provider, outages } : provider;
}

export const providersOnKey = Effect.fnUntraced(function* (
  { outagesByKey }: Pick<ProviderRegistry["Service"], "outagesByKey">,
  { choiceOf }: Pick<Effect.Success<typeof GatewayKeys>, "choiceOf">,
  providers: ReadonlyArray<ServerProvider>,
  wantedKey: GatewayKeyName,
  cwd?: string,
) {
  const byKey = yield* outagesByKey;
  return yield* Effect.forEach(providers, (provider) => {
    const outages = byKey.get(provider.instanceId);
    if (!outages) return Effect.succeed(provider);
    return Effect.map(choiceOf(provider.instanceId, wantedKey, cwd), ({ name }) =>
      withOutages(provider, outagesOnKey(outages, name)),
    );
  });
});
