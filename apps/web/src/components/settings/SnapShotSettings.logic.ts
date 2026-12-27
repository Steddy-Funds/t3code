import { isModifierPairShortcut, type DesktopSnapShotState } from "@t3tools/contracts";
import {
  captureSetupAccessReady,
  captureSetupMacPermissionsReady,
} from "./SnapShotSetupDialog.logic";

export function needsScreenshotSetup(
  state: DesktopSnapShotState,
  includeAccessibility: boolean,
): boolean {
  if (state.macPermissions) return !captureSetupMacPermissionsReady(state, includeAccessibility);
  return state.mode === "portal" && !captureSetupAccessReady(state);
}

export function needsWaylandShortcut(state: DesktopSnapShotState): boolean {
  if (state.mode !== "portal" || state.shortcutVerified) return false;
  if (state.linuxBackend === "hyprland" || state.linuxBackend === "niri")
    return !state.shortcutLabel;
  return isModifierPairShortcut(state.shortcut) && !state.shortcutRegistered;
}

export function createRecordingRequestTracker() {
  let currentRequest: symbol | null = null;

  return {
    tryBegin() {
      if (currentRequest) return null;
      currentRequest = Symbol();
      return currentRequest;
    },
    isActive() {
      return currentRequest !== null;
    },
    clear() {
      currentRequest = null;
    },
    owns(request: symbol) {
      return currentRequest === request;
    },
  };
}
