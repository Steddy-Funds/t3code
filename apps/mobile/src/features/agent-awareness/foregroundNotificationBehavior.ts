import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  type AgentNotificationBudgetAlert,
  extractAgentNotificationBudgetAlert,
  extractAgentNotificationDeepLink,
  extractMailNotificationClear,
  extractMailNotificationTarget,
  isRemotePushNotification,
  isSameNotificationDeepLink,
  type MailNotificationTarget,
} from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

/** The app plays this thread's sound itself. */
const SHOW_SILENTLY: NotificationBehavior = { ...SHOW, shouldPlaySound: false };

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

const SUPPRESS_KEEP_BADGE: NotificationBehavior = {
  ...SUPPRESS,
  shouldSetBadge: true,
};

export async function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
  deepLinksRingingHere: ReadonlySet<string>,
  budgetAlertHandledByMailbox?: (alert: AgentNotificationBudgetAlert) => boolean | Promise<boolean>,
  suppressesRemoteMail?: (target: MailNotificationTarget) => boolean | Promise<boolean>,
): Promise<NotificationBehavior> {
  if (extractMailNotificationClear({ notification }) !== null) {
    return SUPPRESS;
  }
  const target = extractAgentNotificationDeepLink({ notification });
  if (isSameNotificationDeepLink(target, deepLinkOnScreen)) {
    return SUPPRESS;
  }
  if (isRemotePushNotification(notification)) {
    const mailTarget = extractMailNotificationTarget({ notification });
    if (mailTarget !== null && suppressesRemoteMail !== undefined) {
      try {
        if ((await suppressesRemoteMail(mailTarget)) === true) {
          return SUPPRESS_KEEP_BADGE;
        }
      } catch {}
    }
  }
  const budgetAlert = extractAgentNotificationBudgetAlert({ notification });
  if (budgetAlert !== null && budgetAlertHandledByMailbox !== undefined) {
    try {
      if ((await budgetAlertHandledByMailbox(budgetAlert)) === true) {
        return SUPPRESS;
      }
    } catch {}
  }
  if (target !== null && deepLinksRingingHere.has(target)) return SHOW_SILENTLY;
  return SHOW;
}
