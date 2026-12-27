import { EnvironmentId, type MailNotifications } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MailboxDeviceRegistrationRecord } from "../../persistence/mobile-storage";
import {
  connectedMailboxEnvironmentIds,
  decideMailDeviceSyncAction,
  isValidApnsDeviceToken,
  isValidMailBundleId,
  MAIL_DEVICE_REFRESH_INTERVAL_MS,
  mailDeviceRegistrationSupport,
  MISSING_ROW_BACKOFF_INITIAL_MS,
  MISSING_ROW_BACKOFF_MAX_MS,
  missingRowBackoffMs,
  normalizeMailDeviceName,
  resolveMailNotificationsSwitchState,
} from "./mailDeviceRegistrationCore";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_C = EnvironmentId.make("env-c");
const DEVICE_ID = "00000000-0000-4000-8000-000000000101";
const BASE_TIME = Date.parse("2026-12-27T12:00:00.000Z");

const DESIRED = {
  name: "My iPhone",
  token: "aabbccdd",
  environment: "sandbox" as const,
  bundleId: "com.example.t3code",
};

const savedRecord = (
  overrides: Partial<MailboxDeviceRegistrationRecord> = {},
): MailboxDeviceRegistrationRecord => ({
  sessionId: "session-1",
  token: DESIRED.token,
  environment: DESIRED.environment,
  bundleId: DESIRED.bundleId,
  name: DESIRED.name,
  registeredAt: BASE_TIME,
  ...overrides,
});

const notificationsWith = (devices: MailNotifications["devices"]): MailNotifications => ({
  devices,
  hasApnsKey: true,
});

describe("mailDeviceRegistrationSupport", () => {
  it("marks Android as explicitly unsupported and requires an iOS entitlement", () => {
    expect(mailDeviceRegistrationSupport("android", null)).toEqual({
      supported: false,
      reason: "android-unsupported",
    });
    expect(mailDeviceRegistrationSupport("web", null)).toEqual({
      supported: false,
      reason: "platform-unsupported",
    });
    expect(mailDeviceRegistrationSupport("ios", null)).toEqual({
      supported: false,
      reason: "missing-entitlement",
    });
    expect(mailDeviceRegistrationSupport("ios", "sandbox")).toEqual({ supported: true });
    expect(mailDeviceRegistrationSupport("ios", "production")).toEqual({ supported: true });
  });
});

describe("connectedMailboxEnvironmentIds", () => {
  it("returns every connected mailbox, deduplicating forwarded machines and skipping disconnected targets", () => {
    const ids = connectedMailboxEnvironmentIds([
      {
        environmentId: ENV_A,
        label: "A",
        settings: { environmentId: null, screenerThreadId: null, spendGuidelinesPath: null },
        connected: true,
      },
      {
        environmentId: ENV_B,
        label: "B",
        settings: { environmentId: ENV_A, screenerThreadId: null, spendGuidelinesPath: null },
        connected: true,
      },
      {
        environmentId: ENV_C,
        label: "C",
        settings: { environmentId: null, screenerThreadId: null, spendGuidelinesPath: null },
        connected: true,
      },
    ]);
    expect(ids).toEqual([ENV_A, ENV_C]);

    const pointingOffline = connectedMailboxEnvironmentIds([
      {
        environmentId: ENV_A,
        label: "A",
        settings: { environmentId: null, screenerThreadId: null, spendGuidelinesPath: null },
        connected: false,
      },
      {
        environmentId: ENV_B,
        label: "B",
        settings: { environmentId: ENV_A, screenerThreadId: null, spendGuidelinesPath: null },
        connected: true,
      },
    ]);
    expect(pointingOffline).toEqual([]);
  });
});

describe("validation helpers", () => {
  it("validates APNs tokens, bundle ids, and device names", () => {
    expect(isValidApnsDeviceToken("a1b2c3d4")).toBe(true);
    expect(isValidApnsDeviceToken("abc")).toBe(false);
    expect(isValidApnsDeviceToken("zzzz")).toBe(false);
    expect(isValidMailBundleId("com.example.app")).toBe(true);
    expect(isValidMailBundleId("notabundle")).toBe(false);
    expect(normalizeMailDeviceName("  ")).toBe("iPhone");
    expect(normalizeMailDeviceName(" Work Phone ")).toBe("Work Phone");
  });
});

describe("decideMailDeviceSyncAction", () => {
  it("registers initially and stays quiet when server and saved record match", () => {
    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: notificationsWith([]),
        saved: null,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "initial" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: notificationsWith([
          { id: DEVICE_ID, name: DESIRED.name, kind: "iphone", enabled: true, hasToken: true },
        ]),
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "noop" });
  });

  it("re-registers when token, session, entitlement, or freshness changes while respecting off on server", () => {
    const listedOff = notificationsWith([
      { id: DEVICE_ID, name: DESIRED.name, kind: "iphone", enabled: false, hasToken: true },
    ]);

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: listedOff,
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: listedOff,
        saved: savedRecord(),
        desired: { ...DESIRED, token: "11223344" },
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "updated" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-2",
        notifications: listedOff,
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "updated" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: listedOff,
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + MAIL_DEVICE_REFRESH_INTERVAL_MS,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "updated" });
  });

  it("does not re-register the same cleared token and only re-registers when a new token arrives", () => {
    const missingToken = notificationsWith([
      { id: DEVICE_ID, name: DESIRED.name, kind: "iphone", enabled: true, hasToken: false },
    ]);

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: missingToken,
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: missingToken,
        saved: null,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "missing-token" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: missingToken,
        saved: null,
        desired: DESIRED,
        lastSentForMissingToken: DESIRED.token,
        now: BASE_TIME + 2_000,
        force: false,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: missingToken,
        saved: savedRecord(),
        desired: { ...DESIRED, token: "55667788" },
        lastSentForMissingToken: DESIRED.token,
        now: BASE_TIME + 2_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "missing-token" });
  });

  it("re-registers when the phone row is missing with growing backoff from 1 minute up to 1 hour", () => {
    expect(missingRowBackoffMs(0)).toBe(0);
    expect(missingRowBackoffMs(1)).toBe(MISSING_ROW_BACKOFF_INITIAL_MS);
    expect(missingRowBackoffMs(2)).toBe(2 * MISSING_ROW_BACKOFF_INITIAL_MS);
    expect(missingRowBackoffMs(3)).toBe(4 * MISSING_ROW_BACKOFF_INITIAL_MS);
    expect(missingRowBackoffMs(10)).toBe(MISSING_ROW_BACKOFF_MAX_MS);

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: notificationsWith([]),
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        missingSameTokenRetryAt: BASE_TIME + MISSING_ROW_BACKOFF_INITIAL_MS,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "wait", retryAt: BASE_TIME + MISSING_ROW_BACKOFF_INITIAL_MS });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        notifications: notificationsWith([]),
        saved: savedRecord(),
        desired: DESIRED,
        lastSentForMissingToken: null,
        missingSameTokenRetryAt: BASE_TIME + MISSING_ROW_BACKOFF_INITIAL_MS,
        now: BASE_TIME + MISSING_ROW_BACKOFF_INITIAL_MS,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "missing" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-2",
        notifications: notificationsWith([]),
        saved: savedRecord(),
        desired: { ...DESIRED, token: "11223344" },
        lastSentForMissingToken: null,
        missingSameTokenRetryAt: BASE_TIME + MISSING_ROW_BACKOFF_INITIAL_MS,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "missing" });
  });
});

describe("resolveMailNotificationsSwitchState", () => {
  it("reflects server device state, toggles on server when permitted, and handles mixed or missing mailboxes", () => {
    expect(
      resolveMailNotificationsSwitchState({
        notificationStatus: "enabled",
        targets: [{ environmentId: ENV_A, enabled: false, canToggle: true }],
        syncing: false,
        updating: false,
      }),
    ).toEqual({
      value: false,
      disabled: false,
      actionOnToggleOn: "enable-server",
      actionOnToggleOff: "disable-server",
      toggleEnvironmentIds: [ENV_A],
    });

    expect(
      resolveMailNotificationsSwitchState({
        notificationStatus: "enabled",
        targets: [{ environmentId: ENV_A, enabled: true, canToggle: true }],
        syncing: false,
        updating: false,
      }),
    ).toEqual({
      value: true,
      disabled: false,
      actionOnToggleOn: "enable-server",
      actionOnToggleOff: "disable-server",
      toggleEnvironmentIds: [ENV_A],
    });

    expect(
      resolveMailNotificationsSwitchState({
        notificationStatus: "enabled",
        targets: [
          { environmentId: ENV_A, enabled: true, canToggle: true },
          { environmentId: ENV_B, enabled: false, canToggle: true },
        ],
        syncing: false,
        updating: false,
      }),
    ).toEqual({
      value: null,
      disabled: false,
      actionOnToggleOn: "enable-server",
      actionOnToggleOff: "disable-server",
      toggleEnvironmentIds: [ENV_A, ENV_B],
    });

    expect(
      resolveMailNotificationsSwitchState({
        notificationStatus: "enabled",
        targets: [{ environmentId: ENV_A, enabled: false, canToggle: false }],
        syncing: false,
        updating: false,
      }),
    ).toEqual({
      value: false,
      disabled: true,
      actionOnToggleOn: "noop",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: [],
    });

    expect(
      resolveMailNotificationsSwitchState({
        notificationStatus: "enabled",
        targets: [],
        syncing: false,
        updating: false,
      }),
    ).toEqual({
      value: false,
      disabled: true,
      actionOnToggleOn: "noop",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: [],
    });

    expect(
      resolveMailNotificationsSwitchState({
        notificationStatus: "disabled",
        targets: [{ environmentId: ENV_A, enabled: false, canToggle: true }],
        syncing: false,
        updating: false,
      }),
    ).toEqual({
      value: false,
      disabled: false,
      actionOnToggleOn: "request-permission",
      actionOnToggleOff: "noop",
      toggleEnvironmentIds: [ENV_A],
    });
  });
});
