import type { ComposerAction } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export interface ComposerActionRowProps {
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly onAction: (action: ComposerAction) => void;
  readonly disabled?: boolean;
}

export function ComposerActionRow({ actions, onAction, disabled = false }: ComposerActionRowProps) {
  const gt = useGT();
  if (actions.length === 0) return null;
  return (
    <View role="group" accessibilityLabel={gt`Quick actions`} className="flex-row flex-wrap gap-2">
      {actions.map((action, index) => (
        <Pressable
          key={action.id}
          accessibilityRole="button"
          accessibilityLabel={action.label}
          accessibilityHint={action.says}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => onAction(action)}
          hitSlop={4}
          className={cn(
            "max-w-full rounded-xl bg-screen",
            disabled ? "opacity-45" : "active:opacity-70",
          )}
        >
          <View
            className={cn(
              "min-h-9 justify-center rounded-xl border px-3.5 py-1.5",
              index === 0 ? "border-primary/40 bg-primary/10" : "border-border bg-card",
            )}
          >
            <AppText
              textRole="footnote"
              className={cn(
                "font-t3-medium",
                index === 0 ? "text-primary-text" : "text-foreground",
              )}
            >
              {action.label}
            </AppText>
          </View>
        </Pressable>
      ))}
    </View>
  );
}
