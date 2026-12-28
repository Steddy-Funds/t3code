import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  compareWorkingMails,
  isMailDelayed,
  mailAgentName,
  mailCrowd,
  mailDelayed,
  mailDelayedCount,
  mailQueue,
  mailRowTime,
  mailTag,
  mailWorking,
  mergeClosedMailPages,
  replyBringingMailBack,
  type MailIcons,
  type MailboxView,
} from "@t3tools/client-runtime/state/mailbox";
import { mailQueueRows } from "@t3tools/client-runtime/state/mailBundle";
import type { EnvironmentId, MailProjectIcon, MailSummary } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useMemo, useState } from "react";
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { usePaneRole } from "../../components/ui/Pane";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { environmentCatalog } from "../../connection/catalog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useHardwareBack } from "../../lib/backHandler";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useFabScroll } from "../home/FabScrollContext";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { openSettings } from "../settings/settings-navigation";
import { MailBundleNotice, useIsMailboxListVisible } from "./bundle/MailBundleNotice";
import { MailBundleRow } from "./bundle/MailBundleRow";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import {
  mailboxEnvironment,
  type MailboxState,
  useMailboxState,
  useMailboxSupportsDelay,
  useStuckMail,
} from "./mailboxState";
import { agentClosedInView, isAgentClosed, rememberWaiting, useWaitingInView } from "./mailChat";
import { BringBackMail, mailReturnTime } from "./MailDelay";
import { MailIcon } from "./MailIcon";
import { isSelectedMailKey, selectedMailIdFor } from "./mailRouteParams";
import { MailUndoNotice } from "./MailUndoNotice";
import { StuckMailNotice } from "./StuckMailNotice";

type MailList = "waiting" | "delayed" | "answered";

export function MailboxScreen(props: {
  readonly sidebar?: boolean;
  readonly selectedMailKey?: string | null;
}) {
  const primaryColumn = use(NativePrimaryColumnContext);
  const paneRole = usePaneRole();
  const sidebar = props.sidebar === true || (primaryColumn !== null && paneRole === "sidebar");
  const listVisible = useIsMailboxListVisible();
  const showNotices = !sidebar || listVisible;
  const selectedKey = props.selectedMailKey ?? primaryColumn?.selectedMailKey ?? null;
  const mailbox = useMailboxState();
  const supportsDelay = useMailboxSupportsDelay();
  const stuck = useStuckMail();
  const [list, setList] = useState<MailList>("waiting");
  const [workingExpanded, setWorkingExpanded] = useState(true);
  const delayedCount =
    mailbox.state === "ready" && supportsDelay ? mailDelayedCount(mailbox.view.mails) : 0;
  if (list === "delayed" && mailbox.state === "ready" && delayedCount === 0) setList("waiting");
  const workspace = useWorkspaceTabControls();
  const onFabScroll = useFabScroll();
  const insets = useSafeAreaInsets();
  const changeList = (next: MailList) => {
    setList(next);
  };
  useHardwareBack(!sidebar && list !== "waiting" && mailbox.state === "ready", () => {
    changeList("waiting");
    return true;
  });
  const columnSafeBottom = useNativeColumnLayoutMetrics()?.safeArea.bottom;
  const bottomSafeArea =
    Platform.OS === "ios" ? (columnSafeBottom ?? insets.bottom) : insets.bottom;
  const [noticeHeight, setNoticeHeight] = useState(0);
  const noticeBottom = Math.max(bottomSafeArea, workspace?.bottomClearance ?? 0) + 8;
  const [refreshing, setRefreshing] = useState(false);
  const retryNow = useAtomCommand(environmentCatalog.retryNow);

  const handleRefresh = () => {
    setRefreshing(true);
    if (list === "answered" && mailbox.state === "ready") {
      appAtomRegistry.refresh(
        mailboxEnvironment.closed({ environmentId: mailbox.environmentId, input: {} }),
      );
    }
    const run =
      mailbox.state === "ready"
        ? Promise.resolve(
            appAtomRegistry.refresh(mailboxEnvironment.mailbox(mailbox.environmentId)),
          )
        : mailbox.state === "unreachable" && mailbox.inThisApp
          ? Promise.resolve(retryNow(mailbox.environmentId))
          : Promise.resolve();
    void run.finally(() => setRefreshing(false));
  };

  const ScrollComponent = Platform.OS === "ios" ? NativeScrollView : ScrollView;

  return (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <ScrollComponent
        key={list}
        alwaysBounceVertical
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        contentInsetAdjustmentBehavior="automatic"
        onScroll={onFabScroll}
        scrollEventThrottle={16}
        contentContainerStyle={{
          flexGrow: 1,
          paddingTop: 12,
          paddingHorizontal: sidebar ? 12 : 16,
          paddingBottom:
            (Platform.OS === "ios" ? Math.max(0, noticeBottom - bottomSafeArea) : noticeBottom) +
            noticeHeight +
            8,
          gap: 12,
        }}
        refreshControl={
          mailbox.state === "ready" || (mailbox.state === "unreachable" && mailbox.inThisApp) ? (
            <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
          ) : undefined
        }
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
      >
        {stuck.map((entry) => (
          <StuckMailNotice key={`${entry.environmentId}:${entry.mailbox}`} stuck={entry} />
        ))}
        {mailbox.state === "loading" ? (
          <LoadingRows />
        ) : mailbox.state === "ready" ? (
          <MailboxList
            list={list}
            delayedCount={delayedCount}
            onChange={changeList}
            workingExpanded={workingExpanded}
            onToggleWorking={() => setWorkingExpanded((current) => !current)}
            environmentId={mailbox.environmentId}
            view={mailbox.view}
            sidebar={sidebar}
            selectedKey={selectedKey}
          />
        ) : (
          <MailboxAway mailbox={mailbox} />
        )}
      </ScrollComponent>
      {showNotices ? (
        <View
          pointerEvents="box-none"
          className="absolute inset-x-4 z-50 gap-2"
          style={{ bottom: noticeBottom }}
          onLayout={(event) => setNoticeHeight(event.nativeEvent.layout.height)}
        >
          <MailboxAwayNotice />
          <MailBundleNotice />
          <MailUndoNotice openMailKey={selectedKey} />
        </View>
      ) : null}
    </View>
  );
}

interface MailListProps {
  readonly environmentId: EnvironmentId;
  readonly view: MailboxView;
  readonly sidebar: boolean;
  readonly selectedKey: string | null;
}

function MailboxList({
  list,
  onChange,
  delayedCount,
  workingExpanded,
  onToggleWorking,
  ...props
}: MailListProps & {
  readonly list: MailList;
  readonly onChange: (list: MailList) => void;
  readonly delayedCount: number;
  readonly workingExpanded: boolean;
  readonly onToggleWorking: () => void;
}) {
  const gt = useGT();
  const delayed = gt({ context: "list of delayed mails" })`Delayed`;
  const answered = gt({ context: "list of closed mails" })`Answered`;
  if (list === "waiting") {
    return (
      <>
        <MailQueueContent
          {...props}
          workingExpanded={workingExpanded}
          onToggleWorking={onToggleWorking}
        />
        <View>
          {delayedCount > 0 ? (
            <MailListLink
              label={delayed}
              count={delayedCount}
              onPress={() => onChange("delayed")}
            />
          ) : null}
          <MailListLink label={answered} onPress={() => onChange("answered")} />
        </View>
      </>
    );
  }
  return (
    <>
      <View className="flex-row items-center justify-between gap-2">
        <Button
          icon="chevron.left"
          label={gt({ context: "mailbox" })`Mail`}
          tone="text"
          size="compact"
          onPress={() => onChange("waiting")}
        />
        <Text
          accessibilityRole="header"
          textRole="body"
          className="shrink font-t3-semibold text-foreground"
          numberOfLines={1}
        >
          {list === "delayed" ? delayed : answered}
        </Text>
      </View>
      {list === "delayed" ? (
        <MailRows {...props} label={delayed} mails={mailDelayed(props.view.mails)} />
      ) : (
        <AnsweredMail
          key={`${props.environmentId}:${props.view.closedRevision}`}
          {...props}
          label={answered}
        />
      )}
    </>
  );
}

function MailListLink(props: {
  readonly label: string;
  readonly count?: number;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-12 flex-row items-center gap-2 rounded-xl px-3 active:bg-subtle/70"
    >
      <Text
        textRole="footnote"
        numberOfLines={1}
        className="min-w-0 flex-1 font-t3-medium text-foreground-muted"
      >
        {props.label}
      </Text>
      {props.count !== undefined ? (
        <Text textRole="footnote" className="tabular-nums text-foreground-muted">
          {props.count}
        </Text>
      ) : null}
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}

function AnsweredMail(props: MailListProps & { readonly label: string }) {
  const gt = useGT();
  const { environmentId, view } = props;
  const [cursors, setCursors] = useState<ReadonlyArray<string | null>>([null]);
  const queries = useMemo(
    () =>
      cursors.map((cursor) =>
        mailboxEnvironment.closed({
          environmentId,
          input: cursor === null ? {} : { cursor },
        }),
      ),
    [environmentId, cursors],
  );
  const results = useAtomValue(
    useMemo(() => Atom.make((get) => queries.map((query) => get(query))), [queries]),
  );
  const pages = results.flatMap((result) => AsyncResult.getOrElse(result, () => null) ?? []);
  const { mails, icons, nextCursor } = mergeClosedMailPages(pages);
  const live = new Set(view.mails.map(({ id }) => id));
  const closed = mails.filter(({ id }) => !live.has(id));
  const failed =
    queries[results.findIndex((result) => AsyncResult.isFailure(result) && !result.waiting)];
  const loading = pages.length < queries.length || results.some((result) => result.waiting);
  return (
    <>
      {closed.length > 0 ? <MailRows {...props} mails={closed} icons={icons} /> : null}
      {failed ? (
        <View accessibilityLiveRegion="polite" className="items-center gap-2 py-4">
          <Text
            textRole="footnote"
            className="text-danger-foreground"
          >{gt`Answered mail couldn't be loaded.`}</Text>
          <Button
            label={gt`Retry`}
            size="compact"
            onPress={() => appAtomRegistry.refresh(failed)}
          />
        </View>
      ) : loading ? (
        <LoadingRows />
      ) : nextCursor !== null && !cursors.includes(nextCursor) ? (
        <Button
          label={gt`Show more`}
          tone="text"
          size="compact"
          onPress={() => setCursors([...cursors, nextCursor])}
        />
      ) : closed.length === 0 ? (
        <Text
          textRole="footnote"
          className="px-3 text-foreground-muted"
        >{gt`No answered mail yet.`}</Text>
      ) : null}
    </>
  );
}

function useMailQueueSections(
  environmentId: EnvironmentId,
  view: MailboxView,
  selectedKey: string | null,
): {
  readonly queue: ReadonlyArray<MailSummary>;
  readonly working: ReadonlyArray<MailSummary>;
  readonly keptIcon?: {
    readonly id: MailSummary["id"];
    readonly icon: MailProjectIcon | undefined;
  };
} {
  const selectedMailId = selectedMailIdFor(selectedKey, String(environmentId));
  const waiting = useWaitingInView(environmentId, selectedMailId);
  const { data, isPending } = useEnvironmentQuery(
    waiting === null
      ? null
      : mailboxEnvironment.mail({ environmentId, input: { mailId: waiting.mailId } }),
  );
  const selectedSummary =
    selectedMailId === null ? undefined : view.mails.find(({ id }) => id === selectedMailId);
  const selectedWaitingAt =
    selectedSummary?.status.state === "open"
      ? selectedSummary.status.waitingOnAgent
      : data?.status.state === "open"
        ? data.status.waitingOnAgent
        : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the open mail's waitingOnAgent timestamp in the shared mailChat store so an agent close keeps its slot in Working
  useEffect(() => {
    if (
      waiting !== null &&
      selectedWaitingAt !== undefined &&
      waiting.waitingAt !== selectedWaitingAt
    ) {
      rememberWaiting(waiting, selectedWaitingAt);
    }
  }, [waiting, selectedWaitingAt]);
  const baseQueue = mailQueue(view.mails);
  const baseWorking = mailWorking(view.mails);
  const holdingWaiting =
    isPending &&
    waiting !== null &&
    data !== null &&
    data.status.state === "open" &&
    data.status.waitingOnAgent !== undefined;
  if (
    data !== null &&
    (agentClosedInView(data, waiting) || holdingWaiting) &&
    !baseQueue.some(({ id }) => id === data.id) &&
    !baseWorking.some(({ id }) => id === data.id)
  ) {
    const current = view.mails.find(({ id }) => id === data.id);
    const retained = current ?? data;
    const retainedTime =
      retained.status.state === "open" && retained.status.waitingOnAgent !== undefined
        ? retained.status.waitingOnAgent
        : (waiting?.waitingAt ??
          data.messages.findLast((message) => message.by === "user")?.at ??
          mailRowTime(retained));
    return {
      queue: baseQueue,
      working: [...baseWorking, retained].sort((left, right) =>
        compareWorkingMails(left, right, (mail) =>
          mail.id === data.id ? retainedTime : mailRowTime(mail),
        ),
      ),
      ...(current ? {} : { keptIcon: { id: data.id, icon: data.icon } }),
    };
  }
  return { queue: baseQueue, working: baseWorking };
}

function MailQueueContent(
  props: MailListProps & {
    readonly workingExpanded: boolean;
    readonly onToggleWorking: () => void;
  },
) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const { queue, working, keptIcon } = useMailQueueSections(
    props.environmentId,
    props.view,
    props.selectedKey,
  );
  const rows = mailQueueRows(queue);
  const crowd = mailCrowd(queue);
  const iconOf = (mail: MailSummary) =>
    mail.iconId === undefined
      ? keptIcon?.id === mail.id
        ? keptIcon.icon
        : null
      : props.view.icons[mail.iconId];

  if (queue.length === 0 && working.length === 0) {
    return (
      <View className="flex-1 items-center justify-center py-20">
        <View className="items-center gap-4">
          <View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            className="size-13 items-center justify-center rounded-2xl border border-border bg-card"
          >
            <SymbolView name="checkmark" size={22} tintColorClassName="accent-success-foreground" />
          </View>
          <Text textRole="title" className="text-center font-t3-bold text-foreground">
            <T>Mailbox empty</T>
          </Text>
        </View>
      </View>
    );
  }

  const crowdWaiting = crowd ? gt`${{ count: crowd.waiting }} waiting` : null;
  const crowdBusiest = crowd?.busiest
    ? gt`${{ count: crowd.busiest.count }} from ${{ agent: crowd.busiest.name }}`
    : null;
  const crowdLabel =
    crowdWaiting === null
      ? undefined
      : crowdBusiest
        ? `${crowdWaiting} · ${crowdBusiest}`
        : crowdWaiting;

  return (
    <View className="gap-3">
      {crowd ? (
        <View
          accessible
          accessibilityRole="text"
          accessibilityLabel={crowdLabel}
          accessibilityLiveRegion="polite"
          className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2"
        >
          <View
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            <SymbolView
              name="exclamationmark.circle"
              size={14}
              tintColorClassName="accent-icon-muted"
            />
          </View>
          <Text
            textRole="caption"
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            <Text textRole="caption" className="font-t3-semibold text-foreground">
              {crowdWaiting}
            </Text>
            {crowdBusiest ? ` · ${crowdBusiest}` : ""}
          </Text>
        </View>
      ) : null}
      {rows.length > 0 ? (
        <View
          accessibilityRole="list"
          accessibilityLabel={gt`Mail waiting for you`}
          className={
            props.sidebar ? "gap-0.5" : "overflow-hidden rounded-2xl border border-border bg-card"
          }
        >
          {rows.map((row, index) => (
            <View
              key={row.kind === "bundle" ? `bundle:${row.bundle.id}` : row.mail.id}
              style={
                !props.sidebar && index > 0
                  ? { borderTopWidth: StyleSheet.hairlineWidth }
                  : undefined
              }
              className={!props.sidebar && index > 0 ? "border-border" : undefined}
            >
              {row.kind === "bundle" ? (
                <MailBundleRow
                  bundle={row.bundle}
                  isOpen={row.bundle.mails.some(({ id }) =>
                    isSelectedMailKey(props.selectedKey, String(props.environmentId), id),
                  )}
                  sidebar={props.sidebar}
                  onPress={() => {
                    Keyboard.dismiss();
                    selectDetail({
                      name: "Mail",
                      params: {
                        environmentId: String(props.environmentId),
                        mailId: String(row.bundle.leadMailId),
                      },
                    });
                  }}
                />
              ) : (
                <MailQueueRow
                  mail={row.mail}
                  icon={iconOf(row.mail)}
                  isOpen={isSelectedMailKey(
                    props.selectedKey,
                    String(props.environmentId),
                    row.mail.id,
                  )}
                  sidebar={props.sidebar}
                  onPress={() => {
                    Keyboard.dismiss();
                    selectDetail({
                      name: "Mail",
                      params: {
                        environmentId: String(props.environmentId),
                        mailId: String(row.mail.id),
                      },
                    });
                  }}
                />
              )}
            </View>
          ))}
        </View>
      ) : (
        <View className={cn("flex-row items-center gap-2 py-1", props.sidebar ? "px-3" : "px-1")}>
          <SymbolView name="checkmark.circle" size={15} tintColorClassName="accent-icon-muted" />
          <Text
            textRole="footnote"
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            <T>Nothing waiting for you</T>
          </Text>
        </View>
      )}
      {working.length > 0 ? (
        <View className="gap-1.5">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: props.workingExpanded }}
            onPress={props.onToggleWorking}
            hitSlop={{ top: 4, bottom: 4 }}
            className={cn(
              "min-h-9 flex-row items-center gap-2.5 android:min-h-[48px]",
              props.sidebar ? "px-3" : "px-1",
            )}
            style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
          >
            <Text
              textRole="caption"
              numberOfLines={1}
              className={cn(
                "min-w-0 shrink font-t3-bold",
                props.sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
              )}
            >
              {gt({ context: "mail list section" })`Working`}
            </Text>
            <View
              className={cn(
                "h-px min-w-4 flex-1",
                props.sidebar ? "bg-drawer-border" : "bg-border",
              )}
            />
            <Text
              textRole="caption"
              numberOfLines={1}
              className={cn(
                "shrink-0 tabular-nums",
                props.sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
              )}
            >
              {working.length}
            </Text>
            <SymbolView
              name="chevron.down"
              size={12}
              tintColorClassName={
                props.sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
              }
              type="monochrome"
              style={{ transform: [{ rotate: props.workingExpanded ? "180deg" : "0deg" }] }}
            />
          </Pressable>
          {props.workingExpanded ? (
            <View
              accessibilityRole="list"
              accessibilityLabel={gt`Working mail`}
              className={
                props.sidebar
                  ? "gap-0.5"
                  : "overflow-hidden rounded-2xl border border-border bg-card"
              }
            >
              {working.map((mail, index) => (
                <View
                  key={mail.id}
                  style={
                    !props.sidebar && index > 0
                      ? { borderTopWidth: StyleSheet.hairlineWidth }
                      : undefined
                  }
                  className={!props.sidebar && index > 0 ? "border-border" : undefined}
                >
                  <MailQueueRow
                    mail={mail}
                    icon={iconOf(mail)}
                    isOpen={isSelectedMailKey(
                      props.selectedKey,
                      String(props.environmentId),
                      mail.id,
                    )}
                    sidebar={props.sidebar}
                    onPress={() => {
                      Keyboard.dismiss();
                      selectDetail({
                        name: "Mail",
                        params: {
                          environmentId: String(props.environmentId),
                          mailId: String(mail.id),
                        },
                      });
                    }}
                  />
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function MailRows(
  props: MailListProps & {
    readonly label: string;
    readonly mails: ReadonlyArray<MailSummary>;
    readonly icons?: MailIcons;
  },
) {
  const selectDetail = useSelectWorkspaceDetail();
  const locale = useFormattingLocale();
  return (
    <View
      accessibilityRole="list"
      accessibilityLabel={props.label}
      className={
        props.sidebar ? "gap-0.5" : "overflow-hidden rounded-2xl border border-border bg-card"
      }
    >
      {props.mails.map((mail, index) => {
        const isOpen = isSelectedMailKey(props.selectedKey, String(props.environmentId), mail.id);
        const icon =
          mail.iconId === undefined
            ? null
            : (props.icons?.[mail.iconId] ?? props.view.icons[mail.iconId]);
        return (
          <View
            key={mail.id}
            style={
              !props.sidebar && index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined
            }
            className={!props.sidebar && index > 0 ? "border-border" : undefined}
          >
            <MailQueueRow
              mail={mail}
              icon={icon}
              isOpen={isOpen}
              sidebar={props.sidebar}
              onPress={() => {
                Keyboard.dismiss();
                selectDetail({
                  name: "Mail",
                  params: {
                    environmentId: String(props.environmentId),
                    mailId: String(mail.id),
                  },
                });
              }}
            />
            {isMailDelayed(mail) ? (
              <View className="flex-row flex-wrap items-center justify-between gap-2 px-3 pb-2">
                <Text textRole="footnote" className="tabular-nums text-foreground-muted">
                  {mailReturnTime(mailRowTime(mail), locale)}
                </Text>
                <BringBackMail
                  mailRef={{ environmentId: props.environmentId, mailId: mail.id }}
                  title={mail.title}
                  waitingReplyId={replyBringingMailBack(mail)?.id}
                />
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function MailQueueRow(props: {
  readonly mail: MailSummary;
  readonly icon: MailProjectIcon | null | undefined;
  readonly isOpen: boolean;
  readonly sidebar: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { mail, icon, isOpen, sidebar } = props;
  const beingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  const agent = mailAgentName(mail.origin);
  const waitingLabel =
    mail.status.state === "open" && mail.status.waitingOnAgent !== undefined
      ? isOpen
        ? gt`With agent`
        : gt`The agent is on it`
      : isAgentClosed(mail.status)
        ? gt`Closed by agent`
        : null;
  const rawTagLabel = useMailTagLabel(mail);
  const tagLabel = waitingLabel === null ? rawTagLabel : null;
  const ageLabel = isMailDelayed(mail)
    ? null
    : beingWritten
      ? gt`Writing…`
      : relativeTime(mailRowTime(mail), undefined, m);
  const accessibilityLabel = [mail.title, agent, waitingLabel ?? tagLabel, ageLabel]
    .filter(Boolean)
    .join(", ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: isOpen }}
      onPress={props.onPress}
      className={cn(
        "min-h-14 flex-row items-start gap-3 px-4 py-3.5",
        sidebar && "rounded-xl px-3 py-2.5",
        isOpen ? "bg-subtle" : "active:bg-subtle/70",
      )}
    >
      <View className="mt-0.5 shrink-0">
        <MailIcon icon={icon} origin={mail.origin} size={sidebar ? 20 : 22} />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-center gap-2">
          <Text
            textRole="body"
            numberOfLines={1}
            className={cn(
              "min-w-0 flex-1",
              beingWritten
                ? "text-foreground-muted"
                : mail.opened
                  ? "text-foreground/80"
                  : "font-t3-semibold text-foreground",
            )}
          >
            {mail.title}
          </Text>
          {ageLabel === null ? null : (
            <Text
              textRole="caption"
              numberOfLines={1}
              className="shrink-0 tabular-nums text-foreground-muted"
            >
              {beingWritten ? <T>Writing…</T> : <RelativeTime timestamp={mailRowTime(mail)} />}
            </Text>
          )}
        </View>
        <View className="flex-row items-center gap-2">
          <Text
            textRole="footnote"
            numberOfLines={1}
            className={cn(
              "min-w-0 text-foreground-muted",
              waitingLabel === null ? "shrink" : "flex-1",
            )}
          >
            {agent}
          </Text>
          {waitingLabel !== null ? (
            <Text
              textRole="caption"
              numberOfLines={1}
              className="max-w-[66%] shrink-0 text-foreground-muted"
            >
              {waitingLabel}
            </Text>
          ) : tagLabel !== null ? (
            <View className="shrink-0 rounded-md bg-subtle px-1.5 py-0.5">
              <Text
                textRole="caption"
                numberOfLines={1}
                className="font-t3-medium text-foreground-muted"
              >
                {tagLabel}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

export function useMailTagLabel(mail: MailSummary): string | null {
  const gt = useGT();
  const tag = mailTag(mail);
  if (tag === null) return null;
  if (tag.kind === "amount") return tag.amount;
  if (tag.kind === "external") {
    return gt({ context: "mail from an agent outside this app" })`External`;
  }
  if (tag.kind === "fix") {
    return gt({ context: "mail about something that went wrong" })`Fix`;
  }
  if (tag.kind === "pictures") {
    return gt`${plural(
      { count: tag.count },
      { "=1": "1 shot", other: part`${{ count: tag.count }} shots` },
    )}`;
  }
  return gt`${{ count: tag.count }} asks`;
}

const SKELETON_ROWS = [
  { id: "r1", titleWidth: "78%", subWidth: "36%" },
  { id: "r2", titleWidth: "64%", subWidth: "42%" },
  { id: "r3", titleWidth: "72%", subWidth: "32%" },
  { id: "r4", titleWidth: "56%", subWidth: "38%" },
] as const;

function LoadingRows() {
  const gt = useGT();
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={gt`Loading mail`}
      className="overflow-hidden rounded-2xl border border-border bg-card"
    >
      {SKELETON_ROWS.map((row, index) => (
        <View
          key={row.id}
          style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
          className={cn("flex-row items-start gap-3 px-4 py-3.5", index > 0 && "border-border")}
        >
          <View className="mt-0.5 size-5 rounded-md bg-subtle-strong" />
          <View className="flex-1 gap-2 pt-0.5">
            <View className="h-3.5 rounded bg-subtle-strong" style={{ width: row.titleWidth }} />
            <View className="h-3 rounded bg-subtle" style={{ width: row.subWidth }} />
          </View>
        </View>
      ))}
    </View>
  );
}

function MailboxAway({
  mailbox,
}: {
  readonly mailbox: Exclude<MailboxState, { state: "ready" | "loading" }>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  if (mailbox.state === "too_old") {
    return (
      <View className="flex-1 items-center justify-center px-6 py-16">
        <View className="max-w-[360px] items-center gap-3">
          <View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            className="size-13 items-center justify-center rounded-2xl border border-border bg-card"
          >
            <SymbolView name="arrow.up.circle" size={24} tintColorClassName="accent-icon-muted" />
          </View>
          <Text textRole="title" className="text-center font-t3-bold text-foreground">
            <T>No mailbox yet</T>
          </Text>
          <Text textRole="body" className="text-center text-foreground-muted">
            {mailbox.name === null
              ? gt`None of your machines runs a T3 Code with a mailbox. Update one to get mail.`
              : gt`${{ machine: mailbox.name }} needs a newer T3 Code to hold your mail.`}
          </Text>
        </View>
      </View>
    );
  }
  if (mailbox.state === "failed") {
    return <MailboxFailedCard mailbox={mailbox} />;
  }
  return (
    <MailboxUnreachableCard
      mailbox={mailbox}
      onOpenSettings={() => openSettings(navigation, "SettingsEnvironments")}
    />
  );
}

function MailboxFailedCard({
  mailbox,
}: {
  readonly mailbox: Extract<MailboxState, { state: "failed" }>;
}) {
  const gt = useGT();
  const retry = useAtomRefresh(mailboxEnvironment.mailbox(mailbox.environmentId));
  return (
    <MailboxErrorCard
      title={gt`Mail couldn't be opened`}
      detail={gt`${{ machine: mailbox.name }} is connected, but its mailbox didn't answer.`}
      actionLabel={gt`Retry`}
      onAction={retry}
    />
  );
}

function MailboxUnreachableCard({
  mailbox,
  onOpenSettings,
}: {
  readonly mailbox: Extract<MailboxState, { state: "unreachable" }>;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const name = mailbox.name ?? gt`The mailbox machine`;
  return (
    <MailboxErrorCard
      title={gt`Mailbox machine unreachable`}
      detail={
        mailbox.inThisApp
          ? gt`${{ machine: name }} isn't responding. Check that it's online and try again.`
          : gt`${{ machine: name }} isn't connected to this app. Connect it, or pick another machine in Settings.`
      }
      actionLabel={mailbox.inThisApp ? gt`Retry` : gt`Open settings`}
      onAction={mailbox.inThisApp ? () => void retryNow(mailbox.environmentId) : onOpenSettings}
    />
  );
}

export function MailboxErrorCard(props: {
  readonly title: string;
  readonly detail: string;
  readonly actionLabel: string;
  readonly onAction: () => void;
}) {
  return (
    <View className="flex-1 justify-center py-12">
      <View className="gap-3.5 rounded-2xl border border-danger-border bg-danger p-4">
        <View accessible accessibilityRole="alert" className="flex-row items-start gap-3">
          <View
            className="pt-0.5"
            accessible={false}
            importantForAccessibility="no-hide-descendants"
          >
            <SymbolView name="wifi.slash" size={18} tintColorClassName="accent-danger-foreground" />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="body" className="font-t3-semibold text-danger-foreground">
              {props.title}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {props.detail}
            </Text>
          </View>
        </View>
        <Button label={props.actionLabel} tone="secondary" fullWidth onPress={props.onAction} />
      </View>
    </View>
  );
}
