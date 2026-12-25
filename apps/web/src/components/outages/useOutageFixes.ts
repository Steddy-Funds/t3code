import { RegistryContext } from "@effect/atom-react";
import type { StandingOutage } from "@t3tools/client-runtime/provider-outages";
import { AuthProvidersManageScope, isManagedDriverAllowed } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";
import { useContext } from "react";

import { welcomeGuidesInstance } from "../../onboarding/welcomePage.logic";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { welcomeSetupFor } from "../chat/ProviderStatusBanner";

function welcomeSignsIn(
  registry: AtomRegistry.AtomRegistry,
  { environmentId, provider }: StandingOutage,
) {
  const policy = registry.get(serverEnvironment.configValueAtom(environmentId))?.managedPolicy;
  const allowed = (registry.get(serverEnvironment.providersValueAtom(environmentId)) ?? []).filter(
    ({ driver }) => isManagedDriverAllowed(policy, driver),
  );
  return (
    sessionHasScope(
      registry.get(environmentSession.sessionStateAtom(environmentId)),
      AuthProvidersManageScope,
    ) &&
    welcomeSetupFor(provider) === "signIn" &&
    welcomeGuidesInstance(allowed, provider.instanceId)
  );
}

export function useOutageFixes() {
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const openDetails = ({ environmentId, provider }: StandingOutage) =>
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId: provider.instanceId },
    });
  const openSignIn = (standing: StandingOutage) =>
    welcomeSignsIn(registry, standing)
      ? void navigate({
          to: "/welcome",
          search: { setup: standing.provider.instanceId },
          hash: `agents:${standing.environmentId}`,
        })
      : openDetails(standing);
  return { openDetails, openSignIn };
}
