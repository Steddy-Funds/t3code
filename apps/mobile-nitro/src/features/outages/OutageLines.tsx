import {
  type OutageCause,
  outageExplanation,
  outageStatus,
  outageTone,
} from "@t3tools/client-runtime/provider-outages";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useOutageFormat } from "../../state/providerOutages.ts";
import { useTheme } from "../../ui/theme.ts";
import { OutageDot } from "./OutageDot.tsx";

export function OutageLines(props: {
  readonly causes: ReadonlyArray<OutageCause>;
  readonly checkedJustNow: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const format = useOutageFormat();
  return props.causes.map((cause) => {
    const { outage } = cause.standing[0];
    const explanation = outageExplanation(cause.kind);
    return (
      <View key={cause.key} layout={{ gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <OutageDot tone={outageTone(outage)} />
          <Text
            fontSize={14}
            color={theme.secondary}
            numberOfLines={0}
            lineHeight={19}
            layout={{ flexShrink: 1, minWidth: 0 }}
          >
            {[
              m(outageStatus(cause, format)),
              props.checkedJustNow ? m(msg("Checked just now")) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {explanation === null ? null : (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0} lineHeight={19}>
            {m(explanation)}
          </Text>
        )}
        {cause.kind === "not_starting" && outage.message ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={3}>
            {outage.message}
          </Text>
        ) : null}
      </View>
    );
  });
}
