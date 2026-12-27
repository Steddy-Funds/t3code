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
  nextDesktopAlertAttempt,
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
  readonly deviceControlled: boolean;
}

interface TrackedDesktop {
  readonly notification: Notification;
  readonly wasUnopened: boolean;
  readonly deviceControlled: boolean;
  readonly cancel: () => void;
}

type PresentOutcome = "toast" | "shown" | "unable" | "cancelled" | "skipped";

const NOTIFICATION_SHOW_TIMEOUT_MS = 4_000;
const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

function waitForNotificationShow(
  notification: Notification,
  signal: AbortSignal,
): Promise<"shown" | "unable" | "cancelled"> {
  if (signal.aborted) return Promise.resolve("cancelled");
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "shown" | "unable" | "cancelled") => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      notification.removeEventListener("show", onShow);
      notification.removeEventListener("click", onShow);
      notification.removeEventListener("error", onFail);
      notification.removeEventListener("close", onFail);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onShow = () => finish("shown");
    const onFail = () => finish("unable");
    const onAbort = () => finish("cancelled");
    const timer = window.setTimeout(() => {
      finish("unable");
      notification.close();
    }, NOTIFICATION_SHOW_TIMEOUT_MS);
    notification.addEventListener("show", onShow);
    notification.addEventListener("click", onShow);
    notification.addEventListener("error", onFail);
    notification.addEventListener("close", onFail);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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
  let disposed = false;
  let notificationSequence = 0;
  let latestAlertStatusSeq = 0;
  const attempted = new Map<number, symbol>();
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
      entry.cancel();
      entry.notification.close();
    }
  };

  const closeDeviceControlled = () => {
    closeToasts((_key, entry) => entry.deviceControlled);
    closeDesktop((_key, entry) => entry.deviceControlled);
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

  const isCurrentDeviceEnabled = (mailbox: MailboxState, environmentId: EnvironmentId) =>
    mailbox.state === "ready" &&
    mailbox.environmentId === environmentId &&
    !mailbox.away &&
    (mailbox.view.notifications?.devices.some(
      (device) =>
        device.kind === "desktop" &&
        device.id === getDesktopId() &&
        device.enabled &&
        device.connected,
    ) ??
      false);

  const isOfferStillValid = (
    mailbox: MailboxState,
    environmentId: EnvironmentId,
    mailId: MailId,
    eventId?: number,
  ) => {
    if (!isCurrentDeviceEnabled(mailbox, environmentId) || mailbox.state !== "ready") return false;
    if (eventId !== undefined) {
      const id = getDesktopId();
      const stillOffered =
        mailbox.view.notifications?.desktopNotices?.some(
          (offer) => offer.deviceId === id && offer.eventId === eventId && offer.mailId === mailId,
        ) ?? false;
      if (!stillOffered) return false;
    }
    const current = mailbox.view.mails.find((candidate) => candidate.id === mailId);
    return (
      current !== undefined &&
      !current.opened &&
      !current.broughtBack &&
      mailNeedsAttention(current)
    );
  };

  const present = async (
    environmentId: EnvironmentId,
    mail: MailSummary,
    deviceControlled = false,
    eventId?: number,
    attemptToken?: symbol,
  ): Promise<PresentOutcome> => {
    const foreground = isAppInForeground();
    const mailOpen = isMailOnScreen(environmentId, mail.id);
    if (foreground && mailOpen) return "skipped";

    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const shouldPlaySound = () => hasNotificationSound(getClientSettings().notificationMode);
    const wasUnopened = !mail.opened;
    const key = mailKey(environmentId, mail.id);
    const body = mailAgentName(mail.origin);
    const open = () =>
      void router.navigate({ to: "/mailbox/$mailId", params: { mailId: mail.id } });

    const showToast = () => {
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
      openToasts.set(key, [
        ...(openToasts.get(key) ?? []),
        { id: toastId, wasUnopened, deviceControlled },
      ]);
    };

    const showDesktop = () => {
      const windows = isWindowsPlatform(navigator.platform);
      const tag = mailNotificationTag(environmentId, mail.id);
      const notification = showBackgroundNotification({
        title: mail.title,
        body,
        // Windows closes a new toast with a reused tag. Track replacements by mail instead.
        tag: windows ? `${tag}-${(notificationSequence += 1)}` : tag,
        onClick: open,
      });
      if (!notification) return null;
      const previous = pendingDesktop.get(key);
      if (previous) {
        pendingDesktop.delete(key);
        previous.cancel();
        previous.notification.close();
      }
      const controller = new AbortController();
      let shown = false;
      pendingDesktop.set(key, {
        notification,
        wasUnopened,
        deviceControlled,
        cancel: () => {
          if (
            !shown &&
            eventId !== undefined &&
            attemptToken !== undefined &&
            attempted.get(eventId) === attemptToken
          ) {
            attempted.delete(eventId);
          }
          controller.abort();
        },
      });
      const forget = () => {
        if (pendingDesktop.get(key)?.notification === notification) pendingDesktop.delete(key);
      };
      notification.addEventListener("close", forget);
      notification.addEventListener("click", forget);
      return {
        notification,
        signal: controller.signal,
        markShown: () => {
          shown = true;
        },
      };
    };

    if (deviceControlled) {
      if (foreground) {
        if (hasNotificationSound(notificationMode)) void playSound("input", shouldPlaySound);
        showToast();
        return "toast";
      }
      if (typeof Notification === "undefined" || Notification.permission === "denied") {
        return "unable";
      }
      if (Notification.permission === "default") {
        if (typeof Notification.requestPermission !== "function") return "unable";
        const permission = await Notification.requestPermission().catch(() => "denied");
        if (permission !== "granted") return "unable";
        if (
          disposed ||
          !isOfferStillValid(registry.get(sourceAtom), environmentId, mail.id, eventId)
        ) {
          return "cancelled";
        }
        if (isAppInForeground()) {
          if (isMailOnScreen(environmentId, mail.id)) return "cancelled";
          if (hasNotificationSound(getClientSettings().notificationMode)) {
            void playSound("input", shouldPlaySound);
          }
          showToast();
          return "toast";
        }
      } else if (Notification.permission !== "granted") {
        return "unable";
      }
      const created = showDesktop();
      if (!created) return "unable";
      const outcome = await waitForNotificationShow(created.notification, created.signal);
      if (outcome !== "shown") {
        if (pendingDesktop.get(key)?.notification === created.notification) {
          pendingDesktop.delete(key);
        }
        return outcome;
      }
      created.markShown();
      if (disposed || snapshot?.environmentId !== environmentId) return "cancelled";
      if (hasNotificationSound(getClientSettings().notificationMode)) {
        void playSound("input", shouldPlaySound);
      }
      return "shown";
    }

    const presentation = resolveThreadAlertPresentation({
      alert: "normal",
      foreground,
      threadOpen: mailOpen,
      inAppNotificationsEnabled,
      notificationMode,
    });
    const sound = presentation.sound ? playSound("input", shouldPlaySound) : false;

    if (presentation.toast !== "none") {
      showToast();
      return "toast";
    }

    if (presentation.desktop === "none") return (await sound) ? "shown" : "skipped";
    return showDesktop() !== null ? "shown" : "unable";
  };

  const presentAssigned = async (mailbox: Extract<MailboxState, { state: "ready" }>) => {
    const { environmentId, view } = mailbox;
    const notifications = view.notifications;
    if (mailbox.away || !notifications?.desktopNotices) return;
    const id = getDesktopId();
    const self = notifications.devices.find(
      (device) => device.kind === "desktop" && device.id === id,
    );
    const enabled =
      self !== undefined && self.kind === "desktop" && self.enabled && self.connected === true;
    if (self !== undefined && !self.enabled) closeDeviceControlled();
    const offers = enabled
      ? notifications.desktopNotices.filter((offer) => offer.deviceId === id)
      : [];
    const outstanding = new Set(offers.map(({ eventId }) => eventId));
    for (const event of attempted.keys()) if (!outstanding.has(event)) attempted.delete(event);
    if (!offers.length) return;
    const waiting = new Map(view.mails.map((mail) => [mail.id, mail]));
    const shown: number[] = [];
    const opened: number[] = [];
    const unable: number[] = [];
    const attemptToken = Symbol();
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
        attempted.set(eventId, attemptToken);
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

    let alertsBlocked: boolean | undefined;
    let attemptSeq: number | undefined;
    if (fresh.length) {
      const batchSeq = nextDesktopAlertAttempt();
      const newest = fresh.slice(0, 3);
      const outcomes = await Promise.all(
        newest.map(({ eventId, mail }) =>
          present(environmentId, mail, true, eventId, attemptToken),
        ),
      );
      if (disposed || !isCurrentDeviceEnabled(registry.get(sourceAtom), environmentId)) {
        for (const { eventId } of fresh) {
          if (attempted.get(eventId) === attemptToken) attempted.delete(eventId);
        }
        return;
      }
      const accepted = outcomes.some((outcome) => outcome === "toast" || outcome === "shown");
      const sawDesktopShow = outcomes.some((outcome) => outcome === "shown");
      const sawUnable = outcomes.some((outcome) => outcome === "unable");
      if ((sawDesktopShow || sawUnable) && batchSeq >= latestAlertStatusSeq) {
        latestAlertStatusSeq = batchSeq;
        attemptSeq = batchSeq;
        alertsBlocked = !sawDesktopShow;
      }
      fresh.forEach(({ mail, eventId }, index) => {
        const outcome = outcomes[index];
        if (outcome === "toast" || outcome === "shown") {
          remember(mail.id, eventId, false);
        } else if (outcome === "unable") {
          unable.push(eventId);
        } else if (outcome === "cancelled") {
          if (attempted.get(eventId) === attemptToken) attempted.delete(eventId);
        } else if (outcome === undefined) {
          if (accepted) remember(mail.id, eventId, false);
          else if (sawUnable) unable.push(eventId);
          else if (attempted.get(eventId) === attemptToken) attempted.delete(eventId);
        }
      });
    }

    if (shown.length || unable.length || alertsBlocked !== undefined) {
      registry.set(desktopMailShownAtom, {
        environmentId,
        shown,
        ...(opened.length ? { opened } : {}),
        ...(unable.length ? { unable } : {}),
        ...(alertsBlocked !== undefined && attemptSeq !== undefined
          ? { alertsBlocked, attemptSeq }
          : {}),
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
    const registeredOnLegacyServer =
      access === "allowed" && mailbox.view.notifications !== undefined;
    if (registeredOnLegacyServer && !shouldPresentMail(mailbox.view.notifications)) {
      closeDeviceControlled();
      return;
    }
    if (access !== "denied" && !shouldPresentMail(mailbox.view.notifications)) return;
    for (const mail of arrived) void present(mailbox.environmentId, mail, registeredOnLegacyServer);
  };

  const onSettings = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    if (!inAppNotificationsEnabled) closeToasts((_key, entry) => !entry.deviceControlled);
    if (!hasDesktopNotifications(notificationMode))
      closeDesktop((_key, entry) => !entry.deviceControlled);
  };

  const onFocus = () => {
    closePendingDesktop();
    const latest = registry.get(stateAtom);
    if (
      latest.mailbox.state === "ready" &&
      latest.access === "allowed" &&
      latest.mailbox.view.notifications?.desktopNotices
    ) {
      void presentAssigned(latest.mailbox);
    }
  };

  window.addEventListener("focus", onFocus);
  const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(closePendingDesktop);
  const unsubscribeMailbox = registry.subscribe(stateAtom, onMailboxChange, { immediate: true });
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenMailNotices);

  return () => {
    disposed = true;
    snapshot = null;
    window.removeEventListener("focus", onFocus);
    unsubscribeBadgeClear?.();
    unsubscribeMailbox();
    unsubscribeSettings();
    unsubscribeRoute();
    closeToasts(() => true);
    closePendingDesktop();
  };
}
