import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { flattenThemeColor } from "@t3tools/shared/mobileTheme";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useThreadBudgetRow } from "../../state/threadBudgets.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useThreadBudgetMenu } from "./useThreadBudgetMenu.ts";

const MIN_HEIGHT = Platform.OS === "android" ? 48 : 44;

export function ThreadBudgetRow({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  return shell === null ? null : <Row shell={shell} />;
}

function Row({ shell }: { readonly shell: EnvironmentThreadShell }) {
  const theme = useTheme();
  const words = useThreadBudgetRow(shell);
  const menu = useThreadBudgetMenu(shell.environmentId, shell);
  if (words === null || menu === null) return null;
  return (
    <View
      layout={{
        minHeight: MIN_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        borderWidth: 1,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 6,
        paddingBottom: 6,
      }}
      style={{
        background: flattenThemeColor(theme.card, theme.screen),
        borderColor: theme.border,
        cornerRadius: 12,
      }}
    >
      <Icon name="wallet" size={16} color={theme.warningForeground} />
      <View
        layout={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}
      >
        <Text fontSize={14} color={theme.warningForeground}>
          {words.left}
        </Text>
        <Text fontSize={14} color={theme.muted}>
          {words.about}
        </Text>
      </View>
      <Icon name="chevron.right" size={12} color={theme.muted} />
      <MenuOverlay items={menu.items} onSelect={menu.onSelect} accessibilityTitle={words.spoken} />
    </View>
  );
}
