import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useThreadBudgetRow } from "../../state/threadBudgets";

export function ThreadBudgetRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly onPress: () => void;
}) {
  const words = useThreadBudgetRow(props.thread);
  if (words === null) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={words.spoken}
      className="mb-2 rounded-xl bg-screen active:opacity-70"
      onPress={props.onPress}
    >
      <View className="min-h-11 flex-row items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-1.5 android:min-h-12">
        <SymbolView
          name="wallet"
          size={16}
          tintColorClassName="accent-warning-foreground"
          type="monochrome"
        />
        <View className="min-w-0 flex-1 flex-row flex-wrap items-baseline gap-x-2">
          <Text className="text-sm text-warning-foreground tabular-nums">{words.left}</Text>
          <Text className="text-sm text-foreground-muted tabular-nums">{words.about}</Text>
        </View>
        <SymbolView
          name="chevron.right"
          size={12}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </View>
    </Pressable>
  );
}
