import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import type { PinTagAlert, PinTagDefinition, PinTagRemind, PinTagSound } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  type NotificationSoundId,
} from "../threadNotifications";

export type ThreadNotificationKind = "input" | "completion";

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, if it did. */
  readonly completedAt: number | null;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

/** Matches the push relay's completion confirmation: a final wake can start right after a progress wake. */
export const RELEASED_COMPLETION_GRACE_MS = 5_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind) => void,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Wake completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<
    Key,
    { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const release = (key: Key, at: number) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion");
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attended.delete(key);
      return false;
    }
    if (next.requestId === null) return next.attention !== prior?.attention;
    const seen = attended.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attended.set(key, new Set([next.attention]));
    return true;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // The grace survives updates that keep the wake's completion; anything else cancels it.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const fresh = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (fresh) {
        notify(key, "input");
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      if (next.backgroundWake) {
        release(key, at);
        return;
      }
      handled.set(key, at);
      notify(key, "completion");
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, { at, timer }] of releases) {
        clearTimeout(timer);
        releases.set(key, { at, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
    },
  };
}

type NotificationMode = ClientSettings["notificationMode"];

export interface ThreadAlertContext {
  /** The alert level of the thread's pin class on its own node; unpinned threads alert as normal. */
  readonly alert: PinTagAlert;
  readonly foreground: boolean;
  /** This thread is the one open in this window. */
  readonly threadOpen: boolean;
  readonly inAppNotificationsEnabled: boolean;
  readonly notificationMode: NotificationMode;
}

export interface ThreadAlertPresentation {
  readonly sound: boolean;
  /** A sticky toast stays until it is dismissed, the thread opens, or nothing is owed. */
  readonly toast: "none" | "timed" | "sticky";
  /** A sticky desktop notification survives focus and badge clears. */
  readonly desktop: "none" | "transient" | "sticky";
}

const SILENT: ThreadAlertPresentation = { sound: false, toast: "none", desktop: "none" };

/**
 * What one alert does. The client's notification mode always has the last word on sound and
 * desktop notifications; in-app toasts follow their own switch, as they always have.
 */
export function resolveThreadAlertPresentation(
  context: ThreadAlertContext,
): ThreadAlertPresentation {
  if (context.alert === "quiet") return SILENT;
  const urgent = context.alert === "urgent";
  const sound = hasNotificationSound(context.notificationMode);
  if (context.inAppNotificationsEnabled && context.foreground && !context.threadOpen) {
    return { sound, toast: urgent ? "sticky" : "timed", desktop: "none" };
  }
  // The OS refuses a background notification while this window has focus.
  const desktop =
    !context.foreground && hasDesktopNotifications(context.notificationMode)
      ? urgent
        ? "sticky"
        : "transient"
      : "none";
  return { sound, toast: "none", desktop };
}

/** Which bundled sound an alert plays: a class's own sound, or today's sound for its kind. */
export function resolveThreadAlertSound(
  kind: ThreadNotificationKind,
  sound: PinTagSound,
): NotificationSoundId | null {
  if (sound === "none") return null;
  return sound === "default" ? kind : sound;
}

export const PIN_REMIND_INTERVAL_MS = {
  "2m": 2 * 60_000,
  "5m": 5 * 60_000,
  "10m": 10 * 60_000,
} satisfies Record<Exclude<PinTagRemind, "off">, number>;

/** A class reminds only when it has a cadence and something to play. */
export function pinClassReminds(
  definition: Pick<PinTagDefinition, "alert" | "sound" | "remind">,
): boolean {
  return definition.remind !== "off" && definition.alert !== "quiet" && definition.sound !== "none";
}

export interface PinReminderMember {
  /** The class definition from the thread's own node. */
  readonly definition: Pick<PinTagDefinition, "alert" | "sound" | "remind">;
  readonly owed: boolean;
  /** When the member's snooze ends, while it is snoozed. */
  readonly snoozedUntil: number | null;
}

export interface PinReminderInput {
  readonly now: number;
  /** When this clock started: load, reconnect, or something becoming owed after nothing was. */
  readonly since: number;
  /** The last sound a reminding class actually played, first alerts included. */
  readonly lastSoundAt: number | null;
  /** In chip order: the first owed member's class picks the sound. */
  readonly members: ReadonlyArray<PinReminderMember>;
}

export interface PinReminder {
  /** When to look again: the reminder itself, or a snooze ending before it. */
  readonly wakeAt: number;
  /** The sound to play at `wakeAt`; null when `wakeAt` is a snooze end, which only looks again. */
  readonly sound: PinTagSound | null;
}

/** The one reminder clock of a client, derived from its pinned threads alone. */
export function createPinReminder(input: PinReminderInput): PinReminder | null {
  const reminding = input.members.filter((member) => pinClassReminds(member.definition));
  const owed = reminding.filter((member) => member.owed);
  let due: PinReminder | null = null;
  const first = owed[0];
  if (first !== undefined) {
    const interval = Math.min(...owed.map((member) => remindIntervalMs(member.definition.remind)));
    const wakeAt = Math.max(input.since, input.lastSoundAt ?? -Infinity) + interval;
    due = { wakeAt, sound: first.definition.sound };
  }
  for (const member of reminding) {
    const until = member.snoozedUntil;
    if (until === null || until <= input.now) continue;
    if (due === null || until < due.wakeAt) due = { wakeAt: until, sound: null };
  }
  return due;
}

function remindIntervalMs(remind: PinTagRemind): number {
  return remind === "off" ? Infinity : PIN_REMIND_INTERVAL_MS[remind];
}
