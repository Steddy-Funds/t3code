import type { AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { mailboxStateAtom } from "../mailbox/mailboxState";
import { mailArrivalTracker } from "../mailbox/mailNotifications";
import {
  type BudgetAlertMailTarget,
  isOpenBudgetMailForAlert,
  type MailArrivalTracker,
} from "../mailbox/mailNotificationsCore";
import type { AgentNotificationBudgetAlert } from "./notificationPayload";

export function isBudgetAlertRingingByMail(
  target: BudgetAlertMailTarget,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
  tracker: MailArrivalTracker = mailArrivalTracker,
): boolean | Promise<boolean> {
  const mailbox = registry.get(mailboxStateAtom);
  if (
    mailbox.state !== "ready" ||
    mailbox.away !== null ||
    String(mailbox.environmentId) !== target.mailboxEnvironmentId
  ) {
    return false;
  }
  const matchingMailIds = new Set(
    mailbox.view.mails
      .filter((mail) => isOpenBudgetMailForAlert(mail, target))
      .map((mail) => String(mail.id)),
  );
  if (matchingMailIds.size === 0) return false;
  return tracker.didBudgetMailRing(target, matchingMailIds);
}

export function isForegroundBudgetAlertPushHandledByMailbox(
  alert: AgentNotificationBudgetAlert,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
  tracker: MailArrivalTracker = mailArrivalTracker,
): boolean | Promise<boolean> {
  return isBudgetAlertRingingByMail(
    {
      mailboxEnvironmentId: alert.mailbox,
      threadEnvironmentId: alert.environmentId,
      threadId: alert.threadId,
      alertAt: alert.at,
    },
    registry,
    tracker,
  );
}
