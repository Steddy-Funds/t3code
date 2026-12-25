import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { OutageCheck } from "../../state/providerOutages.ts";
import { Button } from "../../ui/Button.tsx";

export function OutageCheckButton({ check }: { readonly check: OutageCheck }) {
  const m = useMessages();
  const checking = m(msg("Checking"));
  return (
    <View layout={{ flexShrink: 0 }}>
      <View isUserInteractionEnabled={false} style={{ opacity: 0 }}>
        <Button label={checking} loading compact onPress={() => undefined} />
      </View>
      <View layout={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}>
        <Button
          label={
            check.checking
              ? checking
              : m(msg({ context: "button, look again whether a model answers" })`Check`)
          }
          loading={check.checking}
          disabled={!check.canCheck}
          compact
          fullWidth
          onPress={() => void check.check()}
        />
      </View>
    </View>
  );
}
