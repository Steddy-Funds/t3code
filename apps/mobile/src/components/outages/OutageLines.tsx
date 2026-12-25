import {
  type OutageCause,
  outageStatus,
  outageTone,
} from "@t3tools/client-runtime/provider-outages";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { useOutageClock } from "../../state/providerOutages";
import { AppText } from "../ui/AppText";
import { OutageDot } from "./OutageDot";

export function useOutageLines(causes: ReadonlyArray<OutageCause>, checkedJustNow: boolean) {
  const gt = useGT();
  const m = useMessages();
  const clock = useOutageClock();
  return causes.map((cause) => ({
    key: cause.key,
    tone: outageTone(cause.standing[0].outage),
    text: [m(outageStatus(cause, clock)), checkedJustNow ? gt`Checked just now` : null]
      .filter(Boolean)
      .join(" · "),
    reason: cause.kind === "not_starting" ? cause.standing[0].outage.message : null,
  }));
}

export function OutageLines({ lines }: { readonly lines: ReturnType<typeof useOutageLines> }) {
  return lines.map(({ key, tone, text, reason }) => (
    <View key={key} className="gap-0.5">
      <View className="flex-row items-center gap-1.5">
        <OutageDot tone={tone} />
        <AppText
          accessibilityLiveRegion="polite"
          textRole="footnote"
          className="min-w-0 shrink text-foreground-muted"
        >
          {text}
        </AppText>
      </View>
      {reason ? (
        <AppText className="font-mono text-xs text-foreground-muted" numberOfLines={3}>
          {reason}
        </AppText>
      ) : null}
    </View>
  ));
}
