import { AppState } from "react-native";

import { addLaunchHrefListener, consumeLaunchHref } from "../../native/appIntents";
import { openFireVoiceRecorder } from "../fire-and-forget/fireAndForgetRuntime";
import { launchInboxDestination } from "./launchInboxModel";

/**
 * App-lifetime: opens what an App Shortcut (Action Button, Siri, Spotlight) asked for. It checks at
 * install for a cold launch, on the native event while running, and on foreground as a backstop.
 * `navigate` must queue until navigation is ready.
 */
export function installLaunchInbox(navigate: (href: string) => void): () => void {
  const drain = () => {
    const destination = launchInboxDestination(consumeLaunchHref());
    if (destination === null) return;
    if (destination.kind === "fire-voice") {
      openFireVoiceRecorder();
      return;
    }
    navigate(destination.href);
  };
  drain();
  const removeListener = addLaunchHrefListener(drain);
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") drain();
  });
  return () => {
    removeListener();
    appState.remove();
  };
}
