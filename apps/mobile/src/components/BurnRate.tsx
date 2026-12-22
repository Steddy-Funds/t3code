import { formatTokens } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { cn } from "../lib/cn";
import { SymbolView } from "./ui/AppSymbol";
import { AppText as Text } from "./ui/AppText";

/** Tokens per minute beside a flame; nothing while idle. */
export function BurnRate(props: { readonly rate: number; readonly strong?: boolean }) {
  const gt = useGT();
  if (props.rate <= 0) return null;
  const rate = formatTokens(props.rate);
  return (
    <View
      accessibilityLabel={gt`${{ rate }} tokens per minute`}
      className="shrink-0 flex-row items-center gap-0.5"
    >
      <SymbolView
        name="flame"
        size={12}
        tintColorClassName="accent-warning-foreground"
        type="monochrome"
      />
      <Text
        className={cn(
          "text-xs tabular-nums",
          props.strong ? "font-t3-medium text-foreground" : "text-foreground-muted",
        )}
      >
        {`${rate}/m`}
      </Text>
    </View>
  );
}
