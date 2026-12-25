import { isLoginNotice, type UserNotice } from "@t3tools/client-runtime/gateway-logins";

import { ProviderIcon } from "../ProviderIcon";
import { SymbolView } from "../ui/AppSymbol";
import { WithOutageDot } from "./OutageDot";

export function OutageLogo({ cause }: { readonly cause: UserNotice }) {
  return (
    <WithOutageDot tone={cause.tone}>
      {cause.driver === null ? (
        <SymbolView
          name="cable.connector"
          size={20}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
      ) : (
        <ProviderIcon
          provider={cause.driver}
          iconUrl={isLoginNotice(cause) ? undefined : cause.standing[0].provider.iconUrl}
          size={20}
        />
      )}
    </WithOutageDot>
  );
}
