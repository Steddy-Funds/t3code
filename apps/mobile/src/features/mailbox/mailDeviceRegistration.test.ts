import { EnvironmentId, type MailNotifications } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MailboxDeviceRegistrationRecord } from "../../persistence/mobile-storage";
import {
  connectedMailboxEnvironmentIds,
  decideMailDeviceSyncAction,
  isValidApnsDeviceToken,
  isValidMailBundleId,
  MAIL_DEVICE_EXPIRY_MS,
  MAIL_DEVICE_REFRESH_INTERVAL_MS,
  mailDeviceRegistrationSupport,
  normalizeMailDeviceName,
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
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: null,
        wasListedInMemory: null,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: notificationsWith([
          { id: DEVICE_ID, name: DESIRED.name, kind: "iphone", enabled: true, hasToken: true },
        ]),
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: listedOff,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: listedOff,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: listedOff,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: listedOff,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + MAIL_DEVICE_REFRESH_INTERVAL_MS,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "updated" });
  });

  it("re-registers once when the mailbox cleared the token without looping on the same token", () => {
    const missingToken = notificationsWith([
      { id: DEVICE_ID, name: DESIRED.name, kind: "iphone", enabled: true, hasToken: false },
    ]);

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        isRelayConnection: true,
        notifications: missingToken,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: missingToken,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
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
        isRelayConnection: true,
        notifications: missingToken,
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
        desired: { ...DESIRED, token: "55667788" },
        lastSentForMissingToken: DESIRED.token,
        now: BASE_TIME + 2_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "missing-token" });
  });

  it("respects removal on the server both live and while closed, and only re-registers when forced", () => {
    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: savedRecord(),
        wasListedInMemory: true,
        awaitingServerListing: false,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "mark-removed" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-2",
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: savedRecord(),
        wasListedInMemory: null,
        awaitingServerListing: false,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 2 * 60 * 60 * 1_000,
        force: false,
      }),
    ).toEqual({ kind: "mark-removed" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-3",
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: savedRecord({ removed: true }),
        wasListedInMemory: false,
        awaitingServerListing: false,
        desired: { ...DESIRED, token: "99887766" },
        lastSentForMissingToken: null,
        now: BASE_TIME + 5_000,
        force: false,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-3",
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: savedRecord({ removed: true }),
        wasListedInMemory: false,
        awaitingServerListing: false,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 5_000,
        force: true,
      }),
    ).toEqual({ kind: "register", reason: "forced" });
  });

  it("recovers after a non-relay new sign-in or 60-day expiry and ignores stale snapshots while awaiting listing", () => {
    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: savedRecord(),
        wasListedInMemory: null,
        awaitingServerListing: true,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 100,
        force: false,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-new",
        isRelayConnection: false,
        notifications: notificationsWith([]),
        saved: savedRecord({ sessionId: "session-old", removed: true }),
        wasListedInMemory: null,
        awaitingServerListing: false,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + 1_000,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "new-session" });

    expect(
      decideMailDeviceSyncAction({
        deviceId: DEVICE_ID,
        sessionId: "session-1",
        isRelayConnection: true,
        notifications: notificationsWith([]),
        saved: savedRecord(),
        wasListedInMemory: null,
        awaitingServerListing: false,
        desired: DESIRED,
        lastSentForMissingToken: null,
        now: BASE_TIME + MAIL_DEVICE_EXPIRY_MS,
        force: false,
      }),
    ).toEqual({ kind: "register", reason: "expired" });
  });
});
