import type { ComposerAction } from "@t3tools/contracts";
import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { Text, View } from "nitro-ui-renderer";

import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export interface ComposerActionRowProps {
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly onAction: (action: ComposerAction) => void;
  readonly disabled?: boolean;
}

export function ComposerActionRow({ actions, onAction, disabled = false }: ComposerActionRowProps) {
  const theme = useTheme();
  if (actions.length === 0) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {actions.map((action, index) => {
        const tinted = index === 0;
        return (
          <Pressable
            key={action.id}
            onPress={() => onAction(action)}
            disabled={disabled}
            layout={{
              minHeight: 36,
              maxWidth: "100%",
              justifyContent: "center",
              borderWidth: 1,
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 6,
              paddingBottom: 6,
            }}
            style={{
              background: flattenThemeColor(
                tinted ? themeColorWithAlpha(theme.primary, 0.1) : theme.card,
                theme.screen,
              ),
              borderColor: tinted ? themeColorWithAlpha(theme.primary, 0.4) : theme.border,
              cornerRadius: 12,
              ...(disabled ? { opacity: 0.45 } : {}),
            }}
          >
            <Text
              fontSize={13}
              fontWeight="medium"
              color={tinted ? theme.primaryText : theme.foreground}
            >
              {action.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
