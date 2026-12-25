import { Text, View } from "nitro-ui-renderer";

import type { ThreadBudgetMark } from "../../state/threadBudgets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

const CHIP_LAYOUT = {
  flexShrink: 0,
  paddingLeft: 7,
  paddingRight: 7,
  paddingTop: 1,
  paddingBottom: 1,
} as const;

export function ThreadBudgetMarkView(props: {
  readonly mark: ThreadBudgetMark;
  readonly selectedColor: string | null;
}) {
  const theme = useTheme();
  const { mark } = props;
  const color = props.selectedColor ?? theme.warningForeground;
  if (mark.kind === "stoppedAbove") return <Icon name="pause" size={11} color={color} />;
  return (
    <View
      layout={CHIP_LAYOUT}
      style={{
        cornerRadius: 9,
        background: props.selectedColor === null ? theme.warningBackground : undefined,
      }}
    >
      <Text fontSize={12} fontWeight="medium" color={color} numberOfLines={1}>
        {mark.words}
      </Text>
    </View>
  );
}
