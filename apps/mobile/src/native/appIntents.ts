import { requireOptionalNativeModule, type EventSubscription } from "expo";

export type FireBackgroundOutcome = "sent" | "queued" | "failed" | "cancelled";

export interface FireQueueChangedEvent {
  readonly itemId?: string;
}

interface AppIntentsModule {
  consumeLaunchHref(): string | null;
  notifyFireItemSettled?: (itemId: string, outcome: FireBackgroundOutcome) => void;
  addListener(event: "onLaunchHref", listener: () => void): EventSubscription;
  addListener(
    event: "onFireQueueChanged",
    listener: (event?: FireQueueChangedEvent) => void,
  ): EventSubscription;
}

// iOS only; App Shortcuts (Siri, Action Button, Spotlight) deliver launch paths and queued items.
const native = requireOptionalNativeModule<AppIntentsModule>("T3AppIntents");

/** The app path an App Shortcut left, once. Null when there is none or it went stale. */
export function consumeLaunchHref(): string | null {
  return native?.consumeLaunchHref() ?? null;
}

export function addLaunchHrefListener(listener: () => void): () => void {
  if (native === null) return () => {};
  const subscription = native.addListener("onLaunchHref", listener);
  return () => subscription.remove();
}

export function addFireQueueChangedListener(
  listener: (event?: FireQueueChangedEvent) => void,
): () => void {
  if (native === null) return () => {};
  const subscription = native.addListener("onFireQueueChanged", listener);
  return () => subscription.remove();
}

export function notifyFireItemSettled(itemId: string, outcome: FireBackgroundOutcome): void {
  native?.notifyFireItemSettled?.(itemId, outcome);
}
