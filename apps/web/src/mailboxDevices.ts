import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  type DesktopMailPresence,
  type EnvironmentId,
  mailDesktopActive,
  type MailNotifications,
  WS_METHODS,
} from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "./connection/runtime";
import { randomUUID } from "./lib/utils";
import { mailboxStateAtom } from "./state/mailbox";
import { environmentSession, sessionHasScope } from "./state/session";
import { isAppInForeground } from "./threadNotifications";

const registerDevice = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:register-device",
  tag: WS_METHODS.mailboxRegisterDevice,
});
const desktopPresence = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:desktop-presence",
  tag: WS_METHODS.mailboxDesktopPresence,
});
export const setDeviceEnabled = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:set-device-enabled",
  tag: WS_METHODS.mailboxSetDeviceEnabled,
});
export const removeDevice = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:remove-device",
  tag: WS_METHODS.mailboxRemoveDevice,
});
export const setApnsKey = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:set-apns-key",
  tag: WS_METHODS.mailboxSetApnsKey,
});

export const mailDeviceSettingsAtom = Atom.make((get) => {
  const mailbox = get(mailboxStateAtom);
  if (mailbox.state !== "ready" || !mailbox.view.notifications) return null;
  const {
    environmentId,
    view: { notifications },
  } = mailbox;
  const canSetKey = get(setApnsKey.permissionAtom(environmentId));
  const session = get(environmentSession.sessionStateAtom(environmentId));
  const showKeyControl =
    canSetKey || setApnsKey.requiredScopes().some((scope) => sessionHasScope(session, scope));
  if (!showKeyControl && notifications.devices.length === 0) return null;
  return {
    environmentId,
    notifications,
    canSetKey,
    showKeyControl,
    connected: mailbox.away === null,
  };
});

const DESKTOP_ID = "t3.mailbox.desktopId";
let desktopId: string | undefined;

export function getDesktopId(): string {
  if (desktopId) return desktopId;
  try {
    const stored = window.localStorage.getItem(DESKTOP_ID);
    desktopId = stored || randomUUID();
    if (!stored) window.localStorage.setItem(DESKTOP_ID, desktopId);
  } catch {
    desktopId ??= randomUUID();
  }
  return desktopId;
}

export function shouldPresentMail(notifications: MailNotifications | undefined): boolean {
  if (!notifications) return true;
  if (!window.desktopBridge?.onMailPresence) return !mailDesktopActive(notifications);
  const id = getDesktopId();
  return notifications.devices.some(
    (device) => device.kind === "desktop" && device.id === id && device.enabled && device.active,
  );
}

export type DesktopMailAccess = "allowed" | "denied" | "pending";

export const desktopMailAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): DesktopMailAccess => {
    if (get(registerDevice.permissionAtom(environmentId))) return "allowed";
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return registerDevice.requiredScopes().some((scope) => sessionDeniesScope(session, scope))
      ? "denied"
      : "pending";
  }),
);

export const desktopMailShownAtom = Atom.make<{
  readonly environmentId: EnvironmentId;
  readonly shown: ReadonlyArray<number>;
  readonly opened?: ReadonlyArray<number>;
  readonly unable?: ReadonlyArray<number>;
  readonly alertsBlocked?: boolean;
  readonly attemptSeq?: number;
} | null>(null);

let desktopAlertAttemptSeq = 0;
let awaitingSystemSettingsFocus = false;

export function nextDesktopAlertAttempt(): number {
  return (desktopAlertAttemptSeq += 1);
}

const desktopMailAlertsResetAtom = Atom.make(0);

export function clearDesktopMailAlertsBlocked(registry: AtomRegistry.AtomRegistry): void {
  desktopAlertAttemptSeq += 1;
  registry.set(desktopMailAlertsResetAtom, desktopAlertAttemptSeq);
}

export function markOpenedNotificationSystemSettings(): void {
  awaitingSystemSettingsFocus = true;
}

const connectedMailbox = Atom.make((get) => {
  const mailbox = get(mailboxStateAtom);
  if (mailbox.state !== "ready" || mailbox.away || !mailbox.view.notifications) return null;
  const { environmentId } = mailbox;
  if (!get(registerDevice.permissionAtom(environmentId))) return null;
  const session = get(environmentSession.sessionStateAtom(environmentId));
  const sessionId = AsyncResult.getOrElse(session, () => null)?.sessionId;
  const self = mailbox.view.notifications.devices.find(
    (device) => device.kind === "desktop" && device.id === getDesktopId(),
  );
  return sessionId
    ? {
        environmentId,
        sessionId,
        listed: self !== undefined,
        enabled: self?.enabled ?? true,
        serverBlocked: self?.kind === "desktop" && self.alertsBlocked === true,
      }
    : null;
});

interface DesktopConnection {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  readonly shown: Set<number>;
  readonly opened: Set<number>;
  readonly unable: Set<number>;
  listed: boolean;
  enabled: boolean;
  serverBlocked: boolean;
  registered: boolean;
  sending: Promise<void> | null;
  pending: boolean;
}

export function startDesktopMailSync(registry: AtomRegistry.AtomRegistry) {
  const subscribe = window.desktopBridge?.onMailPresence;
  if (!subscribe) return () => {};
  const id = getDesktopId();
  let latest: DesktopMailPresence | undefined;
  let current: DesktopConnection | null = null;
  const notificationsDenied = () =>
    typeof Notification === "undefined" || Notification.permission === "denied";
  let runtimeAlertsBlocked = false;
  let sentAlertsBlocked: boolean | undefined;
  let lastSentFocused: boolean | undefined;
  let latestAlertStatusSeq = 0;
  let wasPermissionDenied = notificationsDenied();
  let inFlightBlocked: boolean | undefined;
  const quiet = { reportFailure: false, reportDefect: false };

  const clearBlocked = (seq = nextDesktopAlertAttempt()) => {
    latestAlertStatusSeq = Math.max(latestAlertStatusSeq, seq);
    runtimeAlertsBlocked = false;
  };
  const notifyClearIfNeeded = () => {
    const needsClear =
      inFlightBlocked === true ||
      (inFlightBlocked !== false && (sentAlertsBlocked || current?.serverBlocked));
    if (needsClear) void send();
  };

  let retry: number | undefined;
  let failures = 0;
  const cancelRetry = () => {
    window.clearTimeout(retry);
    retry = undefined;
  };

  const flush = async (connection: DesktopConnection) => {
    cancelRetry();
    const { environmentId } = connection;
    do {
      if (!latest) return;
      connection.pending = false;
      const { name, active } = latest;
      const registered = connection.registered;
      const shown = [...connection.shown];
      const opened = [...connection.opened];
      const unable = [...connection.unable];
      const denied = notificationsDenied();
      if (wasPermissionDenied && !denied) {
        wasPermissionDenied = false;
        clearBlocked();
      } else {
        wasPermissionDenied = denied;
      }
      const blocked = runtimeAlertsBlocked || denied;
      const focused = isAppInForeground();
      const includeBlocked =
        blocked ||
        connection.serverBlocked ||
        (sentAlertsBlocked !== undefined && sentAlertsBlocked !== blocked);
      inFlightBlocked = blocked ? true : registered && includeBlocked ? false : undefined;
      const result = registered
        ? await runAtomCommand(
            registry,
            desktopPresence,
            {
              environmentId,
              input: {
                id,
                active,
                ...(shown.length ? { shown } : {}),
                ...(opened.length ? { opened } : {}),
                ...(unable.length ? { unable } : {}),
                ...(includeBlocked ? { alertsBlocked: blocked } : {}),
                ...(blocked ? { focused } : {}),
              },
            },
            quiet,
          )
        : await runAtomCommand(
            registry,
            registerDevice,
            {
              environmentId,
              input: {
                kind: "desktop",
                id,
                name,
                active,
                ...(blocked ? { alertsBlocked: true, focused } : {}),
              },
            },
            quiet,
          );
      inFlightBlocked = undefined;
      if (current !== connection) return;
      if (result._tag === "Success") {
        failures = 0;
        connection.registered = true;
        sentAlertsBlocked = blocked;
        connection.serverBlocked = blocked;
        lastSentFocused = blocked ? focused : undefined;
        if (registered) {
          for (const event of shown) connection.shown.delete(event);
          for (const event of opened) connection.opened.delete(event);
          for (const event of unable) connection.unable.delete(event);
        }
        if (connection.shown.size || connection.unable.size) connection.pending = true;
      } else {
        connection.registered = false;
        if (!connection.pending && failures < 3) {
          retry = window.setTimeout(() => void send(), 1000 * 2 ** failures++);
        }
      }
    } while (connection.pending);
  };
  const send = () => {
    const connection = current;
    if (!connection || !latest) return;
    if (connection.sending) {
      connection.pending = true;
    } else {
      connection.sending = flush(connection).finally(() => {
        connection.sending = null;
      });
    }
    return connection.sending;
  };
  const onFocusChange = () => {
    const focused = isAppInForeground();
    if (focused && awaitingSystemSettingsFocus) {
      awaitingSystemSettingsFocus = false;
      clearBlocked();
      notifyClearIfNeeded();
      return;
    }
    const denied = notificationsDenied();
    if (wasPermissionDenied && !denied) {
      wasPermissionDenied = false;
      clearBlocked();
      notifyClearIfNeeded();
      return;
    }
    wasPermissionDenied = denied;
    const blocked = runtimeAlertsBlocked || denied;
    if (blocked && focused !== lastSentFocused) {
      void send();
    } else if (!blocked) {
      notifyClearIfNeeded();
    }
  };
  const unsubscribeReceipts = registry.subscribe(desktopMailShownAtom, (receipt) => {
    if (!current || receipt?.environmentId !== current.environmentId) return;
    for (const event of receipt.shown) {
      current.shown.add(event);
      current.unable.delete(event);
    }
    for (const event of receipt.opened ?? []) current.opened.add(event);
    for (const event of receipt.unable ?? []) {
      if (!current.shown.has(event)) current.unable.add(event);
    }
    if (receipt.alertsBlocked !== undefined) {
      const seq = receipt.attemptSeq ?? nextDesktopAlertAttempt();
      if (seq >= latestAlertStatusSeq) {
        latestAlertStatusSeq = seq;
        runtimeAlertsBlocked = receipt.alertsBlocked;
      }
    }
    void send();
  });
  const unsubscribeReset = registry.subscribe(desktopMailAlertsResetAtom, (seq) => {
    if (seq === 0) return;
    clearBlocked(seq);
    notifyClearIfNeeded();
  });
  const unsubscribePresence = subscribe((presence) => {
    latest = presence;
    return send();
  });
  const unsubscribeMailbox = registry.subscribe(
    connectedMailbox,
    (next) => {
      if (
        current &&
        next &&
        current.environmentId === next.environmentId &&
        current.sessionId === next.sessionId
      ) {
        if (current.listed && !next.listed) current.registered = false;
        const reenabled = !current.enabled && next.enabled;
        current.listed = next.listed;
        current.enabled = next.enabled;
        current.serverBlocked = next.serverBlocked;
        if (reenabled) {
          clearBlocked();
          notifyClearIfNeeded();
        }
        return;
      }
      cancelRetry();
      failures = 0;
      sentAlertsBlocked = undefined;
      lastSentFocused = undefined;
      inFlightBlocked = undefined;
      clearBlocked();
      current = next && {
        ...next,
        shown: new Set(),
        opened: new Set(),
        unable: new Set(),
        registered: false,
        sending: null,
        pending: false,
      };
      void send();
    },
    { immediate: true },
  );
  window.addEventListener("focus", onFocusChange);
  window.addEventListener("blur", onFocusChange);
  document.addEventListener("visibilitychange", onFocusChange);
  return () => {
    current = null;
    awaitingSystemSettingsFocus = false;
    cancelRetry();
    window.removeEventListener("focus", onFocusChange);
    window.removeEventListener("blur", onFocusChange);
    document.removeEventListener("visibilitychange", onFocusChange);
    unsubscribeReceipts();
    unsubscribeReset();
    unsubscribeMailbox();
    unsubscribePresence();
  };
}
