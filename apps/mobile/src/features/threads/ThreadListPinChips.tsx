import {
  pinChipCountLabel,
  pinChipFilled,
  type PinChip,
} from "@t3tools/client-runtime/state/pin-chips";
import type { PinTagSlug } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { memo } from "react";
import { Pressable, ScrollView } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { projectIconColorClassNames } from "../../lib/projectIcon";
import { PinClassIcon } from "./PinClassChip";

/**
 * One chip per pin class above the pinned rows. A tap shows only that class (again: none), a long
 * press adds or removes it, as Cmd-click does on desktop.
 */
export const ThreadListPinChips = memo(function ThreadListPinChips(props: {
  readonly chips: ReadonlyArray<PinChip>;
  readonly shown: ReadonlyArray<PinTagSlug>;
  /** Shown classes that opened themselves; a ring marks them. */
  readonly added: ReadonlyArray<PinTagSlug>;
  readonly pane?: "screen" | "sidebar";
  readonly onPick: (slug: PinTagSlug, multi: boolean) => void;
}) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      accessibilityRole="tablist"
      accessibilityLabel={gt`Pin classes`}
      contentContainerStyle={{
        paddingHorizontal: sidebarPane ? 12 : 20,
        paddingTop: 4,
        paddingBottom: 6,
        gap: 6,
      }}
    >
      {props.chips.map((chip) => {
        const selected = props.shown.includes(chip.slug);
        const added = selected && props.added.includes(chip.slug);
        const colors = projectIconColorClassNames(chip.definition.color);
        const count = pinChipCountLabel(chip.shown);
        const filled = pinChipFilled(chip);
        return (
          <Pressable
            key={chip.slug}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={
              count === null
                ? chip.definition.label
                : gt`${{ label: chip.definition.label }}, ${{ count }}`
            }
            accessibilityHint={gt`Long press to show it alongside the others`}
            hitSlop={{ top: 5, bottom: 5 }}
            onPress={() => props.onPick(chip.slug, false)}
            onLongPress={() => {
              void Haptics.selectionAsync();
              props.onPick(chip.slug, true);
            }}
            className={cn(
              "min-h-[34px] flex-row items-center gap-1.5 rounded-full border px-3 py-1",
              selected
                ? cn(colors.background, added ? colors.border : "border-transparent")
                : sidebarPane
                  ? "border-drawer-border bg-transparent"
                  : "border-border bg-transparent",
            )}
            style={({ pressed }) => ({ opacity: pressed ? 0.6 : selected ? 1 : 0.75 })}
          >
            <PinClassIcon definition={chip.definition} size={14} />
            {selected ? (
              <Text className={cn("text-xs font-t3-medium", colors.text)} numberOfLines={1}>
                {chip.definition.label}
              </Text>
            ) : null}
            {count !== null ? (
              <Text
                className={cn(
                  "text-xs tabular-nums",
                  filled
                    ? cn("font-t3-bold", colors.text)
                    : sidebarPane
                      ? "text-drawer-foreground-muted"
                      : "text-foreground-tertiary",
                )}
              >
                {count}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
});
