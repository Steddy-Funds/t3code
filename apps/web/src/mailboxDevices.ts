import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type DesktopMailPresence,
  type EnvironmentId,
  type MailNotifications,
  WS_METHODS,
} from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "./connection/runtime";
import { randomUUID } from "./lib/utils";
import { mailboxStateAtom } from "./state/mailbox";
import { environmentSession } from "./state/session";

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
  if (!canSetKey && notifications.devices.length === 0) return null;
  return { environmentId, notifications, canSetKey, connected: mailbox.away === null };
});

const DESKTOP_ID = "t3.mailbox.desktopId";
let desktopId: string | undefined;

function getDesktopId(): string {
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
  if (!window.desktopBridge?.onMailPresence)
    return !notifications.devices.some((device) => device.enabled);
  const id = getDesktopId();
  return notifications.devices.some(
    (device) => device.kind === "desktop" && device.id === id && device.enabled && device.active,
  );
}

const connectedMailbox = Atom.make((get) => {
  const mailbox = get(mailboxStateAtom);
  if (mailbox.state !== "ready" || mailbox.away || !mailbox.view.notifications) return null;
  const { environmentId } = mailbox;
  if (!get(registerDevice.permissionAtom(environmentId))) return null;
  const session = get(environmentSession.sessionStateAtom(environmentId));
  const sessionId = AsyncResult.getOrElse(session, () => null)?.sessionId;
  return sessionId ? { environmentId, sessionId } : null;
});

interface DesktopConnection {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  registered: boolean;
  sending: boolean;
  pending: boolean;
}

export function startDesktopMailSync(registry: AtomRegistry.AtomRegistry) {
  const subscribe = window.desktopBridge?.onMailPresence;
  if (!subscribe) return () => {};
  const id = getDesktopId();
  let latest: DesktopMailPresence | undefined;
  let current: DesktopConnection | null = null;
  const quiet = { reportFailure: false, reportDefect: false };

  const send = async () => {
    const connection = current;
    if (!connection || !latest) return;
    if (connection.sending) {
      connection.pending = true;
      return;
    }
    const { environmentId } = connection;
    connection.sending = true;
    do {
      connection.pending = false;
      const { name, active } = latest;
      if (connection.registered) {
        const mailbox = registry.get(mailboxStateAtom);
        if (
          mailbox.state !== "ready" ||
          !mailbox.view.notifications?.devices.some((device) => device.id === id)
        )
          break;
        await runAtomCommand(
          registry,
          desktopPresence,
          { environmentId, input: { id, active } },
          quiet,
        );
      } else {
        const result = await runAtomCommand(
          registry,
          registerDevice,
          {
            environmentId,
            input: { kind: "desktop", id, name, active },
          },
          quiet,
        );
        connection.registered = result._tag === "Success";
      }
    } while (current === connection && connection.pending);
    connection.sending = false;
  };
  const unsubscribePresence = subscribe((presence) => {
    latest = presence;
    void send();
  });
  const unsubscribeMailbox = registry.subscribe(
    connectedMailbox,
    (next) => {
      if (current?.environmentId === next?.environmentId && current?.sessionId === next?.sessionId)
        return;
      current = next && { ...next, registered: false, sending: false, pending: false };
      void send();
    },
    { immediate: true },
  );
  return () => {
    current = null;
    unsubscribeMailbox();
    unsubscribePresence();
  };
}
