import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { View } from "nitro-ui-renderer";

import { useOutageNotices } from "../../state/providerOutages.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { HostPressurePill, type OpenThread, useStrainedMachines } from "./HostPressurePill.tsx";
import { ProviderOutagePill } from "./ProviderOutagePill.tsx";

const NEW_CHAT_BUTTON_HEIGHT = 56;
const NEW_CHAT_BUTTON_MARGIN = 16;
const LIST_GAP = 12;
const BOTTOM_OFFSET =
  Platform.OS === "android" ? NEW_CHAT_BUTTON_MARGIN + NEW_CHAT_BUTTON_HEIGHT + LIST_GAP : LIST_GAP;
const COLLAPSED_PILL_HEIGHT = 44;
const GAP = 8;

export function HomeNotices(props: {
  readonly onOpenThread: OpenThread;
  readonly onClearanceChange: (clearance: number) => void;
}) {
  const insets = useSafeArea("left", "right", "bottom");
  const strained = useStrainedMachines();
  const { notices, dismiss } = useOutageNotices();
  const [firstNotice, ...otherNotices] = notices;
  const [opened, setOpened] = useState<"outages" | "pressure" | null>(null);
  if (
    (opened === "outages" && firstNotice === undefined) ||
    (opened === "pressure" && strained.length === 0)
  ) {
    setOpened(null);
  }

  const pills = Number(firstNotice !== undefined) + Number(strained.length > 0);
  const clearance =
    pills === 0
      ? 0
      : (Platform.OS === "android" ? insets.bottom : 0) +
        BOTTOM_OFFSET +
        pills * (COLLAPSED_PILL_HEIGHT + GAP);
  const { onClearanceChange } = props;
  useEffect(() => {
    onClearanceChange(clearance);
  }, [clearance, onClearanceChange]);

  if (pills === 0) return null;
  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 16,
        right: insets.right + 16,
        bottom: insets.bottom + BOTTOM_OFFSET,
        gap: GAP,
      }}
    >
      {firstNotice === undefined ? null : (
        <ProviderOutagePill
          notices={[firstNotice, ...otherNotices]}
          expanded={opened === "outages"}
          onExpandedChange={(expanded) => setOpened(expanded ? "outages" : null)}
          onDismiss={dismiss}
        />
      )}
      {strained.length === 0 ? null : (
        <HostPressurePill
          strained={strained}
          expanded={opened === "pressure"}
          onExpandedChange={(expanded) => setOpened(expanded ? "pressure" : null)}
          onOpenThread={props.onOpenThread}
        />
      )}
    </View>
  );
}
