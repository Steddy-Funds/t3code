import { isLoginNotice, type UserNotice } from "@t3tools/client-runtime/gateway-logins";

import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { WithOutageDot } from "./OutageDot.tsx";

export function OutageLogo({ cause }: { readonly cause: UserNotice }) {
  const theme = useTheme();
  return (
    <WithOutageDot tone={cause.tone}>
      {cause.driver === null ? (
        <Icon name="cable.connector" size={20} color={theme.icon} />
      ) : (
        <ProviderIcon
          driver={cause.driver}
          iconUrl={isLoginNotice(cause) ? undefined : cause.standing[0].provider.iconUrl}
          size={20}
        />
      )}
    </WithOutageDot>
  );
}
