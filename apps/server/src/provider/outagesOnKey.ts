import type { GatewayKeyName, ProviderOutage, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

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

export const providersOnKey = (
  { outagesByKey }: Pick<ProviderRegistry["Service"], "outagesByKey">,
  providers: ReadonlyArray<ServerProvider>,
  key: GatewayKeyName,
) =>
  Effect.map(outagesByKey, (byKey) =>
    providers.map((provider) => {
      const outages = byKey.get(provider.instanceId);
      return outages ? withOutages(provider, outagesOnKey(outages, key)) : provider;
    }),
  );
