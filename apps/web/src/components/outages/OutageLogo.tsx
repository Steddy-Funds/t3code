import { isLoginNotice, type UserNotice } from "@t3tools/client-runtime/gateway-logins";
import { PlugIcon } from "lucide-react";

import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { OutageDot } from "./OutageDot";

export function OutageLogo({ cause }: { readonly cause: UserNotice }) {
  const login = isLoginNotice(cause);
  return (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      {cause.driver === null ? (
        <PlugIcon aria-hidden data-outage-logo="plug" className="size-4 text-muted-foreground" />
      ) : (
        <ProviderInstanceIcon
          driverKind={cause.driver}
          displayName={(login ? cause.vendor : cause.names[0]) ?? cause.driver}
          acpRegistryIconUrl={login ? undefined : cause.standing[0].provider.iconUrl}
          iconClassName="size-4"
        />
      )}
      <OutageDot tone={cause.tone} corner />
    </span>
  );
}
