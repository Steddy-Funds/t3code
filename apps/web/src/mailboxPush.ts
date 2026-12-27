import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type MailPushSubscription,
  type MailPushUnsubscribeInput,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

import { connectionAtomRuntime } from "./connection/runtime";

/** @public */
export const mailboxPushKeyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:push-key",
  tag: WS_METHODS.mailboxPushKey,
});

/** @public */
export const mailboxPushSubscribeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:push-subscribe",
  tag: WS_METHODS.mailboxPushSubscribe,
});

/** @public */
export const mailboxPushUnsubscribeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:push-unsubscribe",
  tag: WS_METHODS.mailboxPushUnsubscribe,
});

export interface MailPushBrowserSubscription {
  readonly endpoint: string;
  readonly options?: {
    readonly applicationServerKey?: ArrayBuffer | ArrayBufferView | null;
  };
  readonly getKey: (name: "p256dh" | "auth") => ArrayBuffer | null;
  readonly unsubscribe: () => Promise<boolean>;
}

export interface MailPushManagerLike {
  readonly getSubscription: () => Promise<MailPushBrowserSubscription | null>;
  readonly subscribe: (options: {
    readonly userVisibleOnly: boolean;
    readonly applicationServerKey: BufferSource;
  }) => Promise<MailPushBrowserSubscription>;
}

export interface MailPushEnvironment {
  readonly isSecureContext: boolean;
  readonly protocol: string;
  readonly origin: string;
  readonly userAgent: string;
  readonly platform: string;
  readonly maxTouchPoints: number;
  readonly standalone: boolean;
  readonly isDesktopApp: boolean;
  readonly pushManager: MailPushManagerLike | null;
  readonly notificationPermission: NotificationPermission | null;
  readonly requestNotificationPermission: (() => Promise<NotificationPermission>) | null;
}

export type MailPushUnavailableReason =
  | "no_https"
  | "not_home_screen"
  | "permission_denied"
  | "unsupported";

export type MailPushAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: MailPushUnavailableReason };

export type MailPushSubscribeOutcome =
  | { readonly status: "subscribed"; readonly endpoint: string }
  | { readonly status: "unavailable"; readonly reason: MailPushUnavailableReason }
  | { readonly status: "dismissed" };

export type MailPushSyncOutcome =
  | { readonly status: "synced"; readonly endpoint: string; readonly publicKey: string }
  | { readonly status: "none" }
  | { readonly status: "mismatch"; readonly publicKey: string }
  | { readonly status: "unavailable"; readonly reason: MailPushUnavailableReason };

export interface MailAppBadgeNavigator {
  readonly setAppBadge?: (contents?: number) => Promise<void>;
  readonly clearAppBadge?: () => Promise<void>;
}

interface WindowWithDeclarativePush {
  readonly pushManager?: MailPushManagerLike;
  readonly desktopBridge?: unknown;
}

interface NavigatorWithStandalone extends Navigator {
  readonly standalone?: boolean;
}

/** @public */
export function readMailPushEnvironment(): MailPushEnvironment {
  if (typeof window === "undefined") {
    return {
      isSecureContext: false,
      protocol: "",
      origin: "",
      userAgent: "",
      platform: "",
      maxTouchPoints: 0,
      standalone: false,
      isDesktopApp: false,
      pushManager: null,
      notificationPermission: null,
      requestNotificationPermission: null,
    };
  }
  const win = window as Window & WindowWithDeclarativePush;
  const nav = window.navigator as NavigatorWithStandalone;
  const pushManager =
    win.pushManager !== undefined &&
    typeof win.pushManager.getSubscription === "function" &&
    typeof win.pushManager.subscribe === "function"
      ? win.pushManager
      : null;
  const hasNotification = typeof Notification !== "undefined";
  const standalone =
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches) ||
    nav.standalone === true;
  return {
    isSecureContext: window.isSecureContext === true,
    protocol: window.location.protocol,
    origin: window.location.origin,
    userAgent: nav.userAgent ?? "",
    platform: nav.platform ?? "",
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    standalone,
    isDesktopApp: win.desktopBridge !== undefined,
    pushManager,
    notificationPermission: hasNotification ? Notification.permission : null,
    requestNotificationPermission:
      hasNotification && typeof Notification.requestPermission === "function"
        ? () => Notification.requestPermission()
        : null,
  };
}

function isIosDevice(
  env: Pick<MailPushEnvironment, "userAgent" | "platform" | "maxTouchPoints">,
): boolean {
  return (
    /iPhone|iPad|iPod/i.test(env.userAgent) ||
    (env.platform === "MacIntel" && env.maxTouchPoints > 1)
  );
}

/** @public */
export function getMailPushAvailability(
  env: MailPushEnvironment = readMailPushEnvironment(),
): MailPushAvailability {
  if (env.isDesktopApp) {
    return { available: false, reason: "unsupported" };
  }
  if (!env.isSecureContext || env.protocol !== "https:") {
    return { available: false, reason: "no_https" };
  }
  if (isIosDevice(env) && !env.standalone) {
    return { available: false, reason: "not_home_screen" };
  }
  if (env.pushManager === null || env.notificationPermission === null) {
    return { available: false, reason: "unsupported" };
  }
  if (env.notificationPermission === "denied") {
    return { available: false, reason: "permission_denied" };
  }
  return { available: true };
}

export function canShowMailPushSetting(env?: MailPushEnvironment): boolean {
  if (env === undefined && typeof window === "undefined") return false;
  const availability = getMailPushAvailability(env);
  return availability.available || availability.reason !== "unsupported";
}

/** @public */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const decoded = atob(padded);
  const buffer = new ArrayBuffer(decoded.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < decoded.length; i += 1) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return bytes;
}

/** @public */
export function bytesToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function sameApplicationServerKey(
  existing: ArrayBuffer | ArrayBufferView | null | undefined,
  expected: Uint8Array,
): boolean {
  if (existing === null || existing === undefined) return false;
  const existingBytes =
    existing instanceof ArrayBuffer
      ? new Uint8Array(existing)
      : new Uint8Array(existing.buffer, existing.byteOffset, existing.byteLength);
  if (existingBytes.byteLength !== expected.byteLength) return false;
  for (let i = 0; i < expected.byteLength; i += 1) {
    if (existingBytes[i] !== expected[i]) return false;
  }
  return true;
}

function detectDeviceLabel(
  env: Pick<MailPushEnvironment, "userAgent" | "platform" | "maxTouchPoints">,
): string | undefined {
  if (/iPhone/i.test(env.userAgent)) return "iPhone";
  if (/iPad/i.test(env.userAgent) || (env.platform === "MacIntel" && env.maxTouchPoints > 1)) {
    return "iPad";
  }
  if (/Android/i.test(env.userAgent)) return "Android";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- device label stored on the server
  if (/Macintosh|Mac OS/i.test(env.userAgent)) return "Mac";
  if (/Windows/i.test(env.userAgent)) return "Windows";
  if (/Linux/i.test(env.userAgent)) return "Linux";
  return undefined;
}

function buildPushSubscriptionPayload(
  subscription: MailPushBrowserSubscription,
  env: MailPushEnvironment,
): MailPushSubscription | null {
  const p256dh = subscription.getKey("p256dh");
  const auth = subscription.getKey("auth");
  if (p256dh === null || auth === null) return null;
  const label = detectDeviceLabel(env);
  return {
    endpoint: subscription.endpoint,
    origin: env.origin,
    keys: {
      p256dh: bytesToBase64Url(p256dh),
      auth: Redacted.make(bytesToBase64Url(auth)),
    },
    ...(label === undefined ? {} : { label }),
  };
}

/** @public */
export async function getMailPushSubscription(
  env: MailPushEnvironment = readMailPushEnvironment(),
): Promise<MailPushBrowserSubscription | null> {
  if (env.pushManager === null) return null;
  try {
    return await env.pushManager.getSubscription();
  } catch {
    return null;
  }
}

/** @public */
export async function syncExistingMailPushSubscription(input: {
  readonly getPublicKey: () => Promise<string>;
  readonly register: (subscription: MailPushSubscription) => Promise<void>;
  readonly env?: MailPushEnvironment;
}): Promise<MailPushSyncOutcome> {
  const env = input.env ?? readMailPushEnvironment();
  const availability = getMailPushAvailability(env);
  if (!availability.available) {
    return { status: "unavailable", reason: availability.reason };
  }
  const existing = await getMailPushSubscription(env);
  if (existing === null) {
    return { status: "none" };
  }
  const publicKey = await input.getPublicKey();
  const expectedKey = base64UrlToBytes(publicKey);
  if (!sameApplicationServerKey(existing.options?.applicationServerKey, expectedKey)) {
    return { status: "mismatch", publicKey };
  }
  const payload = buildPushSubscriptionPayload(existing, env);
  if (payload === null) {
    return { status: "mismatch", publicKey };
  }
  await input.register(payload);
  return { status: "synced", endpoint: existing.endpoint, publicKey };
}

/** @public */
export function syncMailAppBadge(
  openCount: number,
  options?: {
    readonly navigator?: MailAppBadgeNavigator;
    readonly isDesktopApp?: boolean;
  },
): Promise<void> | null {
  const isDesktopApp =
    options?.isDesktopApp ??
    (typeof window !== "undefined" &&
      (window as Window & WindowWithDeclarativePush).desktopBridge !== undefined);
  if (isDesktopApp) return null;
  const nav =
    options?.navigator ??
    (typeof navigator !== "undefined" ? (navigator as MailAppBadgeNavigator) : undefined);
  if (nav === undefined) return null;
  const count = Math.max(0, Math.trunc(openCount));
  if (count > 0) {
    if (typeof nav.setAppBadge !== "function") return null;
    return Promise.resolve(nav.setAppBadge(count)).catch(() => undefined);
  }
  if (typeof nav.clearAppBadge === "function") {
    return Promise.resolve(nav.clearAppBadge()).catch(() => undefined);
  }
  if (typeof nav.setAppBadge === "function") {
    return Promise.resolve(nav.setAppBadge(0)).catch(() => undefined);
  }
  return null;
}

/** @public */
export async function subscribeMailPush(input: {
  readonly getPublicKey: () => Promise<string>;
  readonly register: (subscription: MailPushSubscription) => Promise<void>;
  readonly env?: MailPushEnvironment;
}): Promise<MailPushSubscribeOutcome> {
  const env = input.env ?? readMailPushEnvironment();
  const availability = getMailPushAvailability(env);
  if (!availability.available) {
    return { status: "unavailable", reason: availability.reason };
  }
  const pushManager = env.pushManager;
  if (pushManager === null) {
    return { status: "unavailable", reason: "unsupported" };
  }
  if (env.notificationPermission !== "granted") {
    if (env.requestNotificationPermission === null) {
      return { status: "unavailable", reason: "unsupported" };
    }
    const permission = await env.requestNotificationPermission();
    if (permission === "denied") {
      return { status: "unavailable", reason: "permission_denied" };
    }
    if (permission !== "granted") {
      return { status: "dismissed" };
    }
  }
  const publicKey = await input.getPublicKey();
  const applicationServerKey = base64UrlToBytes(publicKey);
  let subscription = await pushManager.getSubscription();
  let createdNew = false;
  if (
    subscription !== null &&
    !sameApplicationServerKey(subscription.options?.applicationServerKey, applicationServerKey)
  ) {
    await subscription.unsubscribe();
    subscription = null;
  }
  if (subscription === null) {
    subscription = await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
    createdNew = true;
  }
  const payload = buildPushSubscriptionPayload(subscription, env);
  if (payload === null) {
    if (createdNew) {
      await subscription.unsubscribe().catch(() => undefined);
    }
    throw new Error("The browser did not provide push encryption keys.");
  }
  try {
    await input.register(payload);
  } catch (error) {
    if (createdNew) {
      await subscription.unsubscribe().catch(() => undefined);
    }
    throw error;
  }
  return { status: "subscribed", endpoint: subscription.endpoint };
}

/** @public */
export async function unsubscribeMailPush(input: {
  readonly unregister: (input: MailPushUnsubscribeInput) => Promise<void>;
  readonly env?: MailPushEnvironment;
}): Promise<{ readonly unsubscribed: boolean }> {
  const env = input.env ?? readMailPushEnvironment();
  if (env.pushManager === null) {
    return { unsubscribed: false };
  }
  const existing = await env.pushManager.getSubscription();
  if (existing === null) {
    return { unsubscribed: false };
  }
  await input.unregister({ endpoint: existing.endpoint });
  await existing.unsubscribe();
  return { unsubscribed: true };
}
