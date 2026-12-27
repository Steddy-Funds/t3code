import {
  type MailNotificationSnapshot,
  newWaitingMails,
} from "@t3tools/client-runtime/state/mailNotifications";
import * as Notifications from "expo-notifications";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { getAgentNotificationDeepLinkOnScreen } from "../agent-awareness/notificationNavigation";
import { ensureAgentAlertsChannel } from "../agent-awareness/notificationPermissions";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";
import {
  createMailArrivalTracker,
  deliverMailArrival,
  type MailArrivalNotice,
} from "./mailNotificationsCore";

export type { MailArrivalNotice };
export const mailArrivalTracker = createMailArrivalTracker();

const ARRIVAL_TOAST_MS = 6_000;

let activeNotice: MailArrivalNotice | null = null;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;
const noticeListeners = new Set<() => void>();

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

export function installMailNotifications(): () => void {
  let snapshot: MailNotificationSnapshot | null = null;
  const onMailboxChange = (mailbox: MailboxState) => {
    if (mailbox.state !== "ready") return;
    const { snapshot: next, arrived } = newWaitingMails(snapshot, {
      environmentId: mailbox.environmentId,
      mails: mailbox.view.mails,
    });
    snapshot = next;
    if (arrived.length === 0 || AppState.currentState === "background") return;
    for (const mail of arrived) {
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
  };
}
