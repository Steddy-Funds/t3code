import { outagesOnKey, withOutages } from "../outagesOnKey.ts";
import * as ProviderRegistry from "../ProviderRegistry.ts";
import type { ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";

const makeProviderRegistryMock = (
  providers: ReadonlyArray<ServerProvider>,
  refreshed: ReadonlyArray<ServerProvider>,
): ProviderRegistry.ProviderRegistry["Service"] => ({
  getProviders: Effect.succeed(
    providers.map((provider) =>
      provider.outages ? withOutages(provider, outagesOnKey(provider.outages, "user")) : provider,
    ),
  ),
  refresh: () => Effect.succeed(providers),
  refreshInstance: () => Effect.succeed(refreshed),
  reloadSecretsAndRefresh: () => Effect.succeed(providers),
  rebuildMissingAndRefresh: Effect.succeed(providers),
  applySecretAndRefresh: () => Effect.succeed(providers),
  prepareUpdate: () => Effect.void,
  refreshAfterUpdate: () => Effect.succeed(providers),
  refreshWorkspaceSnapshot: () => Effect.succeed(providers),
  rescanWorkspace: () => Effect.void,
  preloadAdapter: () => Effect.void,
  runtimeModeLimits: () => Effect.succeed([]),
  invalidateModelCaches: () => Effect.void,
  refreshModelCatalog: Effect.void,
  refreshUsageLimits: () => Effect.void,
  getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
    Effect.succeed(makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null })),
  setProviderMaintenanceActionState: () => Effect.succeed(providers),
  setOutages: () => Effect.void,
  outagesByKey: Effect.succeed(
    new Map(
      providers.flatMap(({ instanceId, outages }) =>
        outages?.some(({ gatewayKeys }) => gatewayKeys) ? [[instanceId, outages]] : [],
      ),
    ),
  ),
  streamChanges: Stream.empty,
});

export const layer = (providers: ReadonlyArray<ServerProvider> = [], refreshed = providers) =>
  Layer.succeed(ProviderRegistry.ProviderRegistry, makeProviderRegistryMock(providers, refreshed));
