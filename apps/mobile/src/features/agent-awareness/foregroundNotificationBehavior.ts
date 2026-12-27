import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  type AgentNotificationBudgetAlert,
  extractAgentNotificationBudgetAlert,
  extractAgentNotificationDeepLink,
  isSameNotificationDeepLink,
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

export async function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
  deepLinksRingingHere: ReadonlySet<string>,
  budgetAlertHandledByMailbox?: (
    alert: AgentNotificationBudgetAlert,
  ) => boolean | Promise<boolean>,
): Promise<NotificationBehavior> {
  const target = extractAgentNotificationDeepLink({ notification });
  if (isSameNotificationDeepLink(target, deepLinkOnScreen)) {
    return SUPPRESS;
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
