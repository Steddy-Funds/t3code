import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { type ReactNode, use, useRef, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { type LayoutChangeEvent, Platform, View } from "react-native";
import { part, plural, useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Toast } from "../../components/ui/Toast";
import {
  useDeviceType,
  useDuoBottomBarInset,
  useNativeLayoutMetrics,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { workspaceSearchBottomClearance } from "../layout/workspace/workspace-tabs-state";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { FabTopContext } from "./FabScrollContext";
import { HostPressurePill, type OpenThread } from "./HostPressurePill";
import { ProviderOutagePill } from "./ProviderOutagePill";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  useThreadUndoNotice,
} from "./thread-undo-notice";

type Pill = "outage" | "pressure";

const PILL_GAP = 8;

/**
 * The bottom notice slot: an undo while one is offered, otherwise the outage pill over the
 * machine load pill. `onClearanceChange` reports how far above the bottom a list must end to
 * stay clear of them. The brief undo notice keeps what was reserved, so the list does not jump
 * around it.
 */
export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  readonly onOpenThread: OpenThread;
  readonly onClearanceChange: (clearance: number) => void;
  /** Shown in place of the load pill and undo toast while selecting threads. */
  readonly selectionBar?: ReactNode;
}) {
  const gt = useGT();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const notice = useThreadUndoNotice();
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const rootMetrics = useNativeLayoutMetrics();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const deviceType = useDeviceType();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const fabTop = use(FabTopContext);
  const horizontalInsets =
    Platform.OS === "ios"
      ? deviceType === "phone"
        ? { left: 29, right: 23 }
        : { left: 20, right: 20 }
      : { left: 12, right: 12 };
  // The Duo's native tab pill extends above the 48-point toolbar reservation.
  const workspacePadding =
    useDuoBottomBarInset() === undefined
      ? deviceType === "phone" && keyboardHeight === 0
        ? Math.min(32, insets.bottom)
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  // Kept while the undo notice stands in for the pills; cleared once their place is empty.
  const pillHeights = useRef<Record<Pill, number>>({ outage: 0, pressure: 0 });
  const [showsPressure, setShowsPressure] = useState(false);
  const [openPill, setOpenPill] = useState<Pill | null>(null);
  if (instance.notice !== notice) {
    setInstance({ notice, key: instance.key + 1 });
    setOpenPill(null);
  }
  if (!props.visible) return null;
  const hasSelectionBar = props.selectionBar !== undefined && props.selectionBar !== null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    threadsTab?.searchMode === "resting";
  const bottom =
    Platform.OS === "ios"
      ? foldedResting
        ? // Sit level with the rail's tab pill, which floats inside the bottom safe area.
          Math.max(
            rootMetrics.bottomBarInset ?? rootMetrics.safeArea.bottom + 8,
            keyboardHeight + 8,
          )
        : rootMetrics?.hasHinge && rootMetrics.verticalBarEdge !== "none"
          ? // The column's safe area already includes UIKit's search toolbar in this posture.
            workspaceSearchBottomClearance({
              bottomInset: rootMetrics.safeArea.bottom,
              bottomBarInset: rootMetrics.bottomBarInset,
              keyboardHeight,
            }) -
            16 +
            8
          : Math.max(
              insets.bottom,
              columnMetrics?.safeArea.bottom ?? 0,
              (workspace?.bottomClearance ?? 0) - workspacePadding,
            ) + 8
      : floatingTabsEnabled && keyboardHeight === 0
        ? Math.max(insets.bottom + 12, workspace?.bottomClearance ?? 0)
        : Math.max(insets.bottom, fabTop ?? 0) + 12;
  const reportClearance = (measuredHeight?: number) => {
    const { outage, pressure } = pillHeights.current;
    const gap = outage > 0 && pressure > 0 ? PILL_GAP : 0;
    const height = measuredHeight ?? outage + gap + pressure;
    props.onClearanceChange(height === 0 ? 0 : bottom + height + 8);
  };
  const setPillHeight = (pill: Pill, height: number) => {
    pillHeights.current[pill] = height;
    if (pill === "pressure") setShowsPressure(height > 0);
    if (height === 0) setOpenPill((current) => (current === pill ? null : current));
    reportClearance();
  };
  const pillProps = (pill: Pill) => ({
    expanded: openPill === pill,
    onExpandedChange: (expanded: boolean) => setOpenPill(expanded ? pill : null),
    onCollapsedHeightChange: (height: number) => setPillHeight(pill, height),
  });
  const clearWhenEmpty = (pill: Pill) => (event: LayoutChangeEvent) => {
    if (event.nativeEvent.layout.height === 0) setPillHeight(pill, 0);
  };
  const noticeCount = notice?.count ?? 1;
  const undoMessage =
    notice === null
      ? ""
      : noticeCount > 1
        ? notice.action === "Settled"
          ? gt`${plural(
              { count: noticeCount },
              {
                one: part`Settled ${{ count: noticeCount }} thread`,
                other: part`Settled ${{ count: noticeCount }} threads`,
              },
            )}`
          : notice.action === "Snoozed"
            ? gt`${plural(
                { count: noticeCount },
                {
                  one: part`Snoozed ${{ count: noticeCount }} thread`,
                  other: part`Snoozed ${{ count: noticeCount }} threads`,
                },
              )}`
            : gt`${plural(
                { count: noticeCount },
                {
                  one: part`Unpinned ${{ count: noticeCount }} thread`,
                  other: part`Unpinned ${{ count: noticeCount }} threads`,
                },
              )}`
        : notice.action === "Settled"
          ? gt`Settled thread`
          : notice.action === "Snoozed"
            ? gt`Snoozed thread`
            : gt`Unpinned thread`;
  return (
    <View
      key={hasSelectionBar ? "selection-bar" : instance.key}
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
      // Also fires when the slot moves, such as above the keyboard, so the clearance follows it.
      onLayout={(event) => {
        const height = event.nativeEvent.layout.height;
        if (hasSelectionBar) {
          reportClearance(height > 0 ? height : undefined);
          return;
        }
        reportClearance();
      }}
    >
      {hasSelectionBar ? (
        props.selectionBar
      ) : notice === null ? (
        <View pointerEvents="box-none" style={{ gap: showsPressure ? PILL_GAP : 0 }}>
          <View collapsable={false} pointerEvents="box-none" onLayout={clearWhenEmpty("outage")}>
            <ProviderOutagePill {...pillProps("outage")} />
          </View>
          <View collapsable={false} pointerEvents="box-none" onLayout={clearWhenEmpty("pressure")}>
            <HostPressurePill onOpenThread={props.onOpenThread} {...pillProps("pressure")} />
          </View>
        </View>
      ) : (
        <Toast
          message={undoMessage}
          action={{
            label: gt`Undo`,
            onPress: () => {
              void notice.undo();
            },
          }}
          dismissMode="swipe"
          onDismiss={() => {
            // A newer action can replace the notice while the swipe is animating out.
            if (readThreadUndoNotice() === notice) dismissThreadUndoNotice();
          }}
        />
      )}
    </View>
  );
}
