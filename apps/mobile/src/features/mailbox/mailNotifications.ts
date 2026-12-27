import {
  type MailNotificationSnapshot,
  newWaitingMails,
} from "@t3tools/client-runtime/state/mailNotifications";
import { type EnvironmentId, mailNeedsAttention, type MailSummary } from "@t3tools/contracts";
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
import { ensureMailboxDeviceIdLoaded, getCachedMailboxDeviceId } from "./mailDeviceRegistration";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";
import {
  clearDeliveredMailNotificationsCore,
  createMailArrivalTracker,
  createMailPushDeduplicator,
  deliverMailArrivalOutcome,
  handleMailClearPushCore,
  isMailNotificationsMutedForDevice,
  mailMessageVersion,
  type MailArrivalNotice,
} from "./mailNotificationsCore";

export type { MailArrivalNotice };
export const mailArrivalTracker = createMailArrivalTracker();

const ARRIVAL_TOAST_MS = 4_500;

let activeNotice: MailArrivalNotice | null = null;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
const noticeListeners = new Set<() => void>();
const mailPushDeduplicator = createMailPushDeduplicator();

const mailNoticeKey = (environmentId: string, mailId: string) => `${environmentId}:${mailId}`;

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

export function dismissMailArrivalNotice(expectedId?: string): void {
  if (expectedId !== undefined && activeNotice?.id !== expectedId) return;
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
  dismissNotification: (identifier: string) => Notifications.dismissNotificationAsync(identifier),
  setBadgeCount: (badge: number) => Notifications.setBadgeCountAsync(badge),
  dismissNoticeFor: dismissMailArrivalNoticeFor,
};

export function rememberPresentedRemoteMail(target: MailNotificationTarget): void {
  mailPushDeduplicator.recordRemotePresented(target);
}

export function suppressesRemoteMailPush(
  target: MailNotificationTarget,
): boolean | Promise<boolean> {
  return mailPushDeduplicator.shouldSuppressRemotePush(target);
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
  let disposed = false;

  void ensureMailboxDeviceIdLoaded();

  const announceArrivals = (
    mailboxEnvironmentId: EnvironmentId,
    arrived: ReadonlyArray<MailSummary>,
  ) => {
    const environmentId = String(mailboxEnvironmentId);
    for (const mail of arrived) {
      const version = mailMessageVersion(mail);
      if (mailPushDeduplicator.wasRemotePresented(environmentId, String(mail.id), version)) {
        mailArrivalTracker.record(mailboxEnvironmentId, mail, Promise.resolve(true));
        continue;
      }
      const outcome = deliverMailArrivalOutcome(deliveryDeps, mailboxEnvironmentId, mail);
      mailPushDeduplicator.recordLocalDelivery(
        environmentId,
        String(mail.id),
        version,
        outcome.then(
          (result) => result.notified,
          () => false,
        ),
      );
      mailArrivalTracker.record(
        mailboxEnvironmentId,
        mail,
        outcome.then(
          (result) => result.audible,
          () => false,
        ),
      );
    }
  };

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
    const cachedDeviceId = getCachedMailboxDeviceId();
    if (isMailNotificationsMutedForDevice(mailbox.view.notifications, cachedDeviceId)) {
      dismissMailArrivalNotice();
      return;
    }
    if (arrived.length === 0 || AppState.currentState === "background") return;
    if (
      cachedDeviceId === null &&
      mailbox.view.notifications?.devices.some(
        (device) => device.kind === "iphone" && !device.enabled,
      )
    ) {
      const environmentId = mailbox.environmentId;
      void ensureMailboxDeviceIdLoaded().then((deviceId) => {
        if (disposed || AppState.currentState === "background") return;
        const latest = appAtomRegistry.get(mailboxStateAtom);
        const notifications =
          latest.state === "ready" && latest.environmentId === environmentId
            ? latest.view.notifications
            : mailbox.view.notifications;
        if (isMailNotificationsMutedForDevice(notifications, deviceId)) {
          dismissMailArrivalNotice();
          return;
        }
        announceArrivals(environmentId, arrived);
      });
      return;
    }
    announceArrivals(mailbox.environmentId, arrived);
  };
  onMailboxChange(appAtomRegistry.get(mailboxStateAtom));
  const unsubscribe = appAtomRegistry.subscribe(mailboxStateAtom, onMailboxChange);
  return () => {
    disposed = true;
    unsubscribe();
    mailArrivalTracker.clear();
    mailPushDeduplicator.clear();
    dismissMailArrivalNotice();
  };
}
