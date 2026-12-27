import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

type PushTokenListener = (token: string) => void;

const listeners = new Set<PushTokenListener>();
let pushTokenSubscription: { remove: () => void } | null = null;
let lastNativePushToken: string | null = null;
let nativePushTokenRotations = 0;
let inFlightLookup: Promise<string | null> | null = null;

function normalizePlatformToken(
  token: { readonly type?: unknown; readonly data?: unknown } | null,
) {
  return token?.type === Platform.OS &&
    typeof token.data === "string" &&
    token.data.trim().length > 0
    ? token.data.trim()
    : null;
}

export function observeNativePushToken(token: string): void {
  const trimmed = token.trim();
  if (trimmed.length === 0) return;
  lastNativePushToken = trimmed;
  nativePushTokenRotations += 1;
}

export function getCachedNativePushToken(): string | null {
  return lastNativePushToken;
}

export function subscribeNativePushToken(listener: PushTokenListener): () => void {
  listeners.add(listener);
  if (pushTokenSubscription === null && (Platform.OS === "ios" || Platform.OS === "android")) {
    pushTokenSubscription = Notifications.addPushTokenListener((token) => {
      const normalized = normalizePlatformToken(token);
      if (normalized === null || normalized === lastNativePushToken) return;
      observeNativePushToken(normalized);
      for (const subscriber of Array.from(listeners)) subscriber(normalized);
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && pushTokenSubscription !== null) {
      pushTokenSubscription.remove();
      pushTokenSubscription = null;
    }
  };
}

export async function readNativePushToken(): Promise<string | null> {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  if (inFlightLookup !== null) return inFlightLookup;
  const rotationsBeforeLookup = nativePushTokenRotations;
  const lookup = Notifications.getDevicePushTokenAsync()
    .then((token) => {
      const normalized = normalizePlatformToken(token);
      if (normalized !== null && rotationsBeforeLookup === nativePushTokenRotations) {
        lastNativePushToken = normalized;
      }
      return lastNativePushToken;
    })
    .finally(() => {
      if (inFlightLookup === lookup) inFlightLookup = null;
    });
  inFlightLookup = lookup;
  return lookup;
}

export function resetDevicePushTokenForTest(): void {
  listeners.clear();
  pushTokenSubscription?.remove();
  pushTokenSubscription = null;
  lastNativePushToken = null;
  nativePushTokenRotations = 0;
  inFlightLookup = null;
}
