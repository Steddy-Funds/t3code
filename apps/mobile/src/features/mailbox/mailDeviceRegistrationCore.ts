import type { EnvironmentId, MailDevice, MailNotifications } from "@t3tools/contracts";

import type { MailboxDeviceRegistrationRecord } from "../../persistence/mobile-storage";
import type { IosApsEnvironment } from "./iosApsEnvironment";
import type { ConnectedMailboxMachine } from "./mailboxState";

export const MAIL_DEVICE_REFRESH_INTERVAL_MS = 15 * 24 * 60 * 60 * 1000;
export const MAIL_DEVICE_EXPIRY_MS = 60 * 24 * 60 * 60 * 1000;

const APNS_TOKEN_PATTERN = /^(?:[a-fA-F0-9]{2})+$/;
const BUNDLE_ID_PATTERN = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const MAX_APNS_TOKEN_LENGTH = 1024;
const MAX_BUNDLE_ID_LENGTH = 255;
const MAX_DEVICE_NAME_LENGTH = 128;

type MailDeviceRegistrationSupport =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: "android-unsupported" | "platform-unsupported" | "missing-entitlement";
    };

export function mailDeviceRegistrationSupport(
  os: string,
  apsEnvironment: IosApsEnvironment | null,
): MailDeviceRegistrationSupport {
  if (os === "android") return { supported: false, reason: "android-unsupported" };
  if (os !== "ios") return { supported: false, reason: "platform-unsupported" };
  if (apsEnvironment === null) return { supported: false, reason: "missing-entitlement" };
  return { supported: true };
}

export function connectedMailboxEnvironmentIds(
  machines: ReadonlyArray<ConnectedMailboxMachine>,
): ReadonlyArray<EnvironmentId> {
  const connectedIds = new Set(
    machines.filter((machine) => machine.connected).map((machine) => machine.environmentId),
  );
  const mailboxes = new Set<EnvironmentId>();
  for (const machine of machines) {
    if (!machine.connected) continue;
    const target = machine.settings.environmentId ?? machine.environmentId;
    if (connectedIds.has(target)) mailboxes.add(target);
  }
  return [...mailboxes];
}

export function isValidApnsDeviceToken(token: string): boolean {
  return (
    token.length > 0 && token.length <= MAX_APNS_TOKEN_LENGTH && APNS_TOKEN_PATTERN.test(token)
  );
}

export function isValidMailBundleId(bundleId: string): boolean {
  return (
    bundleId.length > 0 &&
    bundleId.length <= MAX_BUNDLE_ID_LENGTH &&
    BUNDLE_ID_PATTERN.test(bundleId)
  );
}

export function normalizeMailDeviceName(name: string | null | undefined): string {
  const trimmed = name?.trim() ?? "";
  if (trimmed.length === 0) return "iPhone";
  return trimmed.slice(0, MAX_DEVICE_NAME_LENGTH);
}

interface DesiredMailDeviceRegistration {
  readonly name: string;
  readonly token: string;
  readonly environment: IosApsEnvironment;
  readonly bundleId: string;
}

type MailDeviceSyncDecision =
  | { readonly kind: "noop" }
  | {
      readonly kind: "register";
      readonly reason:
        | "initial"
        | "updated"
        | "missing-token"
        | "expired"
        | "new-session"
        | "forced";
    }
  | { readonly kind: "mark-removed" }
  | { readonly kind: "clear-removed" };

export function decideMailDeviceSyncAction(input: {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly isRelayConnection: boolean;
  readonly notifications: MailNotifications;
  readonly saved: MailboxDeviceRegistrationRecord | null;
  readonly wasListedInMemory: boolean | null;
  readonly awaitingServerListing: boolean;
  readonly desired: DesiredMailDeviceRegistration;
  readonly lastSentForMissingToken: string | null;
  readonly now: number;
  readonly force: boolean;
}): MailDeviceSyncDecision {
  const {
    deviceId,
    sessionId,
    isRelayConnection,
    notifications,
    saved,
    wasListedInMemory,
    awaitingServerListing,
    desired,
    lastSentForMissingToken,
    now,
    force,
  } = input;
  const listed =
    notifications.devices.find(
      (device): device is Extract<MailDevice, { readonly kind: "iphone" }> =>
        device.kind === "iphone" && device.id === deviceId,
    ) ?? null;

  if (force) {
    return { kind: "register", reason: "forced" };
  }

  if (listed !== null) {
    if (!listed.hasToken) {
      return lastSentForMissingToken === desired.token
        ? { kind: "noop" }
        : { kind: "register", reason: "missing-token" };
    }
    if (saved === null) {
      return { kind: "register", reason: "initial" };
    }
    const changed =
      saved.sessionId !== sessionId ||
      saved.token !== desired.token ||
      saved.environment !== desired.environment ||
      saved.bundleId !== desired.bundleId ||
      saved.name !== desired.name ||
      now - saved.registeredAt >= MAIL_DEVICE_REFRESH_INTERVAL_MS;
    if (changed) {
      return { kind: "register", reason: "updated" };
    }
    return saved.removed === true ? { kind: "clear-removed" } : { kind: "noop" };
  }

  if (awaitingServerListing) {
    return { kind: "noop" };
  }
  if (saved === null) {
    return { kind: "register", reason: "initial" };
  }
  if (!isRelayConnection && saved.sessionId !== sessionId) {
    return { kind: "register", reason: "new-session" };
  }
  if (saved.removed === true) {
    return { kind: "noop" };
  }
  if (wasListedInMemory === true) {
    return { kind: "mark-removed" };
  }
  if (now - saved.registeredAt >= MAIL_DEVICE_EXPIRY_MS) {
    return { kind: "register", reason: "expired" };
  }
  return { kind: "mark-removed" };
}
