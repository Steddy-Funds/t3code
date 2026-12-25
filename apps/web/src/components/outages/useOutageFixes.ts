import type { StandingOutage } from "@t3tools/client-runtime/provider-outages";
import { AuthProvidersManageScope, isManagedDriverAllowed } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { welcomeGuidesInstance } from "../../onboarding/welcomePage.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { welcomeSetupFor } from "../chat/ProviderStatusBanner";

function welcomeSignsIn({ environmentId, provider }: StandingOutage) {
  const policy = appAtomRegistry.get(
    serverEnvironment.configValueAtom(environmentId),
  )?.managedPolicy;
  const allowed = (
    appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)) ?? []
  ).filter(({ driver }) => isManagedDriverAllowed(policy, driver));
  return (
    readEnvironmentScope(environmentId, AuthProvidersManageScope) &&
    welcomeSetupFor(provider) === "signIn" &&
    welcomeGuidesInstance(allowed, provider.instanceId)
  );
}

export function useOutageFixes() {
  const navigate = useNavigate();
  const openDetails = ({ environmentId, provider }: StandingOutage) =>
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId: provider.instanceId },
    });
  const openSignIn = (standing: StandingOutage) =>
    welcomeSignsIn(standing)
      ? void navigate({
          to: "/welcome",
          search: { setup: standing.provider.instanceId },
          hash: `agents:${standing.environmentId}`,
        })
      : openDetails(standing);
  return { openDetails, openSignIn };
}
