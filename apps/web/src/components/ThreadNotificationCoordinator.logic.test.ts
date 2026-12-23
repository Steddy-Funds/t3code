import type { PinTagAlert } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadAlertPresentation,
  type ThreadAlertPresentation,
} from "./ThreadNotificationCoordinator.logic";

describe("resolveThreadAlertPresentation", () => {
  type Mode = ClientSettings["notificationMode"];
  const alerts: ReadonlyArray<PinTagAlert> = ["quiet", "normal", "urgent"];
  const modes: ReadonlyArray<Mode> = ["off", "notifications", "sound", "notifications-and-sound"];
  const flags = [false, true] as const;

  type Row = {
    readonly alert: PinTagAlert;
    readonly foreground: boolean;
    readonly threadOpen: boolean;
    readonly inAppNotificationsEnabled: boolean;
    readonly notificationMode: Mode;
  };

  // Written out longhand on purpose: it must not share logic with the code under test.
  function expectedPresentation(row: Row): ThreadAlertPresentation {
    if (row.alert === "quiet") return { sound: false, toast: "none", desktop: "none" };
    const modeHasSound =
      row.notificationMode === "sound" || row.notificationMode === "notifications-and-sound";
    const modeHasDesktop =
      row.notificationMode === "notifications" ||
      row.notificationMode === "notifications-and-sound";
    const showsToast = row.inAppNotificationsEnabled && row.foreground && !row.threadOpen;
    const showsDesktop = !showsToast && !row.foreground && modeHasDesktop;
    const urgent = row.alert === "urgent";
    return {
      sound: modeHasSound,
      toast: showsToast ? (urgent ? "sticky" : "timed") : "none",
      desktop: showsDesktop ? (urgent ? "sticky" : "transient") : "none",
    };
  }

  const rows: Row[] = alerts.flatMap((alert) =>
    flags.flatMap((foreground) =>
      flags.flatMap((threadOpen) =>
        flags.flatMap((inAppNotificationsEnabled) =>
          modes.map((notificationMode) => ({
            alert,
            foreground,
            threadOpen,
            inAppNotificationsEnabled,
            notificationMode,
          })),
        ),
      ),
    ),
  );

  it("covers the full cross product of 96 rows", () => {
    expect(rows).toHaveLength(96);
  });

  it.each(rows)("resolves %o as the oracle says", (row) => {
    expect(resolveThreadAlertPresentation(row)).toEqual(expectedPresentation(row));
  });

  it("never gives sound or a desktop notification in off mode, at any alert level", () => {
    for (const row of rows.filter((candidate) => candidate.notificationMode === "off")) {
      const presentation = resolveThreadAlertPresentation(row);
      expect(presentation.sound).toBe(false);
      expect(presentation.desktop).toBe("none");
    }
  });

  it("gives a quiet alert nothing at all, whatever the other inputs", () => {
    for (const row of rows.filter((candidate) => candidate.alert === "quiet")) {
      expect(resolveThreadAlertPresentation(row)).toEqual({
        sound: false,
        toast: "none",
        desktop: "none",
      });
    }
  });

  it("plays sound only, with no desktop notification, in sound-only mode in the background", () => {
    expect(
      resolveThreadAlertPresentation({
        alert: "normal",
        foreground: false,
        threadOpen: false,
        inAppNotificationsEnabled: true,
        notificationMode: "sound",
      }),
    ).toEqual({ sound: true, toast: "none", desktop: "none" });
  });

  it("shows a desktop notification without sound in desktop-only mode in the background", () => {
    expect(
      resolveThreadAlertPresentation({
        alert: "normal",
        foreground: false,
        threadOpen: false,
        inAppNotificationsEnabled: true,
        notificationMode: "notifications",
      }),
    ).toEqual({ sound: false, toast: "none", desktop: "transient" });
  });

  it("still toasts without sound in off mode with in-app on, in the foreground on another thread", () => {
    expect(
      resolveThreadAlertPresentation({
        alert: "normal",
        foreground: true,
        threadOpen: false,
        inAppNotificationsEnabled: true,
        notificationMode: "off",
      }),
    ).toEqual({ sound: false, toast: "timed", desktop: "none" });
  });

  it("plays sound only for an urgent alert on the open thread in the foreground", () => {
    expect(
      resolveThreadAlertPresentation({
        alert: "urgent",
        foreground: true,
        threadOpen: true,
        inAppNotificationsEnabled: true,
        notificationMode: "notifications-and-sound",
      }),
    ).toEqual({ sound: true, toast: "none", desktop: "none" });
  });

  it("plays sound and a sticky desktop notification for an urgent alert in the background", () => {
    expect(
      resolveThreadAlertPresentation({
        alert: "urgent",
        foreground: false,
        threadOpen: false,
        inAppNotificationsEnabled: true,
        notificationMode: "notifications-and-sound",
      }),
    ).toEqual({ sound: true, toast: "none", desktop: "sticky" });
  });

  it("shows a sticky toast for an urgent alert in the foreground on another thread", () => {
    expect(
      resolveThreadAlertPresentation({
        alert: "urgent",
        foreground: true,
        threadOpen: false,
        inAppNotificationsEnabled: true,
        notificationMode: "notifications-and-sound",
      }),
    ).toEqual({ sound: true, toast: "sticky", desktop: "none" });
  });
});
