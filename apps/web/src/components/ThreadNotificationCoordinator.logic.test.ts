import type { PinTagAlert, PinTagRemind, PinTagSound } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPinReminder,
  createThreadNotificationGate,
  isSnoozedForNotification,
  PIN_REMIND_INTERVAL_MS,
  pinClassReminds,
  type PinReminderMember,
  RELEASED_COMPLETION_GRACE_MS,
  resolveThreadAlertPresentation,
  resolveThreadAlertSound,
  type ThreadAlertPresentation,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";

const working: ThreadNotificationObservation = {
  attention: null,
  requestId: null,
  settled: false,
  completedAt: null,
  backgroundWake: false,
};
const completed = (at: number): ThreadNotificationObservation => ({
  attention: null,
  requestId: null,
  settled: true,
  completedAt: at,
  backgroundWake: false,
});
const waking: ThreadNotificationObservation = { ...working, backgroundWake: true };
const woke = (at: number): ThreadNotificationObservation => ({
  ...completed(at),
  backgroundWake: true,
});
const visible = { archived: false, quiet: false, snoozed: false };
const snoozed = { ...visible, snoozed: true };

function fakeTimers(): Disposable {
  vi.useFakeTimers();
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

function harness() {
  const notify = vi.fn();
  const gate = createThreadNotificationGate<string>(notify);
  let prior: ThreadNotificationObservation | undefined;
  const observe = (next: ThreadNotificationObservation, options = visible) => {
    gate.observe("thread", prior, next, options);
    prior = next;
  };
  return { gate, notify, observe };
}

describe("createThreadNotificationGate", () => {
  it("skips a completion seen while snoozed, but still notifies attention", () => {
    const { notify, observe } = harness();
    observe(working);
    observe(completed(1), snoozed);
    observe({ ...completed(1) });
    expect(notify).not.toHaveBeenCalled();
    observe({ ...working, attention: "run-2:approval" }, snoozed);
    expect(notify.mock.calls).toEqual([["thread", "input"]]);
  });

  it("notifies a completion immediately and only once", () => {
    const { notify, observe } = harness();
    observe(working);
    observe(completed(1));
    expect(notify.mock.calls).toEqual([["thread", "completion"]]);
    observe({ ...completed(1) });
    observe(working);
    observe(completed(1));
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("notifies each newer completion immediately", () => {
    const { notify, observe } = harness();
    observe(working);
    observe(completed(1));
    observe(working);
    observe(completed(2));
    expect(notify.mock.calls).toEqual([
      ["thread", "completion"],
      ["thread", "completion"],
    ]);
    observe(completed(1));
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("notifies each attention once per stretch and still notifies the subsequent completion", () => {
    const { notify, observe } = harness();
    observe(working);
    const attention = { ...working, attention: "run-1:approval:a", requestId: "a" };
    observe(attention);
    expect(notify.mock.calls).toEqual([["thread", "input"]]);
    observe({ ...attention });
    expect(notify).toHaveBeenCalledTimes(1);
    observe({ ...attention, attention: "run-1:approval:b", requestId: "b" });
    observe(attention);
    expect(notify).toHaveBeenCalledTimes(2);
    observe(working);
    observe(attention);
    expect(notify).toHaveBeenCalledTimes(3);
    const subagent = { ...attention, attention: "run-1:approval:", requestId: null };
    observe(subagent);
    observe(attention);
    observe(subagent);
    expect(notify).toHaveBeenCalledTimes(5);
    observe(working);
    observe(completed(1));
    expect(notify.mock.calls).toEqual([
      ["thread", "input"],
      ["thread", "input"],
      ["thread", "input"],
      ["thread", "input"],
      ["thread", "input"],
      ["thread", "completion"],
    ]);
  });

  it("does not replay a completion after attention resolves", () => {
    const { notify, observe } = harness();
    observe(working);
    observe(completed(1));
    observe({ ...working, attention: "run-1:limited" });
    observe(completed(1));
    expect(notify.mock.calls).toEqual([
      ["thread", "completion"],
      ["thread", "input"],
    ]);
  });

  it("never notifies existing, archived or stopped completions, including when unarchived", () => {
    const { notify, observe } = harness();
    observe(completed(1));
    observe(working);
    observe(completed(2), { ...visible, quiet: true });
    observe(completed(2));
    observe(working);
    observe(completed(3), { ...visible, archived: true });
    observe(completed(3));
    expect(notify).not.toHaveBeenCalled();
    observe(working);
    observe(completed(4));
    expect(notify.mock.calls).toEqual([["thread", "completion"]]);
  });

  it("forgets handled completions when a thread is removed or the gate is cleared", () => {
    for (const reset of [
      (gate: ReturnType<typeof createThreadNotificationGate<string>>) => gate.retain(new Set()),
      (gate: ReturnType<typeof createThreadNotificationGate<string>>) => gate.clear(),
    ]) {
      const { gate, notify, observe } = harness();
      observe(completed(1));
      reset(gate);
      gate.observe("thread", undefined, working, visible);
      gate.observe("thread", working, completed(1), visible);
      expect(notify.mock.calls).toEqual([["thread", "completion"]]);
    }
  });

  it("waits out the grace before notifying a wake's completion, and a final wake replaces it", () => {
    using _timers = fakeTimers();
    const { notify, observe } = harness();
    observe(working);
    observe(completed(1));
    // Held until the monitor left, or completing after it already had: either way unheld here.
    observe(waking);
    observe(woke(2));
    expect(notify).toHaveBeenCalledTimes(1);
    observe(working);
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify).toHaveBeenCalledTimes(1);
    observe(completed(3));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify.mock.calls).toEqual([
      ["thread", "completion"],
      ["thread", "completion"],
    ]);
  });

  it("notifies a wake's completion once after the grace when no run follows, even across a pause", () => {
    using _timers = fakeTimers();
    const { gate, notify, observe } = harness();
    observe(waking);
    observe(woke(1));
    gate.pause();
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify).not.toHaveBeenCalled();
    observe({ ...woke(1) });
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS - 1);
    observe({ ...woke(1) });
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notify.mock.calls).toEqual([["thread", "completion"]]);
    observe({ ...woke(1) });
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("drops a pending wake completion when the thread is snoozed", () => {
    using _timers = fakeTimers();
    const { notify, observe } = harness();
    observe(waking);
    observe(woke(1));
    observe({ ...woke(1) }, snoozed);
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify).not.toHaveBeenCalled();
  });

  it("drops a pending wake completion when the thread is removed or the gate is cleared", () => {
    using _timers = fakeTimers();
    for (const reset of [
      (gate: ReturnType<typeof createThreadNotificationGate<string>>) => gate.retain(new Set()),
      (gate: ReturnType<typeof createThreadNotificationGate<string>>) => gate.clear(),
    ]) {
      const { gate, notify, observe } = harness();
      observe(waking);
      observe(woke(1));
      reset(gate);
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(notify).not.toHaveBeenCalled();
    }
  });
});

describe("isSnoozedForNotification", () => {
  const snoozedAt = Date.parse("2026-01-01T11:00:00.000Z");
  const wakeAt = Date.parse("2026-01-01T12:00:00.000Z");
  const thread = {
    snoozedAt: new Date(snoozedAt).toISOString(),
    snoozedUntil: new Date(wakeAt).toISOString(),
    hasPendingApprovals: false,
    hasPendingUserInput: false,
  };
  const later = wakeAt + 60_000;

  it.each([
    ["during the snooze, processed after the wake", thread, wakeAt - 1, later, true],
    ["before the snooze, processed after the wake", thread, snoozedAt - 1, later, false],
    ["after the wake", thread, wakeAt + 1, later, false],
    [
      "after an early wake for attention",
      { ...thread, hasPendingApprovals: true },
      wakeAt - 1,
      wakeAt - 1,
      false,
    ],
  ])("a completion %s is suppressed: %s", (_name, shell, completedAt, now, expected) => {
    expect(isSnoozedForNotification(shell, completedAt, now)).toBe(expected);
  });
});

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

describe("resolveThreadAlertSound", () => {
  it("plays nothing for a class with sound none", () => {
    expect(resolveThreadAlertSound("input", "none")).toBeNull();
    expect(resolveThreadAlertSound("completion", "none")).toBeNull();
  });

  it("plays today's sound for the kind when the class sound is default", () => {
    expect(resolveThreadAlertSound("input", "default")).toBe("input");
    expect(resolveThreadAlertSound("completion", "default")).toBe("completion");
  });

  it.each(["chime", "bell", "alarm", "knock"] as const)(
    "plays the class's own %s sound for either kind",
    (sound) => {
      expect(resolveThreadAlertSound("input", sound)).toBe(sound);
      expect(resolveThreadAlertSound("completion", sound)).toBe(sound);
    },
  );
});

describe("pinClassReminds", () => {
  const definition = (
    alert: PinTagAlert,
    sound: PinTagSound,
    remind: PinTagRemind,
  ): Parameters<typeof pinClassReminds>[0] => ({ alert, sound, remind });

  it("reminds a normal or urgent class with a sound and a cadence", () => {
    expect(pinClassReminds(definition("normal", "default", "5m"))).toBe(true);
    expect(pinClassReminds(definition("urgent", "bell", "2m"))).toBe(true);
    expect(pinClassReminds(definition("normal", "chime", "10m"))).toBe(true);
  });

  it("does not remind when remind is off", () => {
    expect(pinClassReminds(definition("urgent", "default", "off"))).toBe(false);
  });

  it("does not remind a quiet class", () => {
    expect(pinClassReminds(definition("quiet", "default", "5m"))).toBe(false);
  });

  it("does not remind a class whose sound is none", () => {
    expect(pinClassReminds(definition("urgent", "none", "5m"))).toBe(false);
  });
});

describe("createPinReminder", () => {
  const T = 1_000_000_000;
  const MIN = 60_000;
  const cls = (
    remind: PinTagRemind,
    sound: PinTagSound = "default",
    alert: PinTagAlert = "normal",
  ) => ({ alert, sound, remind });
  const member = (
    definition: PinReminderMember["definition"],
    options: { owed?: boolean; snoozedUntil?: number | null } = {},
  ): PinReminderMember => ({
    definition,
    owed: options.owed ?? true,
    snoozedUntil: options.snoozedUntil ?? null,
  });

  it("exports the 2, 5 and 10 minute intervals in milliseconds", () => {
    expect(PIN_REMIND_INTERVAL_MS).toEqual({ "2m": 120_000, "5m": 300_000, "10m": 600_000 });
  });

  it("gives one result at the last sound plus 5m for two owed incidents of a 5m class", () => {
    const reminder = createPinReminder({
      now: T + MIN,
      since: T - 10 * MIN,
      lastSoundAt: T,
      members: [member(cls("5m", "bell")), member(cls("5m", "bell"))],
    });
    expect(reminder).toEqual({ wakeAt: T + 5 * MIN, sound: "bell" });
  });

  it("arms an owed incident at load plus 5m and never at load", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [member(cls("5m"))],
    });
    expect(reminder?.wakeAt).toBe(T + 5 * MIN);
    expect(reminder?.wakeAt).not.toBe(T);
  });

  it("never arms for a member of a quiet class", () => {
    expect(
      createPinReminder({
        now: T,
        since: T,
        lastSoundAt: null,
        members: [member(cls("5m", "default", "quiet"))],
      }),
    ).toBeNull();
  });

  it("never arms for a member whose class sound is none", () => {
    expect(
      createPinReminder({
        now: T,
        since: T,
        lastSoundAt: null,
        members: [member(cls("5m", "none", "urgent"))],
      }),
    ).toBeNull();
  });

  it("never arms for a member whose class remind is off", () => {
    expect(
      createPinReminder({
        now: T,
        since: T,
        lastSoundAt: null,
        members: [member(cls("off", "default", "urgent"))],
      }),
    ).toBeNull();
  });

  it("lets a non-reminding owed member neither arm nor shorten the clock of a reminding one", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [
        member(cls("2m", "none")),
        member(cls("2m", "default", "quiet")),
        member(cls("10m", "knock")),
      ],
    });
    expect(reminder).toEqual({ wakeAt: T + 10 * MIN, sound: "knock" });
  });

  it("uses the shortest interval among owed members but the first owed member's sound", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [member(cls("10m", "alarm")), member(cls("2m", "chime"))],
    });
    expect(reminder).toEqual({ wakeAt: T + 2 * MIN, sound: "alarm" });
  });

  it("skips members that are not owed when picking the sound", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [member(cls("10m", "alarm"), { owed: false }), member(cls("5m", "chime"))],
    });
    expect(reminder).toEqual({ wakeAt: T + 5 * MIN, sound: "chime" });
  });

  it("ignores the interval of a member that is not owed", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [member(cls("2m"), { owed: false }), member(cls("10m"))],
    });
    expect(reminder?.wakeAt).toBe(T + 10 * MIN);
  });

  it("disarms when the only owed member was visited", () => {
    expect(
      createPinReminder({
        now: T,
        since: T,
        lastSoundAt: null,
        members: [member(cls("5m"), { owed: false })],
      }),
    ).toBeNull();
  });

  it("returns null for no members", () => {
    expect(createPinReminder({ now: T, since: T, lastSoundAt: null, members: [] })).toBeNull();
  });

  it("wakes at a snooze end that comes before the due time, without a sound", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [member(cls("5m")), member(cls("5m"), { owed: false, snoozedUntil: T + 2 * MIN })],
    });
    expect(reminder).toEqual({ wakeAt: T + 2 * MIN, sound: null });
  });

  it("wakes at a snooze end when nothing is owed", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [member(cls("5m"), { owed: false, snoozedUntil: T + 3 * MIN })],
    });
    expect(reminder).toEqual({ wakeAt: T + 3 * MIN, sound: null });
  });

  it("takes the earliest of several future snooze ends", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [
        member(cls("5m"), { owed: false, snoozedUntil: T + 4 * MIN }),
        member(cls("5m"), { owed: false, snoozedUntil: T + 1 * MIN }),
      ],
    });
    expect(reminder).toEqual({ wakeAt: T + 1 * MIN, sound: null });
  });

  it("keeps the due reminder when the snooze ends after it", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [
        member(cls("2m", "bell")),
        member(cls("5m"), { owed: false, snoozedUntil: T + 8 * MIN }),
      ],
    });
    expect(reminder).toEqual({ wakeAt: T + 2 * MIN, sound: "bell" });
  });

  it("lets the due reminder win when the snooze ends exactly at the due time", () => {
    const reminder = createPinReminder({
      now: T,
      since: T,
      lastSoundAt: null,
      members: [
        member(cls("5m", "bell")),
        member(cls("5m"), { owed: false, snoozedUntil: T + 5 * MIN }),
      ],
    });
    expect(reminder).toEqual({ wakeAt: T + 5 * MIN, sound: "bell" });
  });

  it("ignores a snooze end already past or equal to now", () => {
    for (const snoozedUntil of [T - MIN, T]) {
      expect(
        createPinReminder({
          now: T,
          since: T,
          lastSoundAt: null,
          members: [member(cls("5m"), { owed: false, snoozedUntil })],
        }),
      ).toBeNull();
    }
  });

  it("ignores the snooze end of a member whose class does not remind", () => {
    expect(
      createPinReminder({
        now: T,
        since: T,
        lastSoundAt: null,
        members: [
          member(cls("off", "default", "urgent"), { owed: false, snoozedUntil: T + MIN }),
          member(cls("5m", "none"), { owed: false, snoozedUntil: T + MIN }),
          member(cls("5m", "default", "quiet"), { owed: false, snoozedUntil: T + MIN }),
        ],
      }),
    ).toBeNull();
  });

  it("moves the due time to the last sound when it is later than since", () => {
    const reminder = createPinReminder({
      now: T + 3 * MIN,
      since: T,
      lastSoundAt: T + 3 * MIN,
      members: [member(cls("5m"))],
    });
    expect(reminder?.wakeAt).toBe(T + 8 * MIN);
  });

  it("moves the due time to since when it is later than the last sound", () => {
    const reminder = createPinReminder({
      now: T + 3 * MIN,
      since: T + 3 * MIN,
      lastSoundAt: T,
      members: [member(cls("5m"))],
    });
    expect(reminder?.wakeAt).toBe(T + 8 * MIN);
  });

  it("returns a due time already in the past as is", () => {
    const reminder = createPinReminder({
      now: T + 20 * MIN,
      since: T,
      lastSoundAt: null,
      members: [member(cls("2m", "knock"))],
    });
    expect(reminder).toEqual({ wakeAt: T + 2 * MIN, sound: "knock" });
  });
});
