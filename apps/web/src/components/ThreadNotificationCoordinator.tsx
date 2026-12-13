import { msg } from "gt-react";
import { m } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  effectivePinClass,
  type EnvironmentId,
  isBackgroundedThread,
  type OrchestrationV2ThreadShell,
  type PinTagDefinition,
  PLAIN_PIN_TAG_DEFINITION,
  type ThreadId,
} from "@t3tools/contracts";
import { type PinChip, resolvePinChips } from "@t3tools/client-runtime/state/pin-chips";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { pinChipsAtom, pinTagCatalogsAtom } from "../state/pinChips";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  isAppInForeground,
  playNotificationSound,
  setNotificationBadge,
  showBackgroundNotification,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import { useUiStateStore } from "../uiStateStore";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadLastVisitedAt } from "./Sidebar.logic";
import {
  createPinReminder,
  createThreadNotificationGate,
  isSnoozedForNotification,
  pinClassReminds,
  type PinReminderMember,
  resolveThreadAlertPresentation,
  resolveThreadAlertSound,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { toastManager } from "./ui/toast";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";

import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  type TrackedNotification = {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    notification: Notification;
    visitedAtMs: number;
  };
  const pending = new Map<string, TrackedNotification>();
  let notificationSequence = 0;
  // Urgent ones survive focus and badge clears: they close on their own click, when the thread
  // opens, or when it no longer waits on the user.
  const urgentPending = new Map<string, TrackedNotification>();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  const updateBadge = () => setNotificationBadge(pending.size + urgentPending.size);
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  const inProjectScope = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${thread.projectId}`);

  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;
  // Visits are only recorded while a window is focused, so a later visit means another client read it.
  const closeVisitedPending = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    const entry = pending.get(tag);
    if (entry === undefined || !(visitedAtMs(thread) > entry.visitedAtMs)) return;
    entry.notification.close();
    pending.delete(tag);
    updateBadge();
  };
  const trackNotification = (entry: TrackedNotification, urgent: boolean) => {
    const tag = threadNotificationTag(entry.environmentId, entry.threadId);
    pending.get(tag)?.notification.close();
    urgentPending.get(tag)?.notification.close();
    pending.delete(tag);
    urgentPending.delete(tag);
    if (urgent) {
      urgentPending.set(tag, entry);
      const forget = () => {
        if (urgentPending.get(tag) !== entry) return;
        urgentPending.delete(tag);
        updateBadge();
      };
      entry.notification.addEventListener("close", forget);
      entry.notification.addEventListener("click", forget);
    } else {
      pending.set(tag, entry);
    }
    updateBadge();
  };
  const closeUrgent = (shouldClose: (key: string) => boolean) => {
    const count = urgentPending.size;
    for (const [tag, entry] of urgentPending) {
      if (!shouldClose(threadKey(entry))) continue;
      urgentPending.delete(tag);
      entry.notification.close();
    }
    if (count !== urgentPending.size) updateBadge();
  };
  // Thread keys (threadKey) with a sticky toast open, so they close once nothing is owed.
  const urgentToastKeys = new Set<string>();
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
      urgentToastKeys.delete(key);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const closeOpenedThreadToasts = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
    closeUrgent((key) => key === opened);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      const ref = parseThreadKey(key);
      const state = watched.get(ref.environmentId)?.previous.get(ref.threadId);
      return (
        hidden.has(key) ||
        (live !== null && !live.has(key)) ||
        (scopedProjectKeys !== null && (!state || !inProjectScope(ref.environmentId, state.thread)))
      );
    };
    closeToasts(shouldClose);
    closeUrgent(shouldClose);
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) updateBadge();
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    updateBadge();
  };

  // The thread's class, read against its own environment's catalog; unpinned threads have none.
  const ownPinClass = (
    environmentId: EnvironmentId,
    thread: Pick<OrchestrationV2ThreadShell, "pinnedAt" | "tags">,
  ): PinTagDefinition | null => {
    const catalog = registry.get(pinTagCatalogsAtom).get(environmentId);
    const slug = effectivePinClass(thread, catalog);
    if (slug === null) return null;
    return catalog?.find((definition) => definition.slug === slug) ?? PLAIN_PIN_TAG_DEFINITION;
  };
  /**
   * Whether this thread waits on the user now, judged from the shell this coordinator just
   * observed: the shared chip list can trail it by an update.
   */
  const isOwedNow = (thread: EnvironmentThreadShell, now: number) =>
    resolvePinChips([thread], registry.get(pinTagCatalogsAtom), thread.environmentId, {
      now: new Date(now).toISOString(),
      hiddenThreadKeys: new Set(),
      backgroundedShelfEnabled: false,
      lastVisitedAt: (candidate) => {
        const local =
          useUiStateStore.getState().threadLastVisitedAtById[
            scopedThreadKey({ environmentId: candidate.environmentId, threadId: candidate.id })
          ];
        return resolveThreadLastVisitedAt(candidate.lastVisitedAt, local) ?? null;
      },
    }).some((chip) => chip.owed.length > 0);
  const isOwedKey = (key: string, now: number) => {
    const { environmentId, threadId } = parseThreadKey(key);
    const entry = watched.get(environmentId);
    // A stale snapshot cannot say the thread was answered, so it keeps its alerts.
    if (entry?.reconnecting === true) return true;
    const state = entry?.previous.get(threadId);
    return state !== undefined && isOwedNow(state.thread, now);
  };
  const closeNoLongerOwed = () => {
    if (urgentPending.size === 0 && urgentToastKeys.size === 0) return;
    const now = Date.now();
    closeUrgent((key) => !isOwedKey(key, now));
    closeToasts((key) => urgentToastKeys.has(key) && !isOwedKey(key, now));
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
  ) => {
    const { thread, status } = state;
    const threadRef = { environmentId, threadId: thread.id };
    const key = threadKey(threadRef);
    if (
      !inProjectScope(environmentId, thread) ||
      registry.get(environmentThreadShells.hiddenThreadKeysAtom).has(key)
    )
      return;
    const {
      notificationMode: mode,
      inAppNotificationsEnabled,
      sidebarBackgroundedShelfEnabled,
    } = getClientSettings();
    if (sidebarBackgroundedShelfEnabled && isBackgroundedThread(state.raw)) return;
    const pinClass = ownPinClass(environmentId, state.raw);
    // Urgent keeps its alerts until answered, so it applies only while the thread waits on the user.
    const alert =
      pinClass?.alert === "urgent" && !isOwedNow(thread, Date.now())
        ? "normal"
        : (pinClass?.alert ?? "normal");
    const active = activeThread();
    const presentation = resolveThreadAlertPresentation({
      alert,
      foreground: isAppInForeground(),
      threadOpen:
        active.environmentId === environmentId &&
        active.threadId === thread.id &&
        !isThreadPoppedOut(threadRef),
      inAppNotificationsEnabled,
      notificationMode: mode,
    });
    const title =
      kind === "completion"
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    const sound = presentation.sound
      ? resolveThreadAlertSound(kind, pinClass?.sound ?? "default")
      : null;
    if (sound !== null) {
      void playNotificationSound(sound, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      ).then((played) => {
        if (played && pinClass !== null && pinClassReminds(pinClass)) reminder.soundPlayed();
      });
    }
    if (isThreadPopoutFocused(threadRef)) return;
    if (presentation.toast !== "none") {
      const sticky = presentation.toast === "sticky";
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => {
          forgetToast(key, toastId);
          if (!openToasts.has(key)) urgentToastKeys.delete(key);
        },
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: thread.title,
        ...(sticky ? { timeout: 0 } : {}),
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            if (revealThreadPopout(threadRef)) return;
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId: thread.id },
            });
          },
        },
      });
      openToasts.set(key, [...(openToasts.get(key) ?? []), toastId]);
      if (sticky) urgentToastKeys.add(key);
      return;
    }
    if (presentation.desktop === "none") return;
    const sticky = presentation.desktop === "sticky";
    const windows = isWindowsPlatform(navigator.platform);
    const tag = threadNotificationTag(environmentId, thread.id);
    const notification = showBackgroundNotification({
      title,
      body: thread.title,
      // Windows closes a new toast with a reused tag. Track replacements by thread instead.
      tag: windows ? `${tag}-${(notificationSequence += 1)}` : tag,
      // Windows drops clicks after a toast moves into Notification Center.
      requireInteraction: sticky || (kind === "completion" && windows),
      onClick: () => {
        if (revealThreadPopout(threadRef)) return;
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: thread.id },
        });
      },
    });
    if (notification) {
      trackNotification(
        { environmentId, threadId: thread.id, notification, visitedAtMs: visitedAtMs(thread) },
        sticky,
      );
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveThreadListStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      const needsAttention =
        status === "input" ||
        status === "request" ||
        status === "approval" ||
        status === "failed" ||
        status === "limited";
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
      closeVisitedPending(environmentId, thread);
    }
    entry.reconnecting = false;
    entry.previous = next;
    if (changed.length > 0) closeNoLongerOwed();
    if (
      changed.some(([prior, state]) => state.raw.pinnedAt !== null || prior?.raw.pinnedAt != null)
    ) {
      reminder.schedule();
    }
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet:
          state.raw.latestRunStopRequested === true || !inProjectScope(environmentId, state.thread),
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (state) present(environmentId, state, kind);
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          const wasStale = entry.reconnecting;
          observeThreads(environmentId, entry, threads);
          if (wasStale) reminder.schedule();
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
        reminder.schedule();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    closeUrgent((key) => !activeIds.has(parseThreadKey(key).environmentId));
    if (count !== pending.size) updateBadge();
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    closeUrgent(() => true);
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearPending);
      window.addEventListener("focus", clearPending);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearPending);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      const unlock = () => {
        unlockNotificationAudio();
        reminder.requestLock();
      };
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlock();
      document.addEventListener("pointerdown", unlock);
      document.addEventListener("keydown", unlock);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlock);
        document.removeEventListener("keydown", unlock);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const reminder = createReminderClock({
    // A stale environment drops only its own members; the rest keep the clock running.
    liveThread: (key) => {
      const ref = parseScopedThreadKey(key);
      if (ref === null) return null;
      const entry = watched.get(ref.environmentId);
      if (entry === undefined || entry.reconnecting) return null;
      return entry.previous.get(ref.threadId) ?? null;
    },
    chips: () => registry.get(pinChipsAtom),
    ownPinClass,
    silenced: (state) =>
      getClientSettings().sidebarBackgroundedShelfEnabled && isBackgroundedThread(state.raw),
    owed: (state, now) => isOwedNow(state.thread, now),
  });
  const unsubscribePinChips = registry.subscribe(pinChipsAtom, () => {
    closeNoLongerOwed();
    reminder.schedule();
  });
  const unsubscribePinCatalogs = registry.subscribe(pinTagCatalogsAtom, reminder.schedule);

  const syncProjectScope = () => {
    const settings = selectProjectGroupingSettings(getClientSettings());
    const groups = buildSidebarProjectSnapshots({
      projects: registry.get(environmentProjects.projectsAtom),
      settings,
      groupScratchProjects: true,
      primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
      resolveEnvironmentLabel: () => null,
    });
    const scope = resolveSidebarProjectScope({
      groups,
      keys: useUiStateStore.getState().sidebarProjectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.scopedProjectKeys;
    closeHiddenPending();
  };
  const unsubscribeProjectScope = useUiStateStore.subscribe((state, previous) => {
    if (state.sidebarProjectScopeKeys !== previous.sidebarProjectScopeKeys) syncProjectScope();
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncProjectScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncProjectScope),
  ];
  const onSettings = () => {
    syncProjectScope();
    applyMode();
    syncEnvironments();
    reminder.schedule();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  onSettings();

  return () => {
    reminder.dispose();
    unsubscribePinChips();
    unsubscribePinCatalogs();
    unsubscribeSettings();
    unsubscribeProjectScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeUrgent(() => true);
    closeToasts(() => true);
  };
}

const REMINDER_LOCK = "t3-pin-reminder";
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The one reminder clock of this client: a sound again while a pinned thread of a reminding
 * class waits on the user. Only the tab holding the reminder lock rings.
 */
function createReminderClock(input: {
  readonly liveThread: (scopedKey: string) => NotificationState | null;
  readonly chips: () => ReadonlyArray<PinChip>;
  readonly ownPinClass: (
    environmentId: EnvironmentId,
    thread: Pick<OrchestrationV2ThreadShell, "pinnedAt" | "tags">,
  ) => PinTagDefinition | null;
  /** Judged against the clock from the observed shell, so a snooze that just ended counts. */
  readonly owed: (state: NotificationState, now: number) => boolean;
  /** Threads whose alerts are off here never remind either. */
  readonly silenced: (state: NotificationState) => boolean;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt: number | null = null;
  let since = Date.now();
  let lastSoundAt: number | null = null;
  let hadOwed = false;
  let playing = false;
  let disposed = false;
  // Without Web Locks (a plain-HTTP origin) every tab reminds on its own.
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  let holdsLock = locks === undefined;
  let lockRequested = false;
  const lockAbort = new AbortController();
  let releaseLock: (() => void) | null = null;

  const members = (now: number): PinReminderMember[] => {
    const list: PinReminderMember[] = [];
    for (const chip of input.chips()) {
      for (const key of chip.members) {
        const state = input.liveThread(key);
        if (state === null || input.silenced(state)) continue;
        const definition = input.ownPinClass(state.thread.environmentId, state.raw);
        if (definition === null) continue;
        const snoozedUntil = Date.parse(state.thread.snoozedUntil ?? "");
        list.push({
          definition,
          owed: input.owed(state, now),
          snoozedUntil: snoozedUntil > now ? snoozedUntil : null,
        });
      }
    }
    return list;
  };

  const plan = (now: number) => {
    const armed =
      !disposed && holdsLock && hasNotificationSound(getClientSettings().notificationMode);
    const current = armed ? members(now) : [];
    const owed = current.some((member) => member.owed && pinClassReminds(member.definition));
    // The clock starts when something becomes owed, so nothing rings at once after a quiet spell.
    if (owed && !hadOwed) since = now;
    hadOwed = owed;
    return armed ? createPinReminder({ now, since, lastSoundAt, members: current }) : null;
  };

  const fire = () => {
    timer = undefined;
    wakeAt = null;
    const now = Date.now();
    const due = plan(now);
    const sound = due !== null && due.wakeAt <= now && due.sound !== null ? due.sound : null;
    const id = sound === null ? null : resolveThreadAlertSound("input", sound);
    if (id === null) {
      schedule();
      return;
    }
    playing = true;
    void playNotificationSound(
      id,
      () => !disposed && hasNotificationSound(getClientSettings().notificationMode),
    ).then((played) => {
      playing = false;
      // A sound that could not play starts the interval again instead of retrying at once.
      if (played) lastSoundAt = Date.now();
      else since = Date.now();
      schedule();
    });
  };

  const schedule = () => {
    if (playing) return;
    const now = Date.now();
    const next = plan(now)?.wakeAt ?? null;
    if (next === wakeAt) return;
    clearTimeout(timer);
    timer = undefined;
    wakeAt = next;
    // A delay past setTimeout's 32-bit limit fires at once; an early wake derives again.
    if (next !== null)
      timer = setTimeout(fire, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, next - now)));
  };

  return {
    schedule,
    /** A first alert from a reminding class counts as its latest sound. */
    soundPlayed() {
      lastSoundAt = Date.now();
      schedule();
    },
    /** Asked on the first audio unlock and held for this tab's life; closing it passes the lock on. */
    requestLock() {
      if (lockRequested || locks === undefined || disposed) return;
      lockRequested = true;
      void locks
        .request(
          REMINDER_LOCK,
          { signal: lockAbort.signal },
          () =>
            new Promise<void>((resolve) => {
              releaseLock = resolve;
              holdsLock = true;
              schedule();
            }),
        )
        .catch(() => undefined);
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      lockAbort.abort();
      releaseLock?.();
    },
  };
}
