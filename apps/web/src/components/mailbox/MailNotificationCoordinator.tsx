import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  type MailNotificationSnapshot,
  newWaitingMails,
} from "@t3tools/client-runtime/state/mailNotifications";
import {
  mailNeedsAttention,
  type EnvironmentId,
  type MailId,
  type MailSummary,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { InboxIcon } from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { isWindowsPlatform } from "~/lib/utils";
import {
  type DesktopMailAccess,
  desktopMailAccessAtom,
  desktopMailShownAtom,
  getDesktopId,
  shouldPresentMail,
} from "~/mailboxDevices";
import { mailboxStateAtom, type MailboxState } from "~/state/mailbox";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  isAppInForeground,
  playNotificationSound,
  showBackgroundNotification,
} from "~/threadNotifications";

import { resolveThreadAlertPresentation } from "../ThreadNotificationCoordinator.logic";
import { toastManager } from "../ui/toast";

type ToastId = ReturnType<typeof toastManager.add>;

interface TrackedToast {
  readonly id: ToastId;
  readonly wasUnopened: boolean;
}

interface TrackedDesktop {
  readonly notification: Notification;
  readonly wasUnopened: boolean;
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

function mailKey(environmentId: EnvironmentId, mailId: MailId): string {
  return `${environmentId}:${mailId}`;
}

function mailNotificationTag(environmentId: EnvironmentId, mailId: MailId): string {
  const key = `mail:${environmentId}:${mailId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return `m-${hash.toString(16).padStart(16, "0")}`;
}

/**
 * Announces newly waiting mail through T3's existing sound, in-app toast and desktop notification
 * switches. Clicking either notice opens that mail; opening or answering it closes the notice.
 */
export function startMailNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  m: MessageResolver,
  options?: {
    readonly mailboxAtom?: Atom.Atom<MailboxState>;
    readonly playSound?: typeof playNotificationSound;
  },
): () => void {
  const sourceAtom = options?.mailboxAtom ?? mailboxStateAtom;
  const playSound = options?.playSound ?? playNotificationSound;
  let snapshot: MailNotificationSnapshot | null = null;
  let notificationSequence = 0;
  const attempted = new Set<number>();
  const presented = new Map<MailId, { eventId: number; opened: boolean }>();
  const openToasts = new Map<string, Array<TrackedToast>>();
  const pendingDesktop = new Map<string, TrackedDesktop>();

  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((entry) => entry.id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };

  const closeToasts = (shouldClose: (key: string, entry: TrackedToast) => boolean) => {
    for (const [key, entries] of openToasts) {
      const kept: Array<TrackedToast> = [];
      for (const entry of entries) {
        if (shouldClose(key, entry)) toastManager.close(entry.id);
        else kept.push(entry);
      }
      if (kept.length === 0) openToasts.delete(key);
      else openToasts.set(key, kept);
    }
  };

  const closeDesktop = (shouldClose: (key: string, entry: TrackedDesktop) => boolean) => {
    for (const [key, entry] of pendingDesktop) {
      if (!shouldClose(key, entry)) continue;
      pendingDesktop.delete(key);
      entry.notification.close();
    }
  };

  const openMailId = (): MailId | undefined =>
    (router.state.matches.at(-1)?.params as { mailId?: MailId } | undefined)?.mailId;

  const isMailOnScreen = (environmentId: EnvironmentId, mailId: MailId) =>
    snapshot?.environmentId === environmentId && openMailId() === mailId;

  const closeOpenMailNotices = () => {
    const mailId = openMailId();
    if (mailId === undefined || snapshot === null) return;
    const key = mailKey(snapshot.environmentId, mailId);
    closeToasts((candidate) => candidate === key);
    closeDesktop((candidate) => candidate === key);
  };

  const closePendingDesktop = () => closeDesktop(() => true);

  const pruneNotices = (environmentId: EnvironmentId, mails: ReadonlyArray<MailSummary>) => {
    const openById = new Map<MailId, MailSummary>();
    for (const mail of mails) {
      if (mailNeedsAttention(mail)) openById.set(mail.id, mail);
    }
    for (const id of presented.keys()) {
      const mail = openById.get(id);
      if (!mail || mail.opened) presented.delete(id);
    }
    const gone = (key: string, entry: { readonly wasUnopened: boolean }) => {
      if (!key.startsWith(`${environmentId}:`)) return true;
      const current = openById.get(key.slice(environmentId.length + 1) as MailId);
      if (current === undefined) return true;
      return entry.wasUnopened && current.opened;
    };
    closeToasts(gone);
    closeDesktop(gone);
  };

  const present = async (environmentId: EnvironmentId, mail: MailSummary) => {
    const foreground = isAppInForeground();
    const mailOpen = isMailOnScreen(environmentId, mail.id);
    if (foreground && mailOpen) return false;

    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const presentation = resolveThreadAlertPresentation({
      alert: "normal",
      foreground,
      threadOpen: mailOpen,
      inAppNotificationsEnabled,
      notificationMode,
    });
    const sound = presentation.sound
      ? playSound("input", () => hasNotificationSound(getClientSettings().notificationMode))
      : false;
    const wasUnopened = !mail.opened;
    const key = mailKey(environmentId, mail.id);
    const body = mailAgentName(mail.origin);
    const open = () =>
      void router.navigate({ to: "/mailbox/$mailId", params: { mailId: mail.id } });

    if (presentation.toast !== "none") {
      const toastId: ToastId = toastManager.add({
        onRemove: () => forgetToast(key, toastId),
        type: "info",
        title: mail.title,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon: <InboxIcon aria-hidden className="size-4 text-info-foreground" />,
        },
        actionProps: {
          children: m(msg("Open mail")),
          onClick: () => {
            toastManager.close(toastId);
            open();
          },
        },
      });
      openToasts.set(key, [...(openToasts.get(key) ?? []), { id: toastId, wasUnopened }]);
      return true;
    }

    if (presentation.desktop === "none") return sound;
    const windows = isWindowsPlatform(navigator.platform);
    const tag = mailNotificationTag(environmentId, mail.id);
    const notification = showBackgroundNotification({
      title: mail.title,
      body,
      // Windows closes a new toast with a reused tag. Track replacements by mail instead.
      tag: windows ? `${tag}-${(notificationSequence += 1)}` : tag,
      onClick: open,
    });
    if (notification) {
      pendingDesktop.get(key)?.notification.close();
      pendingDesktop.set(key, { notification, wasUnopened });
      const forget = () => {
        if (pendingDesktop.get(key)?.notification === notification) pendingDesktop.delete(key);
      };
      notification.addEventListener("close", forget);
      notification.addEventListener("click", forget);
    }
    return notification !== null;
  };

  const presentAssigned = async (mailbox: Extract<MailboxState, { state: "ready" }>) => {
    const { environmentId, view } = mailbox;
    const notifications = view.notifications;
    if (mailbox.away || !notifications?.desktopNotices) return;
    const id = getDesktopId();
    const enabled = notifications.devices.some(
      (device) =>
        device.kind === "desktop" && device.id === id && device.enabled && device.connected,
    );
    const offers = enabled
      ? notifications.desktopNotices.filter((offer) => offer.deviceId === id)
      : [];
    const outstanding = new Set(offers.map(({ eventId }) => eventId));
    for (const event of attempted) if (!outstanding.has(event)) attempted.delete(event);
    if (!offers.length) return;
    const waiting = new Map(view.mails.map((mail) => [mail.id, mail]));
    const shown: number[] = [];
    const opened: number[] = [];
    const remember = (mailId: MailId, eventId: number, visible: boolean) => {
      presented.set(mailId, { eventId, opened: visible });
      shown.push(eventId);
      if (visible) opened.push(eventId);
    };
    const fresh = offers
      .flatMap(({ eventId, mailId }) => {
        const mail = waiting.get(mailId);
        if (
          !mail ||
          mail.opened ||
          mail.broughtBack ||
          !mailNeedsAttention(mail) ||
          attempted.has(eventId)
        )
          return [];
        attempted.add(eventId);
        const prior = presented.get(mailId);
        if (isAppInForeground() && isMailOnScreen(environmentId, mailId)) {
          remember(mailId, eventId, true);
          return [];
        }
        if (prior?.eventId === eventId) {
          remember(mailId, eventId, prior.opened);
          return [];
        }
        return [{ eventId, mail }];
      })
      .sort((a, b) => b.eventId - a.eventId);
    const newest = fresh.slice(0, 3);
    const sent = await Promise.allSettled(newest.map(({ mail }) => present(environmentId, mail)));
    if (snapshot?.environmentId !== environmentId) return;
    const accepted = sent.some((result) => result.status === "fulfilled" && result.value);
    if (accepted) {
      fresh.forEach(({ mail, eventId }, i) => {
        const result = sent[i];
        if (!result || (result.status === "fulfilled" && result.value))
          remember(mail.id, eventId, false);
      });
    }
    if (shown.length) {
      registry.set(desktopMailShownAtom, {
        environmentId,
        shown,
        ...(opened.length ? { opened } : {}),
      });
    }
  };

  const stateAtom = Atom.make((get) => {
    const mailbox = get(sourceAtom);
    const access =
      mailbox.state === "ready" &&
      window.desktopBridge?.onMailPresence &&
      mailbox.view.notifications
        ? get(desktopMailAccessAtom(mailbox.environmentId))
        : null;
    return { mailbox, access };
  });

  const onMailboxChange = ({
    mailbox,
    access,
  }: {
    readonly mailbox: MailboxState;
    readonly access: DesktopMailAccess | null;
  }) => {
    if (mailbox.state !== "ready" || mailbox.away) attempted.clear();
    if (mailbox.state === "too_old") {
      snapshot = null;
      closeToasts(() => true);
      closePendingDesktop();
      return;
    }
    if (mailbox.state !== "ready") return;
    const { snapshot: next, arrived } = newWaitingMails(snapshot, {
      environmentId: mailbox.environmentId,
      mails: mailbox.view.mails,
    });
    if (snapshot?.environmentId !== next.environmentId) {
      attempted.clear();
      presented.clear();
      snapshot = next;
    }
    pruneNotices(mailbox.environmentId, mailbox.view.mails);
    if (access === "pending") return;
    snapshot = next;
    if (access === "allowed" && mailbox.view.notifications?.desktopNotices) {
      void presentAssigned(mailbox);
      return;
    }
    if (access !== "denied" && !shouldPresentMail(mailbox.view.notifications)) return;
    for (const mail of arrived) void present(mailbox.environmentId, mail);
  };

  const onSettings = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    if (!inAppNotificationsEnabled) closeToasts(() => true);
    if (!hasDesktopNotifications(notificationMode)) closePendingDesktop();
  };

  window.addEventListener("focus", closePendingDesktop);
  const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(closePendingDesktop);
  const unsubscribeMailbox = registry.subscribe(stateAtom, onMailboxChange, { immediate: true });
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenMailNotices);

  return () => {
    snapshot = null;
    window.removeEventListener("focus", closePendingDesktop);
    unsubscribeBadgeClear?.();
    unsubscribeMailbox();
    unsubscribeSettings();
    unsubscribeRoute();
    closeToasts(() => true);
    closePendingDesktop();
  };
}
