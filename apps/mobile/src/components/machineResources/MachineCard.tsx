import type { ReactNode } from "react";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText as Text } from "../ui/AppText";

const TONE_CLASS_NAMES = {
  plain: "border-border bg-grouped-card",
  danger: "border-danger-border bg-danger",
  /** Plain fill, for a card that asks before something is stopped. */
  confirm: "border-danger-border bg-grouped-card",
} as const;

export function MachineCard(props: {
  readonly children: ReactNode;
  readonly tone?: keyof typeof TONE_CLASS_NAMES;
  readonly className?: string;
}) {
  return (
    <View
      className={cn(
        "rounded-2xl border border-continuous px-4 py-3",
        TONE_CLASS_NAMES[props.tone ?? "plain"],
        props.className,
      )}
    >
      {props.children}
    </View>
  );
}

export function MachineCardTitle(props: {
  readonly title: string;
  readonly detail?: string | undefined;
}) {
  return (
    <View className="flex-row flex-wrap items-baseline gap-x-2">
      <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground-muted">
        {props.title}
      </Text>
      {props.detail === undefined ? null : (
        <Text className="text-xs tabular-nums text-foreground-muted">{props.detail}</Text>
      )}
    </View>
  );
}
