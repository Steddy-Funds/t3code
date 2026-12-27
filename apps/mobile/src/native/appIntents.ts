import { requireOptionalNativeModule, type EventSubscription } from "expo";

interface AppIntentsModule {
  consumeLaunchHref(): string | null;
  addListener(
    event: "onLaunchHref" | "onFireQueueChanged",
    listener: () => void,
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

export function addFireQueueChangedListener(listener: () => void): () => void {
  if (native === null) return () => {};
  const subscription = native.addListener("onFireQueueChanged", listener);
  return () => subscription.remove();
}
