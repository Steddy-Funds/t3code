import type { OutageCause } from "@t3tools/client-runtime/provider-outages";

import { ProviderIcon } from "../ProviderIcon";
import { SymbolView } from "../ui/AppSymbol";
import { WithOutageDot } from "./OutageDot";

export function OutageLogo({ cause }: { readonly cause: OutageCause }) {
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
          iconUrl={cause.standing[0].provider.iconUrl}
          size={20}
        />
      )}
    </WithOutageDot>
  );
}
