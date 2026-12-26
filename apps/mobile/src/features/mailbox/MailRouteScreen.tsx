import {
  mailAgentName,
  mailMachine,
  mailQueue,
  mailToOpenNext,
} from "@t3tools/client-runtime/state/mailbox";
import { isUsersTurn } from "@t3tools/client-runtime/state/mailReply";
import type { EnvironmentId, MailDetail, MailId, MailSummary } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  Platform,
  ScrollView,
  StyleSheet,
  View,
  type ScrollViewInstance,
} from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";

import { useComposerBottomInset } from "../../components/ComposerSurface";
import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { useDeviceType } from "../../native/native-layout-metrics";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentConnection } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Inspector, useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { MailboxErrorCard } from "./MailboxScreen";
import { mailboxEnvironment, useMailboxEnvironmentId, useMailboxState } from "./mailboxState";
import { MailClosedNotice, useMailClosedMeanwhile } from "./MailClosedNotice";
import { MailComposer } from "./MailComposer";
import { MailConversation } from "./MailConversation";
import { MailDelayedNotice, useMailDelayMenu } from "./MailDelay";
import { MailDetailsPane } from "./MailDetailsPane";
import { changeMailDraft } from "./mailDraft";
import { MailGuidelines } from "./MailGuidelines";
import { MailIcon } from "./MailIcon";
import { MailPinsProvider } from "./MailPins";
import { MailQuestions } from "./MailQuestions";
import type { MailRouteParams } from "./mailRouteParams";
import { MAIL_SURFACE } from "./mailSend";
import { MailText } from "./MailText";
import { MailUndoNotice } from "./MailUndoNotice";
import { type MailReplyControl, useMailReply } from "./useMailReply";

const MAIL_CONTENT_MAX_WIDTH = 720;

const isGone = (failure: unknown): boolean =>
  typeof failure === "object" &&
  failure !== null &&
  "_tag" in failure &&
  failure._tag === "MailNotFoundError";

export function MailRouteScreen(props: StaticScreenProps<MailRouteParams>) {
  const gt = useGT();
  const returnToList = useAndroidWorkspaceBack();
  const activeMailboxEnv = useMailboxEnvironmentId();
  const mailbox = useMailboxState();
  const environmentId =
    (props.route.params.environmentId as EnvironmentId | undefined) ?? activeMailboxEnv;
  const mailId = props.route.params.mailId as MailId;
  const queue = mailbox.state === "ready" ? mailQueue(mailbox.view.mails) : [];
  const summaryTitle = queue.find(({ id }) => id === mailId)?.title;

  const { data, error, failure, refresh } = useEnvironmentQuery(
    environmentId === null ? null : mailboxEnvironment.mail({ environmentId, input: { mailId } }),
  );

  if (environmentId !== null && data !== null) {
    return (
      <MailPage
        key={`${environmentId}:${mailId}`}
        environmentId={environmentId}
        mail={data}
        queue={queue}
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
        {environmentId === null || error === null ? (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator />
          </View>
        ) : failure !== null && isGone(failure) ? (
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
  readonly queue: ReadonlyArray<MailSummary>;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const returnToList = useAndroidWorkspaceBack();
  const selectDetail = useSelectWorkspaceDetail();
  const { layout, showInspector } = useAdaptiveWorkspaceLayout();
  const deviceType = useDeviceType();
  const contentTopInset = useContentTopInset();
  const composerBottomInset = useComposerBottomInset();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [composerHeight, setComposerHeight] = useState(110);
  const [composerFocused, setComposerFocused] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);

  const { environmentId, mail, queue, refresh } = props;
  const mailRef = { environmentId, mailId: mail.id };
  const machine = mailMachine(mail.origin);

  const goOn = () => {
    const next = layout.usesSplitView ? mailToOpenNext(queue, mail) : null;
    if (next !== null) {
      selectDetail({
        name: "Mail",
        params: { environmentId: String(environmentId), mailId: String(next.id) },
      });
      return;
    }
    if (returnToList) returnToList();
    else if (navigation.canGoBack()) navigation.goBack();
  };

  const control = useMailReply(mailRef, mail, {
    refresh,
    onSent: () => {
      if (control.usersTurn) {
        goOn();
      } else {
        requestAnimationFrame(() => scrollRef.current?.scrollToEnd({ animated: true }));
      }
    },
  });
  const delay = useMailDelayMenu(control, goOn);
  const closed = useMailClosedMeanwhile(mail);
  useTellMailIsOpen(environmentId, mail.id, control.canReply);

  const handleRefresh = () => {
    setRefreshing(true);
    refresh();
    setRefreshing(false);
  };

  const contentMaxWidth = layout.usesSplitView ? MAIL_CONTENT_MAX_WIDTH : undefined;
  const ScrollComponent = Platform.OS === "ios" ? NativeScrollView : ScrollView;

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
      <MailPinsProvider
        mailRef={mailRef}
        machine={machine}
        messages={mail.messages}
        comments={control.reply.comments}
        canComment={control.canReply && !control.sending}
        onChange={(update) => changeMailDraft(mailRef, update)}
      >
        <ScreenContent surface="screen">
          <ScrollComponent
            ref={scrollRef}
            className="flex-1"
            contentInsetAdjustmentBehavior="never"
            contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={handleRefresh}
                progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
              />
            }
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 12,
              paddingBottom: composerHeight + 28,
            }}
          >
            <View
              className="w-full self-center"
              style={contentMaxWidth ? { maxWidth: contentMaxWidth } : undefined}
            >
              {mail.status.state === "delayed" ? (
                <MailDelayedNotice mailRef={mailRef} title={mail.title} until={mail.status.until} />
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
                />
              </View>
              <MailConversation control={control} machine={machine} />
            </View>
          </ScrollComponent>

          <KeyboardStickyView
            enabled={deviceType !== "duo-unfolded" || composerFocused}
            pointerEvents="box-none"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
            offset={{ closed: 0, opened: composerBottomInset }}
          >
            <View
              pointerEvents="box-none"
              style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
            >
              {layout.usesSplitView ? null : (
                <View className="px-4 pb-1">
                  <MailUndoNotice openMailKey={`${environmentId}:${mail.id}`} />
                </View>
              )}
              <MailComposer
                control={control}
                bottomInset={composerBottomInset}
                contentMaxWidth={contentMaxWidth}
                onHeightChange={setComposerHeight}
                onFocusChange={setComposerFocused}
              />
            </View>
          </KeyboardStickyView>
        </ScreenContent>
      </MailPinsProvider>
    </View>
  );
}

function MailBody(props: {
  readonly mail: MailDetail;
  readonly control: MailReplyControl;
  readonly machine: string;
  readonly showOriginal: boolean;
  readonly onShowSummary: () => void;
}) {
  const { mail, control, machine, showOriginal, onShowSummary } = props;
  const { environmentId } = control.mailRef;
  const [first] = mail.messages;
  const isBeingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  const titleDir = textDirection(mail.title);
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
        <View className="min-w-0 flex-1 gap-1">
          <Text
            accessibilityRole="header"
            textRole="title"
            className="font-t3-bold text-foreground"
            style={titleDir ? { writingDirection: titleDir } : undefined}
          >
            {mail.title}
          </Text>
          <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
            {mailAgentName(mail.origin)}
            {" · "}
            <RelativeTime timestamp={mail.sentAt} />
          </Text>
        </View>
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
            {mail.kind === "money" ? <MailGuidelines environmentId={environmentId} /> : null}
            <MailQuestions control={control} message={first} />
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
