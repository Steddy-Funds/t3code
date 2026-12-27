import { expect, it } from "vite-plus/test";
import { DEFAULT_CLIENT_SETTINGS, type DesktopSnapShotState } from "@t3tools/contracts";
import { needsScreenshotSetup, needsWaylandShortcut } from "./SnapShotSettings.logic";

const state: DesktopSnapShotState = {
  mode: "direct",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: false,
  shortcutMessage: null,
  message: null,
};

it("offers screenshot permission independently of global shortcut registration", () => {
  const ready = { ...state, macPermissions: { screenRecording: true, accessibility: true } };
  expect(needsScreenshotSetup(ready, true)).toBe(false);
  expect(needsScreenshotSetup({ ...state, windows: true }, true)).toBe(false);
  const limited = {
    ...state,
    shortcutRegistered: true,
    macPermissions: { screenRecording: true, accessibility: false },
  };
  expect(needsScreenshotSetup(limited, true)).toBe(true);
  expect(needsScreenshotSetup(limited, false)).toBe(false);
  expect(
    needsScreenshotSetup(
      {
        ...limited,
        macPermissions: { screenRecording: false, accessibility: false },
      },
      false,
    ),
  ).toBe(true);
});

it("offers an outside shortcut for a Wayland Shift pair independently of capture setup", () => {
  const wayland = { ...state, mode: "portal" as const, linuxBackend: "gnome-extension" as const };
  expect(needsWaylandShortcut(wayland)).toBe(true);
  expect(needsWaylandShortcut({ ...wayland, shortcutRegistered: true })).toBe(false);
  expect(needsWaylandShortcut({ ...wayland, shortcutVerified: true })).toBe(false);
  expect(needsWaylandShortcut(state)).toBe(false);
});
