import type { ComposerAction, ReaderClock } from "@t3tools/contracts";
import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { quickActionLabel } from "@t3tools/shared/quickActions";
import { Text, View } from "nitro-ui-renderer";

import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";

const NOOP_SELECT = () => {};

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
  const theme = useTheme();
  if (actions.length === 0) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {actions.map((action, index) => {
        const tinted = index === 0;
        const label = quickActionLabel(action, { clock });
        return (
          <View
            key={action.id}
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
              opacity: disabled ? 0.45 : 1,
            }}
          >
            <Text
              fontSize={13}
              numberOfLines={0}
              color={tinted ? theme.primaryText : theme.foreground}
            >
              {label}
            </Text>
            {disabled ? null : (
              <MenuOverlay
                items={[]}
                onSelect={NOOP_SELECT}
                accessibilityTitle={action.says === undefined ? label : `${label}. ${action.says}`}
                onPress={() => onAction(action)}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}
