import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  type MailNotificationSnapshot,
  newWaitingMails,
} from "@t3tools/client-runtime/state/mailNotifications";
import type { EnvironmentId, MailSummary } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { getAgentNotificationDeepLinkOnScreen } from "../agent-awareness/notificationNavigation";
import {
  encodeMailDeepLink,
  isSameNotificationDeepLink,
} from "../agent-awareness/notificationPayload";
import { ensureAgentAlertsChannel } from "../agent-awareness/notificationPermissions";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";

export interface MailArrivalNotice {
  readonly id: string;
  readonly title: string;
  readonly agent: string;
  readonly deepLink: string;
}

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

async function notifyNewMail(environmentId: EnvironmentId, mail: MailSummary): Promise<void> {
  const deepLink = encodeMailDeepLink({
    environmentId: String(environmentId),
    mailId: String(mail.id),
  });
  if (
    deepLink === null ||
    isSameNotificationDeepLink(deepLink, getAgentNotificationDeepLinkOnScreen())
  ) {
    return;
  }
  const agent = mailAgentName(mail.origin);
  if (Platform.OS === "ios" || Platform.OS === "android") {
    try {
      const permission = await Notifications.getPermissionsAsync();
      if (permission.granted) {
        if (Platform.OS === "android") await ensureAgentAlertsChannel();
        await Notifications.scheduleNotificationAsync({
          content: {
            title: mail.title,
            body: agent,
            sound: true,
            data: {
              deepLink,
              environmentId: String(environmentId),
              mailId: String(mail.id),
            },
          },
          trigger: Platform.OS === "android" ? { channelId: "agent-alerts" } : null,
        });
        return;
      }
    } catch {}
  }
  showMailArrivalNotice({ id: `${environmentId}:${mail.id}`, title: mail.title, agent, deepLink });
}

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
      void notifyNewMail(mailbox.environmentId, mail);
    }
  };
  onMailboxChange(appAtomRegistry.get(mailboxStateAtom));
  const unsubscribe = appAtomRegistry.subscribe(mailboxStateAtom, onMailboxChange);
  return () => {
    unsubscribe();
    dismissMailArrivalNotice();
  };
}
