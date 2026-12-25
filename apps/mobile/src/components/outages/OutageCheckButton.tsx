import { useGT } from "gt-react-native";
import { View } from "react-native";

import type { OutageCheck } from "../../state/providerOutages";
import { Button } from "../ui/Button";

export function OutageCheckButton({
  check,
  size,
}: {
  readonly check: OutageCheck;
  readonly size?: "default" | "compact";
}) {
  const gt = useGT();
  const checking = gt`Checking`;
  return (
    <View>
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="opacity-0"
      >
        <Button label={checking} loading size={size} onPress={() => undefined} />
      </View>
      <View className="absolute inset-0">
        <Button
          label={
            check.checking
              ? checking
              : gt({ context: "button, look again whether a model answers" })`Check`
          }
          loading={check.checking}
          disabled={!check.canCheck}
          accessibilityHint={
            check.canCheck ? undefined : gt`This connection can't start a check on this machine.`
          }
          size={size}
          fullWidth
          onPress={() => void check.check()}
        />
      </View>
    </View>
  );
}
