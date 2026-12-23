import type { PinTagDefinition } from "@t3tools/contracts";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { projectIconColorClassNames } from "../../lib/projectIcon";
import { mappedPinClassSymbol } from "./pinClassSymbol";
import { ThreadGroupIcon } from "./ThreadGroupIcon";

type PinClassFace = Pick<PinTagDefinition, "icon" | "color" | "label">;

export function PinClassIcon(props: { readonly definition: PinClassFace; readonly size: number }) {
  const { icon, color } = props.definition;
  const symbol = mappedPinClassSymbol(icon);
  return symbol === null ? (
    <ThreadGroupIcon icon={{ kind: "lucide", name: icon, color }} size={props.size} />
  ) : (
    <SymbolView
      name={symbol}
      size={props.size}
      tintColorClassName={projectIconColorClassNames(color).tint}
      type="monochrome"
    />
  );
}

/** A class as the thread list draws its chip, for the screens that set it up. */
export function PinClassChip(props: {
  readonly definition: PinClassFace;
  readonly count?: number;
  readonly selected?: boolean;
}) {
  const { definition, count, selected = false } = props;
  const colors = projectIconColorClassNames(definition.color);
  return (
    <View
      className={cn(
        "min-h-[34px] shrink flex-row items-center gap-1.5 self-start rounded-full border px-3 py-1",
        selected ? cn(colors.background, "border-transparent") : "border-border",
      )}
    >
      <PinClassIcon definition={definition} size={14} />
      {selected ? (
        <Text className={cn("shrink text-xs font-t3-medium", colors.text)} numberOfLines={1}>
          {definition.label}
        </Text>
      ) : null}
      {count === undefined ? null : (
        <Text className={cn("text-xs font-t3-bold tabular-nums", colors.text)}>{count}</Text>
      )}
    </View>
  );
}
