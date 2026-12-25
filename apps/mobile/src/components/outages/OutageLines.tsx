import {
  type OutageCause,
  outageExplanation,
  outageStatus,
  outageTone,
} from "@t3tools/client-runtime/provider-outages";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { useOutageFormat } from "../../state/providerOutages";
import { AppText } from "../ui/AppText";
import { OutageDot } from "./OutageDot";

export function useOutageLines(causes: ReadonlyArray<OutageCause>, checkedJustNow: boolean) {
  const gt = useGT();
  const m = useMessages();
  const format = useOutageFormat();
  return causes.map((cause) => {
    const explanation = outageExplanation(cause.kind);
    return {
      key: cause.key,
      tone: outageTone(cause.standing[0].outage),
      text: [m(outageStatus(cause, format)), checkedJustNow ? gt`Checked just now` : null]
        .filter(Boolean)
        .join(" · "),
      explanation: explanation === null ? null : m(explanation),
      reason: cause.kind === "not_starting" ? (cause.standing[0].outage.message ?? null) : null,
    };
  });
}

export function OutageLines({ lines }: { readonly lines: ReturnType<typeof useOutageLines> }) {
  return lines.map(({ key, tone, text, explanation, reason }) => (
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
      {explanation ? (
        <AppText textRole="footnote" className="text-foreground-muted">
          {explanation}
        </AppText>
      ) : null}
      {reason ? (
        <AppText className="font-mono text-xs text-foreground-muted" numberOfLines={3}>
          {reason}
        </AppText>
      ) : null}
    </View>
  ));
}
