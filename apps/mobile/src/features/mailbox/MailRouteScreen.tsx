import { useAtomValue } from "@effect/atom-react";
import { forgetComposerPanelFill } from "@t3tools/client-runtime/state/composer-panel";
import {
  isMailDelayed,
  type MailboxView,
  mailMachine,
  mailQueue,
  mailRowTime,
  mailToOpenNextFrom,
  replyBringingMailBack,
} from "@t3tools/client-runtime/state/mailbox";
import {
  leadMailIdForOpenMail,
  type RememberedMailBundle,
  resolveMailRouteTarget,
} from "@t3tools/client-runtime/state/mailBundle";
import { isUsersTurn } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  type MailDetail,
  type MailId,
  mailIsMoney,
  type MailReply,
  type MailSummary,
} from "@t3tools/contracts";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react-native";
import { use, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  Platform,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type ViewInstance,
} from "react-native";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";

import { useComposerBottomInset } from "../../components/ComposerSurface";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { useDeviceType } from "../../native/native-layout-metrics";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentConnection } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Inspector, useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { openSettings } from "../settings/settings-navigation";
import {
  isVoiceSendPendingForGroup,
  useIsVoiceSendPendingForGroup,
} from "../voice-input/VoiceInputProvider";
import {
  MailBundleNotice,
  useBundleNotices,
  useIsMailboxListVisible,
} from "./bundle/MailBundleNotice";
import { OpenMailBundle } from "./bundle/OpenMailBundle";
import { MailCardsProvider } from "./cards/MailCardsProvider";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { MailboxErrorCard } from "./MailboxScreen";
import { mailboxEnvironment, useMailboxEnvironmentId, useMailboxState } from "./mailboxState";
import { MailClosedNotice, useMailClosedMeanwhile } from "./MailClosedNotice";
import { leaveWaiting, rememberWaiting } from "./mailChat";
import { MailCommentEditorsProvider } from "./mailCommentEditor";
import { MailComposer } from "./MailComposer";
import { MailConversation, mailConversationTail } from "./MailConversation";
import { MailDelayedNotice, useMailDelayMenu } from "./MailDelay";
import { MailDetailsPane } from "./MailDetailsPane";
import { mailReplyVoiceOwnerKey } from "./mailDictation";
import { changeMailDraft, registerMailDraftEditor, saveMailDraft } from "./mailDraft";
import { MailGuidelines } from "./MailGuidelines";
import { MailHeading } from "./MailHeading";
import { MailIcon } from "./MailIcon";
import { clearDeliveredMailNotifications } from "./mailNotifications";
import { MailViewportProvider } from "./MailPictures";
import { MailPinsProvider } from "./MailPinsProvider";
import { MailQuestions } from "./MailQuestions";
import { isShowingMail, type MailRouteParams } from "./mailRouteParams";
import { isMailSending, MAIL_SURFACE } from "./mailSend";
import { MailText } from "./MailText";
import { MailTextCommentsProvider } from "./MailTextComments";
import { MailUndoNotice } from "./MailUndoNotice";
import { MailVoiceProvider } from "./MailVoice";
import { type MailReplyControl, useMailReply } from "./useMailReply";

const MAIL_CONTENT_MAX_WIDTH = 720;
const MAIL_VIEWPORT_BUFFER_PX = 400;
const MAIL_SCROLL_BAND_PX = 200;
const MAIL_STICK_TO_BOTTOM_PX = 80;
const EMPTY_MAILBOX_RESULT = Atom.make(AsyncResult.initial<MailboxView, never>(true));

const isGone = (failure: unknown): boolean =>
  typeof failure === "object" &&
  failure !== null &&
  "_tag" in failure &&
  failure._tag === "MailNotFoundError";

interface RememberedRouteBundleState {
  readonly environmentId: EnvironmentId;
  readonly remembered: RememberedMailBundle;
}

function sameRememberedRouteBundle(
  a: RememberedRouteBundleState | null,
  b: RememberedRouteBundleState | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.environmentId === b.environmentId &&
    a.remembered.routeMailId === b.remembered.routeMailId &&
    a.remembered.targetMailId === b.remembered.targetMailId &&
    a.remembered.bundleId === b.remembered.bundleId
  );
}

function useSyncMailRouteParams(
  environmentId: EnvironmentId | null,
  replaceToMailId: MailId | null,
) {
  const navigation = useNavigation();
  // Only while focused: a screen kept as a placeholder throws on any navigation action.
  useFocusEffect(
    useCallback(() => {
      if (environmentId === null || replaceToMailId === null) return;
      navigation.setParams({
        environmentId: String(environmentId),
        mailId: String(replaceToMailId),
      });
    }, [environmentId, navigation, replaceToMailId]),
  );
}

function MailRouteFallbackNotices() {
  const listVisible = useIsMailboxListVisible();
  const composerBottomInset = useComposerBottomInset();
  const hasNotice = useBundleNotices().length > 0;
  if (listVisible || !hasNotice) return null;
  return (
    <View
      pointerEvents="box-none"
      className="w-full px-3 pt-1"
      style={{ paddingBottom: Math.max(composerBottomInset, 12) }}
    >
      <MailBundleNotice />
    </View>
  );
}

export function MailRouteScreen(props: StaticScreenProps<MailRouteParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const returnToList = useAndroidWorkspaceBack();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const activeMailboxEnv = useMailboxEnvironmentId();
  const mailbox = useMailboxState();
  const environmentId =
    (props.route.params.environmentId as EnvironmentId | undefined) ?? activeMailboxEnv;
  const mailId = props.route.params.mailId as MailId;
  const hasTargetEnvironment =
    environmentId !== null &&
    (catalog.entries.has(environmentId) ||
      (mailbox.state === "ready" && mailbox.environmentId === environmentId));
  const environmentMissing = catalog.isReady && environmentId !== null && !hasTargetEnvironment;
  const [rememberedState, setRememberedState] = useState<RememberedRouteBundleState | null>(null);
  const needsOtherMailbox =
    hasTargetEnvironment && (mailbox.state !== "ready" || mailbox.environmentId !== environmentId);
  const otherMailbox = useAtomValue(
    needsOtherMailbox ? mailboxEnvironment.mailbox(environmentId) : EMPTY_MAILBOX_RESULT,
  );
  const routeView =
    environmentId === null
      ? null
      : mailbox.state === "ready" && mailbox.environmentId === environmentId
        ? mailbox.view
        : Option.getOrNull(AsyncResult.value(otherMailbox));
  const mails = routeView?.mails ?? [];
  const queue = mailQueue(mails);
  const activeRemembered =
    environmentId !== null &&
    routeView !== null &&
    rememberedState !== null &&
    rememberedState.environmentId === environmentId
      ? rememberedState.remembered
      : null;
  const resolved =
    environmentId !== null && routeView !== null
      ? resolveMailRouteTarget(queue, mailId, activeRemembered)
      : null;

  if (environmentId !== null && routeView !== null) {
    const nextRemembered = resolved === null ? null : resolved.nextRemembered;
    const nextRememberedState =
      nextRemembered === null ? null : { environmentId, remembered: nextRemembered };
    if (!sameRememberedRouteBundle(rememberedState, nextRememberedState)) {
      setRememberedState(nextRememberedState);
    }
  }

  const bundle = resolved?.target.kind === "bundle" ? resolved.target.bundle : null;
  const targetMailId = resolved?.target.mailId ?? mailId;
  const replaceToMailId =
    environmentId !== null && resolved !== null && resolved.target.mailId !== mailId
      ? resolved.target.mailId
      : null;

  useSyncMailRouteParams(environmentId, replaceToMailId);

  const summaryTitle = mails.find(({ id }) => id === targetMailId)?.title;

  const { data, error, failure, isPending, refresh } = useEnvironmentQuery(
    environmentId === null || bundle !== null || !catalog.isReady || !hasTargetEnvironment
      ? null
      : mailboxEnvironment.mail({ environmentId, input: { mailId: targetMailId } }),
  );
  const gone =
    data === null
      ? failure !== null && isGone(failure)
      : data.status.state === "closed" && data.status.outcome === "withdrawn";

  useFocusEffect(
    useCallback(() => {
      if (environmentId === null) return;
      void clearDeliveredMailNotifications(
        String(environmentId),
        targetMailId === mailId ? [String(mailId)] : [String(mailId), String(targetMailId)],
      );
      if (gone) {
        forgetComposerPanelFill(appAtomRegistry, { environmentId, id: targetMailId });
      }
    }, [environmentId, gone, mailId, targetMailId]),
  );

  if (environmentId !== null && routeView !== null && bundle !== null) {
    return (
      <OpenMailBundle
        key={`${environmentId}:${bundle.id}`}
        environmentId={environmentId}
        bundle={bundle}
        routeMailId={mailId}
        icons={routeView.icons}
        queue={queue}
        returnToList={returnToList}
      />
    );
  }

  if (environmentId !== null && data !== null) {
    return (
      <MailPage
        key={`${environmentId}:${targetMailId}`}
        environmentId={environmentId}
        mail={data}
        routeMailId={mailId}
        mails={mails}
        isRefreshing={isPending}
        returnToList={returnToList}
        refresh={refresh}
      />
    );
  }

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={summaryTitle ?? gt({ context: "mailbox" })`Mail`}
        onBackToList={returnToList}
      />
      <ScreenContent>
        {environmentMissing ? (
          <View className="flex-1 px-4">
            <MailboxErrorCard
              title={gt`This mail couldn't be opened`}
              detail={gt`The mailbox machine isn't connected to this app.`}
              actionLabel={gt`Open settings`}
              onAction={() => openSettings(navigation, "SettingsEnvironments")}
            />
          </View>
        ) : environmentId === null || error === null ? (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator />
          </View>
        ) : gone ? (
          <View className="flex-1 items-center justify-center px-6">
            <Text textRole="title" className="text-center font-t3-bold text-foreground">
              <T>This mail isn't in the mailbox any more</T>
            </Text>
          </View>
        ) : (
          <View className="flex-1 px-4">
            <MailboxErrorCard
              title={gt`This mail couldn't be opened`}
              detail={gt`The mailbox didn't answer.`}
              actionLabel={gt`Retry`}
              onAction={refresh}
            />
          </View>
        )}
        <MailRouteFallbackNotices />
      </ScreenContent>
    </View>
  );
}

function useTellMailIsOpen(environmentId: EnvironmentId, mailId: MailId, canTell: boolean) {
  const opened = useAtomCommand(mailboxEnvironment.opened, { reportFailure: false });
  const left = useAtomCommand(mailboxEnvironment.left, { reportFailure: false });
  useFocusEffect(
    useCallback(() => {
      if (!canTell) return;
      let isOpen = true;
      const sendOpened = () => {
        if (isOpen) return;
        isOpen = true;
        void opened({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
      };
      const sendLeft = () => {
        if (!isOpen) return;
        isOpen = false;
        void left({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
      };
      void opened({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") sendOpened();
        else sendLeft();
      });
      return () => {
        subscription.remove();
        sendLeft();
      };
    }, [canTell, environmentId, left, mailId, opened]),
  );
}

function MailPage(props: {
  readonly environmentId: EnvironmentId;
  readonly mail: MailDetail;
  readonly routeMailId?: MailId;
  readonly mails: ReadonlyArray<MailSummary>;
  readonly isRefreshing: boolean;
  readonly returnToList: (() => void) | undefined;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const selectDetail = useSelectWorkspaceDetail();
  const { layout, showInspector } = useAdaptiveWorkspaceLayout();
  const listVisible = useIsMailboxListVisible();
  const deviceType = useDeviceType();
  const { height: windowHeight } = useWindowDimensions();
  const contentTopInset = useContentTopInset();
  const composerBottomInset = useComposerBottomInset();
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  const scrollRef = useRef<ScrollViewInstance>(null);
  const contentRef = useRef<ViewInstance>(null);
  const lastContentSizeRef = useRef({ width: 0, height: 0 });
  const viewportHeightRef = useRef(windowHeight);
  const lastBottomInsetRef = useRef(0);
  const stickToBottomRef = useRef(true);
  const initialScrollPendingRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const lastOffsetYRef = useRef<number | null>(null);
  const prevTailRef = useRef<{ readonly count: number; readonly id: string | null } | null>(null);
  const [composerHeight, setComposerHeight] = useState(110);
  const [composerFocused, setComposerFocused] = useState(false);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(windowHeight);
  const [scrollBand, setScrollBand] = useState(0);
  const [layoutVersion, setLayoutVersion] = useState(0);

  const { environmentId, mail, routeMailId, mails, isRefreshing, returnToList, refresh } = props;
  if (pullRefreshing && !isRefreshing) setPullRefreshing(false);
  const mailRef = { environmentId, mailId: mail.id };
  const machine = mailMachine(mail.origin);

  const isStillShowing = () => {
    if (tabActivity?.isActive() === false) return false;
    const state = rootNavigationRef.isReady()
      ? rootNavigationRef.getRootState()
      : navigation.getState();
    return (
      isShowingMail(state, {
        environmentId: String(environmentId),
        mailId: String(mail.id),
      }) ||
      (routeMailId !== undefined &&
        isShowingMail(state, {
          environmentId: String(environmentId),
          mailId: String(routeMailId),
        }))
    );
  };

  const goOn = () => {
    if (!isStillShowing()) return;
    const next = layout.usesSplitView ? mailToOpenNextFrom(mails, mail) : null;
    if (next !== null) {
      const nextId = leadMailIdForOpenMail(mailQueue(mails), next.id) ?? next.id;
      selectDetail({
        name: "Mail",
        params: { environmentId: String(environmentId), mailId: String(nextId) },
      });
      return;
    }
    if (returnToList) returnToList();
    else if (navigation.canGoBack()) navigation.goBack();
  };

  const control = useMailReply(mailRef, mail, {
    refresh,
    onSent: (staysOpen) => {
      if (!isStillShowing()) return;
      if (!staysOpen && control.usersTurn) {
        goOn();
      } else {
        stickToBottomRef.current = true;
        programmaticScrollRef.current = true;
        requestAnimationFrame(() => scrollRef.current?.scrollToEnd({ animated: true }));
      }
    },
  });
  const { count: conversationCount, id: conversationTailId } = mailConversationTail(
    mail,
    control.messages,
  );
  const hasConversation = conversationCount > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to the latest conversation message on open and arrival while keeping opening-only mails at top
  useEffect(() => {
    const prev = prevTailRef.current;
    prevTailRef.current = { count: conversationCount, id: conversationTailId };
    if (prev === null) {
      if (hasConversation) {
        stickToBottomRef.current = true;
        initialScrollPendingRef.current = true;
        programmaticScrollRef.current = false;
        scrollRef.current?.scrollToEnd({ animated: false });
      } else {
        initialScrollPendingRef.current = false;
        programmaticScrollRef.current = false;
      }
      return;
    }
    const arrived =
      conversationCount > prev.count ||
      (conversationTailId !== null &&
        conversationTailId !== prev.id &&
        conversationCount >= prev.count);
    if (arrived && stickToBottomRef.current) {
      programmaticScrollRef.current = false;
      scrollRef.current?.scrollToEnd({ animated: false });
    }
  }, [hasConversation, conversationCount, conversationTailId]);
  const voiceGroup = mailReplyVoiceOwnerKey(environmentId, mail);
  const sendPending = useIsVoiceSendPendingForGroup(voiceGroup);
  const editingLocked = control.sending || sendPending;
  const delay = useMailDelayMenu(control, goOn, sendPending);
  const closed = useMailClosedMeanwhile(mail);
  const waitingOnAgent = mail.status.state === "open" && mail.status.waitingOnAgent !== undefined;
  useFocusEffect(
    useCallback(() => {
      if (waitingOnAgent) rememberWaiting({ environmentId, mailId: mail.id });
    }, [environmentId, mail.id, waitingOnAgent]),
  );
  useFocusEffect(
    useCallback(() => () => leaveWaiting(environmentId, mail.id), [environmentId, mail.id]),
  );
  useTellMailIsOpen(environmentId, mail.id, control.canReply);

  const handleRefresh = () => {
    setPullRefreshing(true);
    refresh();
  };

  const contentMaxWidth = layout.usesSplitView ? MAIL_CONTENT_MAX_WIDTH : undefined;
  const ScrollComponent = Platform.OS === "ios" ? NativeScrollView : ScrollView;
  const viewport = {
    top: Math.max(0, scrollBand - MAIL_VIEWPORT_BUFFER_PX),
    bottom: scrollBand + viewportHeight + MAIL_VIEWPORT_BUFFER_PX,
    contentRef,
    layoutVersion,
  };

  const updateDraft = (update: (reply: MailReply) => MailReply) => {
    if (isMailSending(mailRef) || isVoiceSendPendingForGroup(voiceGroup)) return false;
    return changeMailDraft(mailRef, update);
  };

  const flushDraft = () => {
    void saveMailDraft(mailRef);
  };

  const registerDraftEditor = (flush: () => void) => registerMailDraftEditor(mailRef, flush);

  const recalculateOpeningStickiness = (contentHeight: number, layoutHeight: number) => {
    if (hasConversation || contentHeight <= 0 || layoutHeight <= 0) return;
    stickToBottomRef.current =
      contentHeight + lastBottomInsetRef.current - ((lastOffsetYRef.current ?? 0) + layoutHeight) <=
      MAIL_STICK_TO_BOTTOM_PX;
  };

  const syncScrollPosition = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement, contentInset } = event.nativeEvent;
    initialScrollPendingRef.current = false;
    programmaticScrollRef.current = false;
    lastOffsetYRef.current = contentOffset.y;
    const bottomInset = contentInset?.bottom ?? 0;
    lastBottomInsetRef.current = bottomInset;
    if (layoutMeasurement.height > 0) viewportHeightRef.current = layoutMeasurement.height;
    stickToBottomRef.current =
      contentSize.height + bottomInset - (contentOffset.y + layoutMeasurement.height) <=
      MAIL_STICK_TO_BOTTOM_PX;
  };

  const scrollToElement = (node: ViewInstance) => {
    const host = contentRef.current;
    if (!host || typeof node.measureLayout !== "function") return;
    initialScrollPendingRef.current = false;
    programmaticScrollRef.current = false;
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
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={mail.title}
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
          resetKeys: [mail.id],
          panes: [
            {
              key: "details",
              render: () => (
                <MailDetailsPane
                  environmentId={environmentId}
                  mail={mail}
                  showOriginal={showOriginal}
                  onToggleOriginal={() => setShowOriginal((current) => !current)}
                />
              ),
            },
          ],
        }}
      />
      <MailVoiceProvider group={voiceGroup}>
        <MailCommentEditorsProvider mailId={mail.id} sending={editingLocked}>
          <MailPinsProvider
            mailRef={mailRef}
            machine={machine}
            messages={mail.messages}
            comments={control.reply.comments}
            canComment={control.canReply && !editingLocked}
            sending={editingLocked}
            onChange={updateDraft}
            onFlushDraft={flushDraft}
            onRegisterEditor={registerDraftEditor}
          >
            <MailTextCommentsProvider
              mailId={mail.id}
              messages={mail.messages}
              comments={control.reply.comments}
              canComment={control.canReply && !editingLocked}
              sending={editingLocked}
              onChange={updateDraft}
              onFlushDraft={flushDraft}
              onRegisterEditor={registerDraftEditor}
              scrollToElement={scrollToElement}
            >
              <MailCardsProvider
                mail={mail}
                mailRef={mailRef}
                machine={machine}
                messages={mail.messages}
                comments={control.reply.comments}
                canComment={control.canReply && !editingLocked}
                sending={editingLocked}
                onChange={updateDraft}
                onFlushDraft={flushDraft}
                onRegisterEditor={registerDraftEditor}
              >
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
                        if (nextHeight <= 0) return;
                        viewportHeightRef.current = nextHeight;
                        if (Math.abs(nextHeight - viewportHeight) >= 1) {
                          setViewportHeight(nextHeight);
                        }
                        recalculateOpeningStickiness(lastContentSizeRef.current.height, nextHeight);
                      }}
                      onContentSizeChange={(width, height) => {
                        if (
                          Math.abs(width - lastContentSizeRef.current.width) < 1 &&
                          Math.abs(height - lastContentSizeRef.current.height) < 1
                        ) {
                          return;
                        }
                        lastContentSizeRef.current = { width, height };
                        setLayoutVersion((version) => version + 1);
                        if (hasConversation) {
                          if (initialScrollPendingRef.current || stickToBottomRef.current) {
                            initialScrollPendingRef.current = false;
                            programmaticScrollRef.current = false;
                            scrollRef.current?.scrollToEnd({ animated: false });
                          }
                        } else {
                          recalculateOpeningStickiness(height, viewportHeightRef.current);
                        }
                      }}
                      onScrollBeginDrag={() => {
                        initialScrollPendingRef.current = false;
                        programmaticScrollRef.current = false;
                      }}
                      onScrollEndDrag={syncScrollPosition}
                      onMomentumScrollEnd={syncScrollPosition}
                      onScroll={(event) => {
                        const { contentOffset, contentSize, layoutMeasurement, contentInset } =
                          event.nativeEvent;
                        const topInset = Platform.OS === "ios" ? contentTopInset : 0;
                        const nextBand =
                          Math.floor(
                            Math.max(0, contentOffset.y + topInset) / MAIL_SCROLL_BAND_PX,
                          ) * MAIL_SCROLL_BAND_PX;
                        if (nextBand !== scrollBand) setScrollBand(nextBand);

                        const bottomInset = contentInset?.bottom ?? 0;
                        lastBottomInsetRef.current = bottomInset;
                        if (layoutMeasurement.height > 0) {
                          viewportHeightRef.current = layoutMeasurement.height;
                        }
                        const nearBottom =
                          contentSize.height +
                            bottomInset -
                            (contentOffset.y + layoutMeasurement.height) <=
                          MAIL_STICK_TO_BOTTOM_PX;
                        const prevY = lastOffsetYRef.current;
                        lastOffsetYRef.current = contentOffset.y;

                        if (
                          initialScrollPendingRef.current &&
                          Platform.OS === "ios" &&
                          prevY === null &&
                          contentOffset.y < 0
                        ) {
                          return;
                        }
                        initialScrollPendingRef.current = false;
                        if (programmaticScrollRef.current) {
                          if (nearBottom) {
                            programmaticScrollRef.current = false;
                            stickToBottomRef.current = true;
                          } else if (prevY === null || contentOffset.y <= prevY) {
                            programmaticScrollRef.current = false;
                            stickToBottomRef.current = false;
                          }
                          return;
                        }
                        stickToBottomRef.current = nearBottom;
                      }}
                      refreshControl={
                        <RefreshControl
                          refreshing={pullRefreshing && isRefreshing}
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
                        {isMailDelayed(mail) ? (
                          <MailDelayedNotice
                            mailRef={mailRef}
                            title={mail.title}
                            until={mailRowTime(mail)}
                            waitingReplyId={replyBringingMailBack(mail)?.id}
                          />
                        ) : null}
                        {closed ? (
                          <View className="mb-4">
                            <MailClosedNotice mail={mail} closed={closed} onDismiss={goOn} />
                          </View>
                        ) : null}
                        <View className={cn(closed !== null && "opacity-60")}>
                          <MailBody
                            mail={mail}
                            control={control}
                            machine={machine}
                            showOriginal={showOriginal}
                            onShowSummary={() => setShowOriginal(false)}
                            scrollToElement={scrollToElement}
                          />
                        </View>
                        <MailConversation control={control} machine={machine} />
                      </View>
                    </ScrollComponent>
                  </MailViewportProvider>

                  <KeyboardStickyView
                    enabled={deviceType !== "duo-unfolded" || composerFocused}
                    pointerEvents="box-none"
                    style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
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
                          <MailUndoNotice openMailKey={`${environmentId}:${mail.id}`} />
                        )}
                      </View>
                      <MailComposer
                        control={control}
                        bottomInset={composerBottomInset}
                        contentMaxWidth={contentMaxWidth}
                        onFocusChange={setComposerFocused}
                      />
                    </View>
                  </KeyboardStickyView>
                </ScreenContent>
              </MailCardsProvider>
            </MailTextCommentsProvider>
          </MailPinsProvider>
        </MailCommentEditorsProvider>
      </MailVoiceProvider>
    </View>
  );
}

export function MailBody(props: {
  readonly mail: MailDetail;
  readonly control: MailReplyControl;
  readonly machine: string;
  readonly showOriginal: boolean;
  readonly onShowSummary: () => void;
  readonly scrollToElement?: ((node: ViewInstance) => void) | undefined;
}) {
  const { mail, control, machine, showOriginal, onShowSummary, scrollToElement } = props;
  const { environmentId } = control.mailRef;
  const [first] = mail.messages;
  const isBeingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  const bodyText =
    first.by === "agent"
      ? showOriginal || mail.written === null
        ? first.body
        : mail.written.message
      : "";

  return (
    <View>
      <View
        style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
        className="flex-row items-start gap-3 border-border pb-4"
      >
        <View className="mt-1 shrink-0">
          <MailIcon icon={mail.icon} origin={mail.origin} size={24} />
        </View>
        <MailHeading mail={mail} />
      </View>

      <View className="gap-4 pt-4">
        {isBeingWritten ? (
          <QuietLine icon="pencil">
            <T>Being summarized. Until then, this is the agent's own message.</T>
          </QuietLine>
        ) : null}
        {showOriginal && mail.written !== null ? (
          <View className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2">
            <Text textRole="caption" className="text-foreground-muted">
              <T>Showing original message</T>
            </Text>
            <Text
              accessibilityRole="button"
              textRole="caption"
              onPress={onShowSummary}
              className="font-t3-semibold text-primary-text"
            >
              <T>View summarized message</T>
            </Text>
          </View>
        ) : null}
        {first.by === "agent" ? (
          <>
            <MailText message={first} text={bodyText} />
            {mailIsMoney(mail) ? <MailGuidelines environmentId={environmentId} /> : null}
            <MailQuestions control={control} message={first} scrollToElement={scrollToElement} />
          </>
        ) : null}
        <SenderAway mail={mail} machine={machine} />
      </View>
    </View>
  );
}

function SenderAway(props: { readonly mail: MailDetail; readonly machine: string }) {
  const gt = useGT();
  const { mail, machine } = props;
  const { arrivedOver, claimed } = mail.origin;
  const { connection } = useEnvironmentConnection(
    arrivedOver.via === "link" ? claimed.environmentId : null,
  );
  const phase = connection?.phase;
  const isAway = phase === "offline" || phase === "error" || phase === "reconnecting";
  if (!isAway || !isUsersTurn(mail)) return null;

  return (
    <QuietLine icon="wifi.slash">
      {gt`${{ machine }} can't be reached. It gets your answer when it's back.`}
    </QuietLine>
  );
}

function QuietLine(props: {
  readonly icon: "pencil" | "wifi.slash";
  readonly children: ReactNode;
}) {
  return (
    <View accessibilityLiveRegion="polite" className="flex-row items-center gap-2">
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name={props.icon} size={14} tintColorClassName="accent-icon-muted" />
      </View>
      <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
        {props.children}
      </Text>
    </View>
  );
}
