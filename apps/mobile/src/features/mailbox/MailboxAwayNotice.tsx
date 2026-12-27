import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMailboxAway } from "./useMailboxAway";

export function MailboxAwayNotice(props: { readonly environmentId?: EnvironmentId }) {
  const gt = useGT();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const away = useMailboxAway(props.environmentId);
  if (away === null) return null;
  return (
    <View
      accessibilityLiveRegion="polite"
      className="flex-row items-center gap-2 rounded-xl border border-border bg-card py-1.5 pr-1.5 pl-3"
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name="wifi.slash" size={14} tintColorClassName="accent-warning-foreground" />
      </View>
      <Text textRole="footnote" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
        {away.says}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Retry now`}
        onPress={() => void retryNow(away.environmentId)}
        hitSlop={6}
        className="min-h-[32px] justify-center rounded-lg px-2.5 active:bg-subtle"
      >
        <Text textRole="footnote" className="font-t3-semibold text-primary-text">
          {gt`Retry now`}
        </Text>
      </Pressable>
    </View>
  );
}
