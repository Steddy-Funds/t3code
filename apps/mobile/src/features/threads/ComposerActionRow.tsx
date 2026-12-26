import type { ComposerAction, ReaderClock } from "@t3tools/contracts";
import { quickActionLabel } from "@t3tools/shared/quickActions";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export interface ComposerActionRowProps {
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly clock: ReaderClock;
  readonly onAction: (action: ComposerAction) => void;
  readonly disabled?: boolean;
}

export function ComposerActionRow({
  actions,
  clock,
  onAction,
  disabled = false,
}: ComposerActionRowProps) {
  const gt = useGT();
  if (actions.length === 0) return null;
  return (
    <View role="group" accessibilityLabel={gt`Quick actions`} className="flex-row flex-wrap gap-2">
      {actions.map((action, index) => (
        <Pressable
          key={action.id}
          accessibilityRole="button"
          accessibilityLabel={quickActionLabel(action, { clock })}
          accessibilityHint={action.says}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => onAction(action)}
          hitSlop={4}
          className="max-w-full rounded-xl bg-screen active:opacity-70"
        >
          <View
            className={cn(
              "min-h-9 justify-center rounded-xl border px-3.5 py-1.5",
              index === 0 ? "border-primary/40 bg-primary/10" : "border-border bg-card",
              disabled && "opacity-45",
            )}
          >
            <AppText
              textRole="footnote"
              className={index === 0 ? "text-primary-text" : "text-foreground"}
            >
              {quickActionLabel(action, { clock })}
            </AppText>
          </View>
        </Pressable>
      ))}
    </View>
  );
}
