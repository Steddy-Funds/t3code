import type { EnvironmentId } from "@t3tools/contracts";
import {
  activeBudgetAlertForAwareness,
  type ProjectThreadAwarenessV2Input,
  type SubagentRequestAwareness,
} from "@t3tools/shared/agentAwareness";
import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  extractAgentNotificationDeepLink,
  extractAgentNotificationThreadRef,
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

export interface ForegroundBudgetAlertContext {
  readonly thread: ProjectThreadAwarenessV2Input["thread"];
  readonly pendingSubagentRequest?: SubagentRequestAwareness | null;
  readonly connectedMailboxEnvironmentId: EnvironmentId | null;
}

export function isBudgetAlertHandledByMailbox(input: ForegroundBudgetAlertContext): boolean {
  if (input.connectedMailboxEnvironmentId === null) return false;
  const alert = activeBudgetAlertForAwareness(input.thread, input.pendingSubagentRequest);
  if (alert === null) return false;
  const destination = input.thread.budget?.alerts?.[alert.kind]?.mailbox;
  return destination !== undefined && destination === input.connectedMailboxEnvironmentId;
}

export function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
  deepLinksRingingHere: ReadonlySet<string>,
  budgetAlertHandledByMailbox?: (thread: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => boolean,
): NotificationBehavior {
  const target = extractAgentNotificationDeepLink({ notification });
  if (isSameNotificationDeepLink(target, deepLinkOnScreen)) {
    return SUPPRESS;
  }
  const thread = extractAgentNotificationThreadRef({ notification });
  if (thread !== null && budgetAlertHandledByMailbox?.(thread) === true) {
    return SUPPRESS;
  }
  if (target !== null && deepLinksRingingHere.has(target)) return SHOW_SILENTLY;
  return SHOW;
}
