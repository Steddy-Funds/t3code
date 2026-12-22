import type { PinTagAlert } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";

import { hasDesktopNotifications, hasNotificationSound } from "../threadNotifications";

type NotificationMode = ClientSettings["notificationMode"];

export interface ThreadAlertContext {
  /** The alert level of the thread's pin class on its own node; unpinned threads alert as normal. */
  readonly alert: PinTagAlert;
  readonly foreground: boolean;
  /** This thread is the one open in this window. */
  readonly threadOpen: boolean;
  readonly inAppNotificationsEnabled: boolean;
  readonly notificationMode: NotificationMode;
}

export interface ThreadAlertPresentation {
  readonly sound: boolean;
  /** A sticky toast stays until it is dismissed, the thread opens, or nothing is owed. */
  readonly toast: "none" | "timed" | "sticky";
  /** A sticky desktop notification survives focus and badge clears. */
  readonly desktop: "none" | "transient" | "sticky";
}

const SILENT: ThreadAlertPresentation = { sound: false, toast: "none", desktop: "none" };

/**
 * What one alert does. The client's notification mode always has the last word on sound and
 * desktop notifications; in-app toasts follow their own switch, as they always have.
 */
export function resolveThreadAlertPresentation(
  context: ThreadAlertContext,
): ThreadAlertPresentation {
  if (context.alert === "quiet") return SILENT;
  const urgent = context.alert === "urgent";
  const sound = hasNotificationSound(context.notificationMode);
  if (context.inAppNotificationsEnabled && context.foreground && !context.threadOpen) {
    return { sound, toast: urgent ? "sticky" : "timed", desktop: "none" };
  }
  // The OS refuses a background notification while this window has focus.
  const desktop =
    !context.foreground && hasDesktopNotifications(context.notificationMode)
      ? urgent
        ? "sticky"
        : "transient"
      : "none";
  return { sound, toast: "none", desktop };
}
