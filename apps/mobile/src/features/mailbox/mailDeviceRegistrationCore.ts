import type { EnvironmentId, MailDevice, MailNotifications } from "@t3tools/contracts";

import type { MailboxDeviceRegistrationRecord } from "../../persistence/mobile-storage";
import type { IosApsEnvironment } from "./iosApsEnvironment";
import type { ConnectedMailboxMachine } from "./mailboxState";

export const MAIL_DEVICE_REFRESH_INTERVAL_MS = 15 * 24 * 60 * 60 * 1000;
export const MISSING_ROW_BACKOFF_INITIAL_MS = 60 * 1_000;
export const MISSING_ROW_BACKOFF_MAX_MS = 60 * 60 * 1_000;

export function missingRowBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return Math.min(MISSING_ROW_BACKOFF_MAX_MS, MISSING_ROW_BACKOFF_INITIAL_MS * 2 ** (attempts - 1));
}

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
  | { readonly kind: "wait"; readonly retryAt: number }
  | {
      readonly kind: "register";
      readonly reason: "initial" | "updated" | "missing-token" | "missing" | "forced";
    };

export function decideMailDeviceSyncAction(input: {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly notifications: MailNotifications;
  readonly saved: MailboxDeviceRegistrationRecord | null;
  readonly desired: DesiredMailDeviceRegistration;
  readonly lastSentForMissingToken: string | null;
  readonly missingSameTokenRetryAt?: number;
  readonly now: number;
  readonly force: boolean;
}): MailDeviceSyncDecision {
  const {
    deviceId,
    sessionId,
    notifications,
    saved,
    desired,
    lastSentForMissingToken,
    missingSameTokenRetryAt,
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
      return lastSentForMissingToken === desired.token || saved?.token === desired.token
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
    return { kind: "noop" };
  }

  if (
    saved !== null &&
    saved.token === desired.token &&
    missingSameTokenRetryAt !== undefined &&
    now < missingSameTokenRetryAt
  ) {
    return { kind: "wait", retryAt: missingSameTokenRetryAt };
  }
  return { kind: "register", reason: saved === null ? "initial" : "missing" };
}

export interface MailDeviceServerTarget {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean | null;
  readonly canToggle: boolean;
}

type MailNotificationPermissionStatus = "checking" | "enabled" | "disabled" | "unsupported";

export interface MailNotificationsSwitchState {
  readonly value: boolean | null;
  readonly disabled: boolean;
  readonly actionOnToggleOn: "request-permission" | "enable-server" | "register-only" | "noop";
  readonly actionOnToggleOff: "disable-server" | "noop";
  readonly toggleEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

export function resolveMailNotificationsSwitchState(input: {
  readonly notificationStatus: MailNotificationPermissionStatus;
  readonly targets: ReadonlyArray<MailDeviceServerTarget>;
  readonly syncing: boolean;
  readonly updating: boolean;
}): MailNotificationsSwitchState {
  const { notificationStatus, targets, syncing, updating } = input;
  if (notificationStatus === "checking" || notificationStatus === "unsupported") {
    return {
      value: false,
      disabled: true,
      actionOnToggleOn: "noop",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: [],
    };
  }
  const writableIds = targets
    .filter((target) => target.canToggle)
    .map((target) => target.environmentId);
  if (notificationStatus === "disabled") {
    return {
      value: false,
      disabled: syncing || updating,
      actionOnToggleOn: "request-permission",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: writableIds,
    };
  }
  if (targets.length === 0) {
    return {
      value: false,
      disabled: true,
      actionOnToggleOn: "noop",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: [],
    };
  }
  const listed = targets.filter((target) => target.enabled !== null);
  if (listed.length === 0) {
    return {
      value: false,
      disabled: syncing || updating,
      actionOnToggleOn: writableIds.length > 0 ? "enable-server" : "register-only",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: writableIds,
    };
  }
  const allOn = listed.every((target) => target.enabled === true);
  const allOff = listed.every((target) => target.enabled === false);
  const value = allOn ? true : allOff ? false : null;
  return {
    value,
    disabled: syncing || updating || writableIds.length === 0,
    actionOnToggleOn: writableIds.length > 0 ? "enable-server" : "noop",
    actionOnToggleOff: writableIds.length > 0 ? "disable-server" : "noop",
    toggleEnvironmentIds: writableIds,
  };
}
