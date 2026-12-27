import type { MailIcons } from "@t3tools/client-runtime/state/mailbox";
import {
  bundleVoiceOwnerKey,
  nextMailAfterBundle,
  type OpenMailBundleSummary,
} from "@t3tools/client-runtime/state/mailBundle";
import type { EnvironmentId, MailId, MailSummary } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useCallback, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
  type ViewInstance,
} from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";

import { useComposerBottomInset } from "../../../components/ComposerSurface";
import { RelativeTime } from "../../../components/RelativeTime";
import { AppBar } from "../../../components/ui/AppBar";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { useContentTopInset } from "../../../components/ui/useBarInset";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { useStableCallback } from "../../../lib/useStableCallback";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { Inspector, useAdaptiveWorkspaceLayout } from "../../layout/AdaptiveWorkspaceLayout";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { useIsVoiceSendPendingForGroup } from "../../voice-input/VoiceInputProvider";
import { MailboxAwayNotice } from "../MailboxAwayNotice";
import { useMailBundleDelayMenu } from "../MailDelay";
import { clearDeliveredMailNotifications } from "../mailNotifications";
import { MailViewportProvider } from "../MailPictures";
import { isShowingMail } from "../mailRouteParams";
import { getHeldMailIds } from "../mailSend";
import { MailUndoNotice } from "../MailUndoNotice";
import { MailVoiceProvider } from "../MailVoice";
import { MailBundleComposer } from "./MailBundleComposer";
import { MailBundleDetailsPane } from "./MailBundleDetailsPane";
import { MailBundleItemRow } from "./MailBundleItemRow";
import { MailBundleNotice, useIsMailboxListVisible } from "./MailBundleNotice";
import { useMailBundle } from "./useMailBundle";

const BUNDLE_CONTENT_MAX_WIDTH = 720;
const BUNDLE_VIEWPORT_BUFFER_PX = 400;
const BUNDLE_SCROLL_BAND_PX = 200;

export function OpenMailBundle(props: {
  readonly environmentId: EnvironmentId;
  readonly bundle: OpenMailBundleSummary;
  readonly routeMailId?: MailId;
  readonly icons: MailIcons;
  readonly queue: ReadonlyArray<MailSummary>;
  readonly returnToList: (() => void) | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const selectDetail = useSelectWorkspaceDetail();
  const { layout, showInspector } = useAdaptiveWorkspaceLayout();
  const listVisible = useIsMailboxListVisible();
  const deviceType = useDeviceType();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const contentTopInset = useContentTopInset();
  const composerBottomInset = useComposerBottomInset();
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));

  const scrollRef = useRef<ScrollViewInstance>(null);
  const contentRef = useRef<ViewInstance>(null);
  const blockerRef = useRef<ViewInstance>(null);
  const focusedInputNodeRef = useRef<{
    readonly note: ViewInstance;
    readonly row: ViewInstance | null;
  } | null>(null);
  const lastContentSizeRef = useRef({ width: 0, height: 0 });
  const rowNodesRef = useRef<Map<MailId, ViewInstance>>(new Map());
  const questionNodesRef = useRef<Map<string, ViewInstance>>(new Map());
  const [composerHeight, setComposerHeight] = useState(140);
  const [composerFocused, setComposerFocused] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(windowHeight);
  const [scrollBand, setScrollBand] = useState(0);
  const [layoutVersion, setLayoutVersion] = useState(0);

  const { environmentId, bundle, routeMailId, icons, queue, returnToList } = props;

  useFocusEffect(
    useCallback(() => {
      const ids = bundle.mails.map((mail) => String(mail.id));
      if (routeMailId !== undefined) ids.push(String(routeMailId));
      void clearDeliveredMailNotifications(String(environmentId), ids);
    }, [bundle.mails, environmentId, routeMailId]),
  );

  const isStillShowing = useStableCallback(() => {
    if (tabActivity?.isActive() === false) return false;
    const state = rootNavigationRef.isReady()
      ? rootNavigationRef.getRootState()
      : navigation.getState();
    return (
      bundle.mails.some(({ id }) =>
        isShowingMail(state, {
          environmentId: String(environmentId),
          mailId: String(id),
        }),
      ) ||
      (routeMailId !== undefined &&
        isShowingMail(state, {
          environmentId: String(environmentId),
          mailId: String(routeMailId),
        }))
    );
  });

  const goOn = useStableCallback(() => {
    if (!isStillShowing()) return;
    const held = getHeldMailIds();
    const available = queue.filter(({ id }) => !held.has(id));
    const remaining = bundle.mails.find(({ id }) => available.some((each) => each.id === id));
    const next =
      remaining?.id ?? (layout.usesSplitView ? nextMailAfterBundle(available, bundle) : null);
    if (next !== null) {
      selectDetail({
        name: "Mail",
        params: { environmentId: String(environmentId), mailId: String(next) },
      });
      return;
    }
    if (returnToList) returnToList();
    else if (navigation.canGoBack()) navigation.goBack();
  });

  const scrollToElement = useStableCallback((node: ViewInstance) => {
    const host = contentRef.current;
    if (!host || typeof node.measureLayout !== "function") return;
    const topInset = Platform.OS === "ios" ? contentTopInset : 0;
    node.measureLayout(
      host,
      (_x, y) =>
        scrollRef.current?.scrollTo({
          y: Math.max(-topInset, y - topInset - 24),
          animated: true,
        }),
      () => undefined,
    );
  });

  const scrollToRow = useStableCallback((mailId: MailId) => {
    const node = rowNodesRef.current.get(mailId);
    if (node !== undefined) scrollToElement(node);
  });

  const registerRowNode = useStableCallback((mailId: MailId, node: ViewInstance | null) => {
    if (node === null) rowNodesRef.current.delete(mailId);
    else rowNodesRef.current.set(mailId, node);
  });

  const registerQuestionNode = useStableCallback(
    (mailId: MailId, questionId: string, node: ViewInstance | null) => {
      const key = `${mailId}:${questionId}`;
      if (node === null) questionNodesRef.current.delete(key);
      else questionNodesRef.current.set(key, node);
    },
  );

  const scrollToQuestion = useStableCallback((mailId: MailId, questionId: string) => {
    const node = questionNodesRef.current.get(`${mailId}:${questionId}`);
    if (node !== undefined) {
      scrollToElement(node);
      return;
    }
    scrollToRow(mailId);
  });

  const scrollToFocusedNote = useStableCallback(
    (target: { readonly note: ViewInstance; readonly row: ViewInstance | null }) => {
      const host = contentRef.current;
      const { note, row } = target;
      if (!host || typeof note.measureLayout !== "function") return;
      if (row === null || typeof row.measureLayout !== "function") {
        scrollToElement(note);
        return;
      }
      const topInset = Platform.OS === "ios" ? contentTopInset : 0;
      const availableHeight = viewportHeight - topInset - composerHeight - keyboardHeight;
      row.measureLayout(
        host,
        (_rowX, rowY) => {
          note.measureLayout(
            host,
            (_noteX, noteY, _noteW, noteH) => {
              const rowTarget = Math.max(-topInset, rowY - topInset - 24);
              const noteBottomFromTop = noteY + noteH - (rowTarget + topInset);
              const fitsBoth = availableHeight <= 0 || noteBottomFromTop + 16 <= availableHeight;
              scrollRef.current?.scrollTo({
                y: fitsBoth ? rowTarget : Math.max(-topInset, noteY - topInset - 24),
                animated: true,
              });
            },
            () => scrollToElement(row),
          );
        },
        () => scrollToElement(note),
      );
    },
  );

  const handleFocusInputNode = useStableCallback(
    (note: ViewInstance | null, row?: ViewInstance | null) => {
      const next = note === null ? null : { note, row: row ?? null };
      focusedInputNodeRef.current = next;
      if (next !== null) scrollToFocusedNote(next);
    },
  );

  const control = useMailBundle(environmentId, bundle, {
    onSent: goOn,
    onScrollToRow: scrollToRow,
    onScrollToQuestion: scrollToQuestion,
  });

  if (pullRefreshing && !control.isRefreshing) setPullRefreshing(false);

  const blockerSeq = control.blocker?.seq ?? 0;
  const revealBlocker = useStableCallback(() => {
    const current = control.blocker;
    if (current === null) return;
    const topInset = Platform.OS === "ios" ? contentTopInset : 0;
    if (blockerRef.current !== null) scrollToElement(blockerRef.current);
    else scrollRef.current?.scrollTo({ y: -topInset, animated: true });
    if (Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(`${current.title}. ${current.description}`);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to the top blocker card and announces it on iOS whenever a blocked send occurs
  useEffect(() => {
    if (blockerSeq === 0) return;
    revealBlocker();
  }, [blockerSeq, revealBlocker]);

  const voiceGroup = bundleVoiceOwnerKey(environmentId, bundle.id);
  const sendPending = useIsVoiceSendPendingForGroup(voiceGroup);
  const allUsersTurn = control.rows.every((row) => row.usersTurn);
  const delay = useMailBundleDelayMenu({
    environmentId,
    bundleId: bundle.id,
    mailIds: bundle.mails.map(({ id }) => id),
    title: bundle.title,
    enabled: allUsersTurn,
    disabled: control.sending || sendPending || control.awayReason !== null,
    onDelayed: goOn,
  });

  const handleRefresh = () => {
    setPullRefreshing(true);
    control.refreshAll();
  };

  const blockerMailId = control.blocker?.mailId ?? null;
  const blockerRowIndex =
    blockerMailId === null
      ? -1
      : control.rows.findIndex(({ summary }) => summary.id === blockerMailId);

  const jumpToRow = (mailId: MailId) => {
    control.setExpanded(mailId, true);
    scrollToRow(mailId);
  };

  const contentMaxWidth = layout.usesSplitView ? BUNDLE_CONTENT_MAX_WIDTH : undefined;
  const rowWidth = Math.max(0, Math.min(windowWidth - 32, contentMaxWidth ?? windowWidth - 32));
  const ScrollComponent = Platform.OS === "ios" ? NativeScrollView : ScrollView;
  const viewport = {
    top: Math.max(0, scrollBand - BUNDLE_VIEWPORT_BUFFER_PX),
    bottom: scrollBand + viewportHeight + BUNDLE_VIEWPORT_BUFFER_PX,
    contentRef,
    layoutVersion,
  };
  const titleDir = textDirection(bundle.title);
  const messageDir = bundle.message ? textDirection(bundle.message) : undefined;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={bundle.title}
        onBackToList={returnToList}
        menus={delay.menus}
        actions={[
          {
            accessibilityLabel: gt`Request details`,
            icon: "info.circle",
            onPress: showInspector,
          },
        ]}
      />
      {delay.customSheet}
      <Inspector
        content={{
          active: "details",
          resetKeys: [bundle.id],
          panes: [
            {
              key: "details",
              render: () => (
                <MailBundleDetailsPane environmentId={environmentId} rows={control.rows} />
              ),
            },
          ],
        }}
      />

      <MailVoiceProvider group={voiceGroup}>
        <ScreenContent surface="screen">
          <MailViewportProvider viewport={viewport}>
            <ScrollComponent
              ref={scrollRef}
              className="flex-1"
              contentInsetAdjustmentBehavior="automatic"
              scrollToOverflowEnabled={Platform.OS === "ios"}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              scrollEventThrottle={120}
              onLayout={(event) => {
                const nextHeight = event.nativeEvent.layout.height;
                if (nextHeight > 0 && Math.abs(nextHeight - viewportHeight) >= 1) {
                  setViewportHeight(nextHeight);
                }
              }}
              onContentSizeChange={(width, height) => {
                if (
                  Math.abs(width - lastContentSizeRef.current.width) < 1 &&
                  Math.abs(height - lastContentSizeRef.current.height) < 1
                ) {
                  return;
                }
                lastContentSizeRef.current = { width, height };
                if (focusedInputNodeRef.current !== null && keyboardHeight > 0) {
                  scrollToFocusedNote(focusedInputNodeRef.current);
                }
                if (control.expandedMailIds.size > 0) {
                  setLayoutVersion((version) => version + 1);
                }
              }}
              onScroll={(event) => {
                const topInset = Platform.OS === "ios" ? contentTopInset : 0;
                const nextBand =
                  Math.floor(
                    Math.max(0, event.nativeEvent.contentOffset.y + topInset) /
                      BUNDLE_SCROLL_BAND_PX,
                  ) * BUNDLE_SCROLL_BAND_PX;
                if (nextBand !== scrollBand) setScrollBand(nextBand);
              }}
              refreshControl={
                <RefreshControl
                  refreshing={pullRefreshing && control.isRefreshing}
                  onRefresh={handleRefresh}
                />
              }
              contentContainerStyle={{
                paddingHorizontal: 16,
                paddingTop: 12,
                paddingBottom: composerHeight + keyboardHeight + 28,
              }}
            >
              <View
                ref={contentRef}
                collapsable={false}
                className="w-full self-center"
                style={contentMaxWidth ? { maxWidth: contentMaxWidth } : undefined}
              >
                <View
                  style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
                  className="flex-row items-start gap-3 border-border pb-4"
                >
                  <View
                    accessible={false}
                    importantForAccessibility="no-hide-descendants"
                    className="mt-1 shrink-0"
                  >
                    <SymbolView
                      name="square.stack.3d.up"
                      size={22}
                      tintColorClassName="accent-icon-muted"
                    />
                  </View>
                  <View className="min-w-0 flex-1 gap-1">
                    <Text
                      accessibilityRole="header"
                      textRole="title"
                      className="font-t3-bold text-foreground"
                      style={titleDir ? { writingDirection: titleDir } : undefined}
                    >
                      {bundle.title}
                    </Text>
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Text textRole="caption" className="text-foreground-muted">
                        {gt`${{ count: bundle.mails.length }} asks`}
                        {" · "}
                        <RelativeTime timestamp={bundle.queuedAt} />
                      </Text>
                      {bundle.isExternal ? (
                        <View className="rounded-md bg-subtle px-2 py-0.5">
                          <Text
                            textRole="caption"
                            numberOfLines={1}
                            className="font-t3-medium text-foreground-muted"
                          >
                            {gt({ context: "mail from an agent outside this app" })`External`}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>
                </View>

                {bundle.message ? (
                  <Text
                    textRole="body"
                    className="mt-4 text-foreground/90"
                    style={messageDir ? { writingDirection: messageDir } : undefined}
                  >
                    {bundle.message}
                  </Text>
                ) : null}

                {control.blocker !== null ? (
                  <View
                    ref={blockerRef}
                    collapsable={false}
                    accessibilityLiveRegion="polite"
                    className="mt-4 gap-3 rounded-2xl border border-danger-border bg-danger p-3.5"
                  >
                    <View className="flex-row items-start gap-2.5">
                      <View
                        className="pt-0.5"
                        accessible={false}
                        importantForAccessibility="no-hide-descendants"
                      >
                        <SymbolView
                          name="exclamationmark.circle"
                          size={16}
                          tintColorClassName="accent-danger-foreground"
                        />
                      </View>
                      <View className="min-w-0 flex-1 gap-1">
                        <Text
                          textRole="footnote"
                          className="font-t3-semibold text-danger-foreground"
                        >
                          {control.blocker.title}
                        </Text>
                        <Text textRole="caption" className="text-foreground-muted">
                          {control.blocker.description}
                        </Text>
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Dismiss`}
                        onPress={control.dismissBlocker}
                        hitSlop={8}
                        className="size-7 items-center justify-center active:opacity-70"
                      >
                        <SymbolView
                          name="xmark"
                          size={13}
                          tintColorClassName="accent-danger-foreground"
                        />
                      </Pressable>
                    </View>
                    {blockerMailId !== null && blockerRowIndex >= 0 ? (
                      <View className="self-start">
                        <Button
                          label={gt`View row ${{ row: blockerRowIndex + 1 }}`}
                          size="compact"
                          tone="secondary"
                          onPress={() => jumpToRow(blockerMailId)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}

                <View className="mt-4 overflow-hidden rounded-2xl border border-border bg-card">
                  {control.rows.map((row, index) => (
                    <View
                      key={row.summary.id}
                      style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                      className={index > 0 ? "border-border" : undefined}
                    >
                      <MailBundleItemRow
                        environmentId={environmentId}
                        row={row}
                        icon={
                          row.detail?.icon ??
                          (row.summary.iconId === undefined ? null : icons[row.summary.iconId])
                        }
                        actions={control.rowActions}
                        canReply={control.canReply}
                        sending={control.sending}
                        hasLoadedOnce={control.hasLoadedOnce}
                        isExpanded={control.expandedMailIds.has(row.summary.id)}
                        isCommenting={control.commentingMailIds.has(row.summary.id)}
                        isBlockerRow={control.blocker?.mailIds.includes(row.summary.id) ?? false}
                        pendingComment={
                          control.pendingRowComment?.mailId === row.summary.id
                            ? control.pendingRowComment.comment
                            : null
                        }
                        rowWidth={rowWidth}
                        scrollToElement={scrollToElement}
                        onFocusInputNode={handleFocusInputNode}
                        onScrollToQuestion={scrollToQuestion}
                        onRegisterNode={registerRowNode}
                        onRegisterQuestionNode={registerQuestionNode}
                      />
                    </View>
                  ))}
                </View>
              </View>
            </ScrollComponent>
          </MailViewportProvider>

          <KeyboardStickyView
            enabled={deviceType !== "duo-unfolded" || composerFocused}
            pointerEvents="box-none"
            style={StyleSheet.absoluteFill}
            offset={{ closed: 0, opened: composerBottomInset }}
          >
            <View
              pointerEvents="box-none"
              style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
              onLayout={(event) => {
                const nextHeight = event.nativeEvent.layout.height;
                setComposerHeight((current) =>
                  Math.abs(current - nextHeight) < 1 ? current : nextHeight,
                );
              }}
            >
              <View
                pointerEvents="box-none"
                className="w-full gap-1.5 self-center px-3 pb-1"
                style={contentMaxWidth ? { maxWidth: contentMaxWidth } : undefined}
              >
                <MailboxAwayNotice environmentId={environmentId} />
                {listVisible ? null : <MailBundleNotice />}
                {listVisible ? null : (
                  <MailUndoNotice openMailKey={`${environmentId}:${bundle.leadMailId}`} />
                )}
              </View>
              <MailBundleComposer
                control={control}
                bottomInset={composerBottomInset}
                contentMaxWidth={contentMaxWidth}
                onScrollToRow={scrollToRow}
                onFocusChange={setComposerFocused}
              />
            </View>
          </KeyboardStickyView>
        </ScreenContent>
      </MailVoiceProvider>
    </View>
  );
}
