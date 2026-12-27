import type { OpenMailBundleSummary } from "@t3tools/client-runtime/state/mailBundle";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { relativeTime } from "../../../lib/time";

export function MailBundleRow(props: {
  readonly bundle: OpenMailBundleSummary;
  readonly isOpen: boolean;
  readonly sidebar: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { bundle, isOpen, sidebar, onPress } = props;
  const senders = bundle.senders.join(", ");
  const asksLabel = gt`${{ count: bundle.mails.length }} asks`;
  const ageLabel = relativeTime(bundle.queuedAt, undefined, m);
  const titleDir = textDirection(bundle.title);
  const accessibilityLabel = [bundle.title, asksLabel, ageLabel].filter(Boolean).join(", ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: isOpen }}
      onPress={onPress}
      className={cn(
        "min-h-14 flex-row items-start gap-3 px-4 py-3.5",
        sidebar && "rounded-xl px-3 py-2.5",
        isOpen ? "bg-subtle" : "active:bg-subtle/70",
      )}
    >
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="mt-0.5 shrink-0 items-center justify-center"
        style={{ width: sidebar ? 20 : 22, height: sidebar ? 20 : 22 }}
      >
        <SymbolView
          name="square.stack.3d.up"
          size={sidebar ? 18 : 20}
          tintColorClassName="accent-icon-muted"
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-center gap-2">
          <Text
            textRole="body"
            numberOfLines={1}
            className={cn(
              "min-w-0 flex-1",
              bundle.opened ? "text-foreground/80" : "font-t3-semibold text-foreground",
            )}
            style={titleDir ? { writingDirection: titleDir } : undefined}
          >
            {bundle.title}
          </Text>
          <Text
            textRole="caption"
            numberOfLines={1}
            className="shrink-0 tabular-nums text-foreground-muted"
          >
            <RelativeTime timestamp={bundle.queuedAt} />
          </Text>
        </View>
        <View className="flex-row items-center gap-2">
          <Text
            textRole="footnote"
            numberOfLines={1}
            className="min-w-0 shrink text-foreground-muted"
          >
            {senders}
          </Text>
          <View className="shrink-0 rounded-md bg-subtle px-1.5 py-0.5">
            <Text
              textRole="caption"
              numberOfLines={1}
              className="font-t3-medium text-foreground-muted"
            >
              {asksLabel}
            </Text>
          </View>
        </View>
      </View>
    </Pressable>
  );
}
