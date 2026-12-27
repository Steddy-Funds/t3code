import { threadPromotionAction } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { changeThreadPromotion } from "./threadPromotion";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { View } from "react-native";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import {
  AuthOrchestrationOperateScope,
  effectivePinClass,
  EnvironmentId,
  isBackgroundedThread,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { useNavigation } from "@react-navigation/native";

import * as Dialog from "../../components/ui/Dialog";
import { useOpenThreadSandboxed } from "../../state/compute";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { useNowAfter } from "../../lib/clock";
import { useThreadListActions } from "../home/useThreadListActions";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { useThreadHasArtifacts } from "./threadArtifacts";
import { EDIT_PIN_CLASSES_ACTION, threadPinMenu } from "./threadPinMenu";
import { useThreadListShelfPreferences } from "./use-thread-list-shelf-preferences";
import { useThreadListNow } from "./use-thread-list-now";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import { appBarMenuItemsFromActions } from "../../components/ui/menuActionItems";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { pinTagCatalogsAtom } from "../../state/pinTagCatalogs";
import { useMachineHeaderAction } from "../../components/machineResources/useMachineHeaderAction";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { openSettings } from "../settings/settings-navigation";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

export function ThreadHeader(props: {
  readonly thread?: EnvironmentThreadShell;
  /** Also set for a child thread opened before its shell row loads. */
  readonly promotionThread?: EnvironmentThreadShell;
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly activityMenu?: AppBarMenu | null;
  readonly agentsAction?: AppBarAction | null;
  /** The parent's title, while this thread is promoted out from under it. */
  readonly promotedFrom?: string;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const thread = !denied && serverConfig ? props.thread : undefined;
  // Files, Git and editors act on this machine's checkout, not on the thread's sandbox.
  const sandboxed = useOpenThreadSandboxed(
    props.thread && !props.draft ? scopeThreadRef(environmentId, props.thread.id) : null,
  );
  const threadRef =
    props.draft || !props.gitControls.threadId
      ? null
      : scopeThreadRef(environmentId, ThreadId.make(String(props.gitControls.threadId)));
  const hasArtifacts = useThreadHasArtifacts(threadRef);
  const triage = useThreadListActions();
  const [customFor, setCustomFor] = useState<string | null>(null);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread ?? null));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const menu = thread && threadTitleActions(thread, now);
  const snoozeKey = thread && menu?.snooze ? `${environmentId}:${thread.id}` : null;
  if (customFor !== null && customFor !== snoozeKey) setCustomFor(null);
  const pinClasses = useAtomValue(pinTagCatalogsAtom, (catalogs) => catalogs.get(environmentId));
  const { backgroundedShelfEnabled } = useThreadListShelfPreferences();
  const triageItems: AppBarMenuItem[] = [];
  const placeItems: AppBarMenuItem[] = [];
  const editItems: AppBarMenuItem[] = [];
  if (thread && menu && serverConfig) {
    triageItems.push(
      ...appBarMenuItemsFromActions(
        threadPinMenu(
          {
            pinned: thread.pinnedAt != null,
            pinClass:
              thread.pinnedAt == null
                ? null
                : effectivePinClass(
                    { pinnedAt: thread.pinnedAt, tags: thread.source.tags },
                    pinClasses,
                  ),
            classes: pinClasses,
          },
          m,
        ),
        (id) => {
          if (id === "pin") void triage.pinThread(thread);
          else if (id === "unpin") void triage.unpinThread(thread);
          else if (id === EDIT_PIN_CLASSES_ACTION) openSettings(navigation, "SettingsPinClasses");
          else void triage.pinThreadAs(thread, id.slice("pin-as:".length));
        },
      ),
    );
    if (snoozeKey) {
      const date = new Date(now);
      const choices = threadTitleSnoozes(date, serverConfig.settings.snoozePresets, m);
      triageItems.push({
        id: `${snoozeKey}:${date.toDateString()}`,
        title: gt`Snooze until`,
        icon: "clock",
        items: [
          ...choices.map(({ pick, ...item }) => ({
            ...item,
            onPress: () => {
              const until = pick();
              if (until)
                void triage.snoozeThread(thread, until, {
                  snoozedUntil: until,
                  label: item.title,
                });
              else
                Dialog.alert(
                  gt`Could not snooze thread`,
                  gt`That snooze time has passed. Choose another time.`,
                );
            },
          })),
          {
            id: "custom",
            title: gt({ context: "custom snooze time" })`Custom…`,
            onPress: () => setCustomFor(snoozeKey),
          },
        ],
      });
    }
    const id = menu.primary;
    const action =
      id === "unsnoozeThread"
        ? { title: gt`Wake thread`, icon: "clock" }
        : id === "unsettleThread"
          ? {
              title: gt({ context: "verb, thread action" })`Un-settle`,
              icon: "arrow.uturn.backward",
            }
          : { title: gt({ context: "verb, thread action" })`Settle`, icon: "checkmark" };
    triageItems.push({ id, ...action, onPress: () => void triage[id](thread) });
    if (backgroundedShelfEnabled) {
      const backgrounded = isBackgroundedThread(thread.source);
      placeItems.push({
        id: "background",
        ...(backgrounded
          ? { title: gt`Return to inbox`, icon: "tray.and.arrow.up" }
          : {
              title: gt({ context: "verb, move thread to backgrounded section" })`Background`,
              icon: "tray.and.arrow.down",
            }),
        onPress: () => void triage.setThreadBackgrounded(thread, !backgrounded),
      });
    }
  }
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const machine = useMachineHeaderAction(environmentId);
  const actions: AppBarAction[] = [
    ...(machine.action ? [machine.action] : []),
    ...(props.agentsAction ? [props.agentsAction] : []),
  ];
  const { promotionThread } = props;
  const promotion = promotionThread
    ? threadPromotionAction(
        promotionThread,
        serverConfig?.environment.capabilities.threadPromotion,
        m,
      )
    : null;
  if (promotionThread && promotion) {
    placeItems.push({
      id: promotion.id,
      title: promotion.label,
      subtitle: promotion.id === "demote" ? props.promotedFrom : undefined,
      icon: promotion.id === "promote" ? "arrow.up" : "arrow.down",
      disabled: !canOperate,
      onPress: () =>
        void changeThreadPromotion(
          m,
          { environmentId, threadId: promotionThread.id },
          promotion.id,
        ),
    });
  }
  const openThread = thread ?? (promotion ? promotionThread : undefined);
  if (openThread) {
    editItems.push({
      id: "rename",
      title: gt({ context: "verb, thread action" })`Rename`,
      icon: "square.and.pencil",
      disabled: !canOperate,
      onPress: () => triage.renameThread(openThread),
    });
    const { branch } = openThread;
    if (branch)
      editItems.push({
        id: "copy-branch",
        title: gt`Copy branch`,
        subtitle: branch,
        icon: "arrow.triangle.branch",
        onPress: () => copyTextWithHaptic(branch, { target: "branch" }),
      });
  }
  const artifactItems: AppBarMenuItem[] =
    threadRef !== null && hasArtifacts
      ? [
          {
            id: "artifacts",
            title: gt({ context: "noun, a thread's record and notes" })`Artifacts`,
            icon: "doc.text",
            onPress: () => navigation.navigate("ThreadArtifacts", threadRef),
          },
        ]
      : [];
  const titleMenu = [
    { id: "artifacts-group", inline: true, items: artifactItems },
    { id: "triage", inline: true, items: triageItems },
    { id: "place", inline: true, items: placeItems },
    { id: "edit", inline: true, items: editItems },
  ].filter(({ items }) => items.length > 0);
  if (props.hasThreadCwd && !sandboxed) {
    actions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  if (props.cwd && !sandboxed && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
        }
      },
    });
  }
  const checkoutMenu = sandboxed ? null : gitMenu;
  const threadMenu =
    checkoutMenu && props.activityMenu
      ? { ...checkoutMenu, items: [...props.activityMenu.items, ...checkoutMenu.items] }
      : (checkoutMenu ?? props.activityMenu);
  const menus = [threadMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu != null);

  const bar = (
    <AppBar
      title={props.title}
      titleMenu={{ items: titleMenu, paneWidth: panes.contentPaneWidth }}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      hideBottomBorder
    />
  );
  if (!thread || !customFor || customFor !== snoozeKey)
    return (
      <>
        {bar}
        {machine.sheet}
      </>
    );
  return (
    <>
      {bar}
      {machine.sheet}
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
        <CustomSnoozeSheet
          onClose={() => setCustomFor(null)}
          onSnooze={(until) => void triage.snoozeThread(thread, until, { snoozedUntil: until })}
        />
      </View>
    </>
  );
}
