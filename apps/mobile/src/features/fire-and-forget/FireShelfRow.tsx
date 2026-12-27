import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import type { OpenThread } from "../home/HostPressurePill";
import { ThreadListFireShelfHeader, ThreadListShowMoreRow } from "../threads/thread-list-items";
import { FireDeliveryRow } from "./FireDelivery";
import { fireDestinations, fireRoutingStatus } from "@t3tools/client-runtime/fire/presentation";
import type { FireShelfItem } from "@t3tools/client-runtime/state/fire-shelf";
import type { useFireShelf } from "./useFireShelf";

export function FireShelfRow(props: {
  readonly item: FireShelfItem;
  readonly shelf: ReturnType<typeof useFireShelf>;
  readonly onOpenThread: OpenThread;
  readonly pane: "screen" | "sidebar";
  readonly now: string;
}) {
  const { item, pane, shelf, onOpenThread } = props;
  const gt = useGT();
  const m = useMessages();
  const sidebar = pane === "sidebar";
  const inset = sidebar ? "px-3" : "px-5";
  const muted = sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
  if (item.type === "list-fire-shelf") {
    return (
      <ThreadListFireShelfHeader
        count={item.count}
        expanded={item.expanded}
        onToggle={shelf.toggle}
        pane={pane}
      />
    );
  }
  if (item.type === "list-fire-more") {
    if (item.state === "offline") {
      return (
        <>
          {item.hasMore && (
            <ThreadListShowMoreRow pane={pane} hiddenCount={0} older onPress={shelf.showMore} />
          )}
          <AppText textRole="footnote" className={cn(inset, muted, "py-3")}>
            {gt`Reconnect to load older notes.`}
          </AppText>
        </>
      );
    }
    return (
      <ThreadListShowMoreRow
        pane={pane}
        hiddenCount={0}
        older
        {...(item.state === "ready" ? {} : { state: item.state })}
        onPress={shelf.showMore}
      />
    );
  }

  const { environmentId, source, fired } = item;
  const origin = { environmentId, threadId: source.id };
  const destinations = fireDestinations(fired.deliveries, m);
  const title = source.title || gt`Fire and forget`;
  return (
    <View className={cn(inset, "gap-1 py-2.5")}>
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Opens the original note.`}
        className="min-h-10 justify-center gap-1 active:opacity-60"
        onPress={() => onOpenThread(origin)}
      >
        <View className="flex-row items-baseline gap-2">
          <AppText
            className={cn(
              "min-w-0 flex-1 font-t3-medium text-sm",
              sidebar && "text-drawer-foreground",
            )}
            numberOfLines={2}
          >
            {title}
          </AppText>
          <AppText className={cn(muted, "text-xs tabular-nums")}>
            {relativeTime(fired.firedAt, Date.parse(props.now), m)}
          </AppText>
        </View>
        {destinations.length === 0 ? (
          <AppText textRole="footnote" numberOfLines={2} className={muted}>
            {fireRoutingStatus(source, m)}
          </AppText>
        ) : null}
      </Pressable>
      {destinations.map((destination) => (
        <FireDeliveryRow
          key={destination.id}
          origin={origin}
          destination={destination}
          onOpenThread={onOpenThread}
          sidebar={sidebar}
        />
      ))}
    </View>
  );
}
