import { AppState } from "react-native";

import { addLaunchHrefListener, consumeLaunchHref } from "../../native/appIntents";
import { openFireVoiceRecorder } from "../fire-and-forget/fireAndForgetRuntime";
import { launchInboxDestination } from "./launchInboxModel";

/**
 * App-lifetime: opens what an App Shortcut (Action Button, Siri, Spotlight) asked for. It checks at
 * install for a cold launch, on the native event while running, and on foreground as a backstop.
 */
export function installLaunchInbox(): () => void {
  const drain = () => {
    const destination = launchInboxDestination(consumeLaunchHref());
    if (destination?.kind === "fire-voice") {
      openFireVoiceRecorder();
    }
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
