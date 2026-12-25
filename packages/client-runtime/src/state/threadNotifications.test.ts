import type { PinTagAlert, PinTagRemind, PinTagSound } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPinReminder,
  createThreadNotificationGate,
  isSnoozedForNotification,
  PIN_REMIND_INTERVAL_MS,
  pinClassReminds,
  type PinReminderMember,
  RELEASED_COMPLETION_GRACE_MS,
  resolveThreadAlertSound,
  type ThreadNotificationObservation,
} from "./threadNotifications.ts";

const working: ThreadNotificationObservation = {
  attention: null,
  requestId: null,
  agentRequest: null,
  agentRequestedAt: null,
  settled: false,
  completedAt: null,
  runCompletedAt: null,
  endedAt: null,
  agentsEndedAt: null,
  unconfirmed: false,
  seen: false,
  backgroundWake: false,
};
const completed = (at: number): ThreadNotificationObservation => ({
  ...working,
  settled: true,
  completedAt: at,
  runCompletedAt: at,
  endedAt: at,
});
/** The thread's own run is over, but an agent below it still holds it. */
const held = (at: number): ThreadNotificationObservation => ({ ...working, runCompletedAt: at });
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
});

describe("a finished run held by its agents", () => {
  it("completes a grace after the last agent, not between one agent and the next", () => {
    using _timers = fakeTimers();
    const { notify, observe } = harness();
    observe(working);
    observe(held(1));
    observe(completed(1));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS - 1);
    // The next agent starts a moment after the last one ended.
    observe(held(1));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    observe(completed(1));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS - 1);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notify.mock.calls).toEqual([["thread", "completion"]]);
  });

  it.each([
    ["at a time after the last visit covers", { agentsEndedAt: 3 }, 0],
    ["at no known time, like on an older server", {}, 1],
    ["after another one whose end the visit covers", { agentsEndedAt: 2 }, 1],
  ])("skips one the user has looked at only if its last agent ended %s", (_name, end, times) => {
    using _timers = fakeTimers();
    const { notify, observe } = harness();
    observe(working);
    observe({ ...held(1), agentsEndedAt: 2 });
    observe({ ...completed(1), seen: true, ...end });
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify).toHaveBeenCalledTimes(times);
  });

  it("skips one the user looks at during the grace", () => {
    using _timers = fakeTimers();
    const { notify, observe } = harness();
    observe(working);
    observe(held(1));
    observe({ ...completed(1), agentsEndedAt: 2 });
    observe({ ...completed(1), agentsEndedAt: 2, seen: true });
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(notify).not.toHaveBeenCalled();
  });

  it("asks nothing again that an agent asked before a reload, when its machine answers later", () => {
    using _timers = fakeTimers();
    vi.setSystemTime(1_000);
    const asked = (id: string, at: number): ThreadNotificationObservation => ({
      ...held(1),
      attention: `input:${id}`,
      requestId: id,
      agentRequest: `user_input:${id}`,
      agentRequestedAt: at,
    });
    const { notify, observe } = harness();
    observe({ ...held(1), unconfirmed: true });
    observe(asked("old", 999));
    expect(notify).not.toHaveBeenCalled();
    observe(asked("new", 1_001));
    expect(notify.mock.calls).toEqual([["thread", "input"]]);
  });

  it("is judged at first sight only once every machine has answered", () => {
    using _timers = fakeTimers();
    const unconfirmed = { ...held(1), unconfirmed: true };
    // Nothing held it: it had ended before this client looked.
    const over = harness();
    over.observe(unconfirmed);
    over.observe(completed(1));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(over.notify).not.toHaveBeenCalled();
    // An agent there is at work, so its end is news.
    const atWork = harness();
    atWork.observe(unconfirmed);
    atWork.observe(held(1));
    atWork.observe(completed(1));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(atWork.notify.mock.calls).toEqual([["thread", "completion"]]);
  });
});

describe("isSnoozedForNotification", () => {
  const snoozedAt = Date.parse("2026-01-01T11:00:00.000Z");
  const wakeAt = Date.parse("2026-01-01T12:00:00.000Z");
  const thread = {
    snoozedAt: "2026-01-01T11:00:00.000Z",
    snoozedUntil: "2026-01-01T12:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
  };
  const later = wakeAt + 60_000;

  it.each([
    ["during the snooze, processed after the wake", thread, wakeAt - 1, later, true],
    ["before the snooze, processed after the wake", thread, snoozedAt - 1, later, false],
  ])("a completion %s is suppressed: %s", (_name, shell, completedAt, now, expected) => {
    expect(isSnoozedForNotification(shell, completedAt, now)).toBe(expected);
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
