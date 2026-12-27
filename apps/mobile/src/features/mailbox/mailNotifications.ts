import {
  type MailNotificationSnapshot,
  newWaitingMails,
} from "@t3tools/client-runtime/state/mailNotifications";
import { mailNeedsAttention } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { getAgentNotificationDeepLinkOnScreen } from "../agent-awareness/notificationNavigation";
import type {
  MailNotificationClear,
  MailNotificationTarget,
} from "../agent-awareness/notificationPayload";
import { ensureAgentAlertsChannel } from "../agent-awareness/notificationPermissions";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";
import {
  clearDeliveredMailNotificationsCore,
  createMailArrivalTracker,
  deliverMailArrival,
  handleMailClearPushCore,
  type MailArrivalNotice,
} from "./mailNotificationsCore";

export type { MailArrivalNotice };
export const mailArrivalTracker = createMailArrivalTracker();

const ARRIVAL_TOAST_MS = 6_000;
const DEDUP_WINDOW_MS = 2 * 60 * 1_000;

let activeNotice: MailArrivalNotice | null = null;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
const noticeListeners = new Set<() => void>();
const recentlyPresentedRemoteMails = new Map<string, number>();
const recentlyDeliveredForegroundMails = new Map<string, number>();

const mailNoticeKey = (environmentId: string, mailId: string) => `${environmentId}:${mailId}`;

const pruneRecent = (entries: Map<string, number>, now: number) => {
  for (const [key, recordedAt] of entries) {
    if (now - recordedAt > DEDUP_WINDOW_MS) entries.delete(key);
  }
};

const notifyNotice = () => {
  for (const listener of noticeListeners) listener();
};

const subscribeNotice = (listener: () => void) => {
  noticeListeners.add(listener);
  return () => {
    noticeListeners.delete(listener);
  };
};

export function useMailArrivalNotice(): MailArrivalNotice | null {
  return useSyncExternalStore(
    subscribeNotice,
    () => activeNotice,
    () => null,
  );
}

export function dismissMailArrivalNotice(): void {
  clearTimeout(dismissTimer);
  dismissTimer = undefined;
  if (activeNotice === null) return;
  activeNotice = null;
  notifyNotice();
}

function dismissMailArrivalNoticeFor(environmentId: string, mailIds: ReadonlySet<string>): void {
  if (activeNotice === null) return;
  for (const mailId of mailIds) {
    if (activeNotice.id === mailNoticeKey(environmentId, mailId)) {
      dismissMailArrivalNotice();
      return;
    }
  }
}

function showMailArrivalNotice(notice: MailArrivalNotice): void {
  clearTimeout(dismissTimer);
  activeNotice = notice;
  notifyNotice();
  dismissTimer = setTimeout(() => {
    if (activeNotice?.id === notice.id) dismissMailArrivalNotice();
  }, ARRIVAL_TOAST_MS);
}

const deliveryDeps = {
  get os() {
    return Platform.OS;
  },
  getDeepLinkOnScreen: getAgentNotificationDeepLinkOnScreen,
  getPermissions: () => Notifications.getPermissionsAsync(),
  ensureAndroidChannel: ensureAgentAlertsChannel,
  scheduleNotification: (request: Parameters<typeof Notifications.scheduleNotificationAsync>[0]) =>
    Notifications.scheduleNotificationAsync(request),
  showNotice: showMailArrivalNotice,
};

const clearDeps = {
  get os() {
    return Platform.OS;
  },
  getPresentedNotifications: () => Notifications.getPresentedNotificationsAsync(),
  dismissNotification: (identifier: string) =>
    Notifications.dismissNotificationAsync(identifier),
  setBadgeCount: (badge: number) => Notifications.setBadgeCountAsync(badge),
  dismissNoticeFor: dismissMailArrivalNoticeFor,
};

export function rememberPresentedRemoteMail(target: MailNotificationTarget): void {
  const now = Date.now();
  pruneRecent(recentlyPresentedRemoteMails, now);
  recentlyPresentedRemoteMails.set(mailNoticeKey(target.environmentId, target.mailId), now);
}

export function suppressesRemoteMailPush(target: MailNotificationTarget): boolean {
  const now = Date.now();
  pruneRecent(recentlyDeliveredForegroundMails, now);
  const key = mailNoticeKey(target.environmentId, target.mailId);
  if (recentlyDeliveredForegroundMails.has(key)) return true;
  const mailbox = appAtomRegistry.get(mailboxStateAtom);
  return (
    mailbox.state === "ready" &&
    mailbox.away === null &&
    String(mailbox.environmentId) === target.environmentId
  );
}

export function clearDeliveredMailNotifications(
  environmentId: string,
  mailIds: ReadonlyArray<string>,
): Promise<void> {
  return clearDeliveredMailNotificationsCore(clearDeps, environmentId, mailIds);
}

export function handleMailClearPush(clear: MailNotificationClear): Promise<void> {
  return handleMailClearPushCore(clearDeps, clear);
}

export function installMailNotifications(): () => void {
  let snapshot: MailNotificationSnapshot | null = null;
  let waitingUnopened = new Set<string>();
  const onMailboxChange = (mailbox: MailboxState) => {
    if (mailbox.state !== "ready") return;
    const previousEnv = snapshot?.environmentId ?? null;
    const { snapshot: next, arrived } = newWaitingMails(snapshot, {
      environmentId: mailbox.environmentId,
      mails: mailbox.view.mails,
    });
    snapshot = next;
    const currentWaitingUnopened = new Set(
      mailbox.view.mails
        .filter((mail) => mailNeedsAttention(mail) && !mail.opened)
        .map((mail) => String(mail.id)),
    );
    if (previousEnv === mailbox.environmentId) {
      const cleared: Array<string> = [];
      for (const mailId of waitingUnopened) {
        if (!currentWaitingUnopened.has(mailId)) cleared.push(mailId);
      }
      if (cleared.length > 0) {
        void clearDeliveredMailNotifications(String(mailbox.environmentId), cleared);
      }
    }
    waitingUnopened = currentWaitingUnopened;
    if (arrived.length === 0 || AppState.currentState === "background") return;
    const now = Date.now();
    pruneRecent(recentlyPresentedRemoteMails, now);
    pruneRecent(recentlyDeliveredForegroundMails, now);
    for (const mail of arrived) {
      const key = mailNoticeKey(String(mailbox.environmentId), String(mail.id));
      if (recentlyPresentedRemoteMails.has(key)) {
        mailArrivalTracker.record(mailbox.environmentId, mail, Promise.resolve(true));
        continue;
      }
      recentlyDeliveredForegroundMails.set(key, now);
      const audible = deliverMailArrival(deliveryDeps, mailbox.environmentId, mail);
      mailArrivalTracker.record(mailbox.environmentId, mail, audible);
    }
  };
  onMailboxChange(appAtomRegistry.get(mailboxStateAtom));
  const unsubscribe = appAtomRegistry.subscribe(mailboxStateAtom, onMailboxChange);
  return () => {
    unsubscribe();
    mailArrivalTracker.clear();
    dismissMailArrivalNotice();
    recentlyPresentedRemoteMails.clear();
    recentlyDeliveredForegroundMails.clear();
  };
}
