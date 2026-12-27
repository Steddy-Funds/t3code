import * as Notifications from "expo-notifications";

import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { setAndroidThreadOnScreen, setAndroidThreadsRingingHere } from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import {
  type AgentNotificationBudgetAlert,
  encodeThreadDeepLink,
  extractMailNotificationClear,
  extractMailNotificationTarget,
  isRemotePushNotification,
  mailDeepLinkOnScreen,
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
  type MailNotificationClear,
  type MailNotificationTarget,
} from "./notificationPayload";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

interface AgentNotificationNavigationOptions {
  readonly budgetAlertHandledByMailbox?: (
    alert: AgentNotificationBudgetAlert,
  ) => boolean | Promise<boolean>;
  readonly suppressesRemoteMail?: (target: MailNotificationTarget) => boolean | Promise<boolean>;
  readonly onRemoteMailPresented?: (target: MailNotificationTarget) => void;
  readonly onMailClearReceived?: (clear: MailNotificationClear) => void;
  readonly onMailResponseOpened?: (target: MailNotificationTarget) => void;
}

let deepLinkOnScreen: string | null = null;
let deepLinksRingingHere: ReadonlySet<string> = new Set();

export function getAgentNotificationDeepLinkOnScreen(): string | null {
  return deepLinkOnScreen;
}

export function setAgentNotificationPathname(pathname: string): void {
  const threadOnScreen = threadDeepLinkOnScreen(pathname);
  deepLinkOnScreen = threadOnScreen ?? mailDeepLinkOnScreen(pathname);
  setAndroidThreadOnScreen(threadOnScreen);
}

/** The threads whose sounds the app plays itself: their notifications come without one while it is open. */
export function setThreadsRingingHere(
  threads: ReadonlyArray<{ readonly environmentId: string; readonly threadId: string }>,
): void {
  const links = new Set(
    threads.flatMap((thread) => {
      const link = encodeThreadDeepLink(thread);
      return link === null ? [] : [link];
    }),
  );
  if (
    links.size === deepLinksRingingHere.size &&
    [...links].every((link) => deepLinksRingingHere.has(link))
  )
    return;
  deepLinksRingingHere = links;
  setAndroidThreadsRingingHere([...links]);
}

/**
 * App-lifetime notification routing: foreground presentation suppresses the
 * thread already on screen, and taps (including the cold-start tap) open the
 * notification's deep link through `navigate`.
 */
export function installAgentNotificationNavigation(
  navigate: (href: string) => void,
  options?: AgentNotificationNavigationOptions,
): () => void {
  let disposed = false;
  const handledResponseIds = new Set<string>();
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const behavior = await foregroundNotificationBehavior(
        notification,
        deepLinkOnScreen,
        deepLinksRingingHere,
        options?.budgetAlertHandledByMailbox,
        options?.suppressesRemoteMail,
      );
      if (behavior.shouldShowBanner && isRemotePushNotification(notification)) {
        const mailTarget = extractMailNotificationTarget({ notification });
        if (mailTarget !== null) options?.onRemoteMailPresented?.(mailTarget);
      }
      return behavior;
    },
  });

  const handleResponse = (response: Notifications.NotificationResponse): void => {
    const mailTarget = extractMailNotificationTarget(response);
    if (mailTarget !== null) options?.onMailResponseOpened?.(mailTarget);
    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
  };
  const subscription = Notifications.addNotificationResponseReceivedListener(handleResponse);
  const receivedSubscription =
    typeof Notifications.addNotificationReceivedListener === "function"
      ? Notifications.addNotificationReceivedListener((notification) => {
          const clear = extractMailNotificationClear({ notification });
          if (clear !== null) options?.onMailClearReceived?.(clear);
        })
      : null;
  void consumeLastAgentNotificationResponse({
    getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
    clearLastResponse: async () => {
      await Notifications.clearLastNotificationResponseAsync();
      if (disposed) return;
      // Wait for root navigation readiness so Android's ReactContext has an attached currentActivity.
      whenRootNavigationReady(() => {
        if (disposed) return;
        void consumeAndroidLaunchIntent("notification").catch((error: unknown) => {
          console.warn("[notifications] failed to consume launch notification intent", error);
        });
      });
    },
    handleResponse,
  });

  return () => {
    disposed = true;
    subscription.remove();
    receivedSubscription?.remove();
    Notifications.setNotificationHandler(null);
  };
}
