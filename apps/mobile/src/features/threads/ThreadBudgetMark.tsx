import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { selectedThreadRowColors } from "./thread-list-row-appearance";

export function ThreadBudgetChip(props: { readonly words: string; readonly selected: boolean }) {
  return (
    <View
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5",
        props.selected ? "bg-foreground/10" : "bg-warning/20",
      )}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium tabular-nums",
          props.selected ? selectedThreadRowColors.foregroundClassName : "text-warning-foreground",
        )}
        numberOfLines={1}
      >
        {props.words}
      </Text>
    </View>
  );
}

export function ThreadBudgetPauseIcon(props: { readonly selected: boolean }) {
  return (
    <SymbolView
      name="pause.fill"
      size={11}
      tintColorClassName={
        props.selected ? selectedThreadRowColors.iconTintClassName : "accent-warning-foreground"
      }
      type="monochrome"
    />
  );
}
