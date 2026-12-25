// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Alert timing runs outside an Effect runtime in the web and native clients.
import {
  effectivePinClass,
  type PinTagDefinition,
  type PinTagRemind,
  type PinTagSound,
  type PinTagSoundId,
  PLAIN_PIN_TAG_DEFINITION,
} from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { EnvironmentThreadShell } from "./models.ts";
import { type PinChip, type PinTagCatalogs, resolvePinChips } from "./pinChips.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";
import {
  type PlanThreadInput,
  planAwaitsUser,
  resolveThreadListStatus,
  threadEndedAt,
  type ThreadListStatus,
} from "./threadStatus.ts";

export type ThreadNotificationKind = "input" | "completion";

export interface ThreadNotificationObservation {
  readonly status: ThreadListStatus;
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /**
   * Names one ask that can leave the thread and come back: an agent's, or a plan that waits while
   * an agent asks something. Null for the thread's own questions.
   */
  readonly returningRequest: string | null;
  /** When the agent asked; null for the thread's own request. */
  readonly agentRequestedAt: number | null;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, once the thread is settled. */
  readonly completedAt: number | null;
  /** The same while agents or awaited work still hold the thread. */
  readonly runCompletedAt: number | null;
  /** When the settled thread was through, its last agent included, or its plan was ready. */
  readonly endedAt: number | null;
  /** When an agent below last ended, also while others work on; null when no machine says. */
  readonly agentsEndedAt: number | null;
  /** Another machine has yet to say whether an agent there is at work. */
  readonly unconfirmed: boolean;
  /** The user has looked at the thread since it was through. */
  readonly seen: boolean;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

/** The request and its id come from the same source, so a subagent's request never takes the parent's id. */
export function resolveBackgroundThreadRequest(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
  > &
    Partial<PlanThreadInput> & {
      readonly source: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
    },
): {
  readonly request: "approval" | "input" | "plan" | null;
  readonly requestId: string | null;
  readonly returningRequest: string | null;
} {
  const own = { requestId: thread.source.pendingRuntimeRequest?.id ?? null, returningRequest: null };
  const child = thread.pendingSubagentRequest ?? null;
  // An agent that waits on the user again does so for the same task, so the time is part of it.
  const agents = child && {
    requestId: child.id,
    returningRequest: `${child.kind}:${child.id}@${child.createdAt}`,
  };
  if (thread.hasPendingApprovals) return { request: "approval", ...own };
  if (child?.kind === "approval") return { request: "approval", ...agents! };
  if (thread.hasPendingUserInput) return { request: "input", ...own };
  if (child?.kind === "user_input") return { request: "input", ...agents! };
  const planAt = planAwaitsUser(thread)
    ? (thread.planReadyAt ?? thread.latestRun?.completedAt)
    : null;
  if (planAt != null) {
    return { request: "plan", requestId: planAt, returningRequest: `plan:${planAt}` };
  }
  return { request: null, requestId: null, returningRequest: null };
}

const ATTENTION_STATUSES: ReadonlySet<ThreadListStatus> = new Set([
  "input",
  "action",
  "request",
  "approval",
  "plan",
  "failed",
  "limited",
]);

/** What the notification gate compares between two updates of a thread. */
export function observeThreadForNotification(
  thread: EnvironmentThreadShell,
  agentsUnconfirmed = false,
): ThreadNotificationObservation & { readonly status: ThreadListStatus } {
  let status = resolveThreadListStatus(thread);
  if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
  const needsAttention = ATTENTION_STATUSES.has(status);
  const planReady = status === "plan";
  const { requestId, returningRequest } = needsAttention
    ? resolveBackgroundThreadRequest(thread)
    : { requestId: null, returningRequest: null };
  // Queued messages become the latest run while a request stays pending, so a request
  // with an id is keyed by that id alone and announces once.
  const attention = !needsAttention
    ? null
    : requestId !== null
      ? `${status}:${requestId}`
      : `${thread.latestRun?.runId ?? ""}:${status}`;
  const completed = status === "ready" && thread.latestRun?.status === "completed";
  const settled = completed && !agentsUnconfirmed && !monitorHoldsWakeCompletion(thread.source);
  const completedAt = Date.parse(thread.latestRun?.completedAt ?? "");
  const runCompletedAt =
    thread.latestRun?.status === "completed" && Number.isFinite(completedAt) ? completedAt : null;
  const endedAt = Date.parse(
    (planReady ? (thread.planReadyAt ?? thread.latestRun?.completedAt) : threadEndedAt(thread)) ??
      "",
  );
  const agentsEndedAt = Date.parse(thread.agentsEndedAt ?? "");
  return {
    status,
    attention,
    requestId,
    returningRequest,
    agentRequestedAt:
      returningRequest === null || planReady
        ? null
        : Date.parse(thread.pendingSubagentRequest?.createdAt ?? ""),
    settled,
    completedAt: settled ? runCompletedAt : null,
    runCompletedAt,
    endedAt: (settled || planReady) && Number.isFinite(endedAt) ? endedAt : null,
    agentsEndedAt: Number.isFinite(agentsEndedAt) ? agentsEndedAt : null,
    unconfirmed: agentsUnconfirmed,
    seen: thread.lastVisitedAt != null && Date.parse(thread.lastVisitedAt) >= endedAt,
    backgroundWake: thread.source.latestRunBackgroundWake === true,
  };
}

/**
 * Matches the push relay's completion confirmation: a final wake can start right after a progress
 * wake, and an agent right after the last one.
 */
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
  graceMs: number = RELEASED_COMPLETION_GRACE_MS,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Threads first seen before every machine had answered: when, and what had completed by then.
  const unconfirmed = new Map<
    Key,
    { readonly since: number; readonly runCompletedAt: number | null }
  >();
  interface Release {
    readonly at: number;
    /** The thread while it was held; null for a wake. */
    readonly held: ThreadNotificationObservation | null;
    seen: boolean;
    timer: ReturnType<typeof setTimeout> | undefined;
  }
  // Completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<Key, Release>();
  const start = (key: Key, release: Release) => {
    release.timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, release.at);
      if (!release.seen) notify(key, "completion");
    }, graceMs);
    releases.set(key, release);
  };
  // It was held when last looked at, so an earlier visit covers its end only when that end has a
  // time, one this client had not heard while it was held.
  const seenSinceHeld = (
    held: ThreadNotificationObservation | null,
    next: ThreadNotificationObservation,
  ): boolean =>
    held !== null &&
    next.seen &&
    next.agentsEndedAt !== null &&
    next.agentsEndedAt !== held.agentsEndedAt &&
    next.agentsEndedAt > (next.runCompletedAt ?? Infinity);
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  // An agent's request leaves its parent while a run there may answer it, and comes back if that
  // run doesn't. It is the same request then, as is a plan an agent's question covered.
  const asked = new Map<Key, Set<string>>();
  const addNew = (sets: Map<Key, Set<string>>, key: Key, value: string): boolean => {
    const known = sets.get(key);
    if (known?.has(value)) return false;
    if (known) known.add(value);
    else sets.set(key, new Set([value]));
    return true;
  };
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
    const fresh = addNew(attended, key, next.attention);
    if (next.returningRequest === null) return fresh;
    // Asked before this client first saw the thread, by an agent whose machine answered later.
    const known = (next.agentRequestedAt ?? Infinity) <= (unconfirmed.get(key)?.since ?? -Infinity);
    return addNew(asked, key, next.returningRequest) && fresh && !known;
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
        pending.seen = seenSinceHeld(pending.held, next);
        if (pending.timer === undefined) start(key, pending);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      if (next.unconfirmed && !prior) {
        unconfirmed.set(key, { since: Date.now(), runCompletedAt: next.runCompletedAt });
      }
      const fresh = attend(key, prior, next);
      const first = unconfirmed.get(key);
      if (first !== undefined && !next.unconfirmed) {
        // Only now is it known that nothing held it when it was first seen.
        if (next.settled && first.runCompletedAt === next.completedAt) skip(key, next.completedAt);
        unconfirmed.delete(key);
      }
      if (!prior || options.archived) return;
      if (fresh) {
        if (next.status !== "plan" || !options.snoozed) notify(key, "input");
        return;
      }
      // The user put the plan aside; its run was announced as the plan.
      if (prior.status === "plan" && next.settled && prior.runCompletedAt === next.completedAt) {
        skip(key, next.completedAt);
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      // Its run was over before, so what held it has just let go.
      if (!prior.settled && prior.runCompletedAt === at) {
        start(key, { at, held: prior, seen: seenSinceHeld(prior, next), timer: undefined });
        return;
      }
      if (next.backgroundWake) {
        start(key, { at, held: null, seen: false, timer: undefined });
        return;
      }
      handled.set(key, at);
      notify(key, "completion");
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const release of releases.values()) {
        clearTimeout(release.timer);
        release.timer = undefined;
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
      for (const key of asked.keys()) if (!keys.has(key)) asked.delete(key);
      for (const key of unconfirmed.keys()) if (!keys.has(key)) unconfirmed.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
      asked.clear();
      unconfirmed.clear();
    },
  };
}

/** The built-in completion and input sounds, or one of the pin tag sounds bundled beside them. */
export type NotificationSoundId = ThreadNotificationKind | PinTagSoundId;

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

type PinnedThread = Pick<EnvironmentThreadShell, "environmentId" | "pinnedAt"> & {
  readonly source: Pick<EnvironmentThreadShell["source"], "tags">;
};

/** The thread's class, read against its own environment's catalog; unpinned threads have none. */
export function ownPinClass(
  catalogs: PinTagCatalogs,
  thread: PinnedThread,
): PinTagDefinition | null {
  const catalog = catalogs.get(thread.environmentId);
  const slug = effectivePinClass({ pinnedAt: thread.pinnedAt, tags: thread.source.tags }, catalog);
  if (slug === null) return null;
  return catalog?.find((definition) => definition.slug === slug) ?? PLAIN_PIN_TAG_DEFINITION;
}

/**
 * Whether a pinned thread waits on the user now, judged from the shell the caller just observed:
 * the shared chip list can trail it by an update.
 */
export function isPinnedThreadOwed(
  thread: EnvironmentThreadShell,
  catalogs: PinTagCatalogs,
  lastVisitedAt: (thread: EnvironmentThreadShell) => string | null,
  now: number,
): boolean {
  return resolvePinChips([thread], catalogs, thread.environmentId, {
    now: new Date(now).toISOString(),
    hiddenThreadKeys: new Set(),
    backgroundedShelfEnabled: false,
    lastVisitedAt,
  }).some((chip) => chip.owed.length > 0);
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** The one reminder clock of a client: a sound again while a pinned thread of a reminding class waits on the user. */
export function createPinReminderClock(input: {
  /** False while this client may not ring, which leaves it without a timer. */
  readonly armed: () => boolean;
  readonly chips: () => ReadonlyArray<Pick<PinChip, "members">>;
  /** The thread behind a chip member; null while its state is stale or its alerts are off here. */
  readonly liveThread: (scopedKey: string) => EnvironmentThreadShell | null;
  readonly pinClass: (thread: EnvironmentThreadShell) => PinTagDefinition | null;
  /** Judged against the clock from the observed shell, so a snooze that just ended counts. */
  readonly owed: (thread: EnvironmentThreadShell, now: number) => boolean;
  /** Resolves true only when the sound actually started. */
  readonly play: (sound: NotificationSoundId) => Promise<boolean>;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt: number | null = null;
  let since = Date.now();
  let lastSoundAt: number | null = null;
  let hadOwed = false;
  let playing = false;
  let disposed = false;

  const members = (now: number): PinReminderMember[] => {
    const list: PinReminderMember[] = [];
    for (const chip of input.chips()) {
      for (const key of chip.members) {
        const thread = input.liveThread(key);
        if (thread === null) continue;
        const definition = input.pinClass(thread);
        if (definition === null) continue;
        const snoozedUntil = Date.parse(thread.snoozedUntil ?? "");
        list.push({
          definition,
          owed: input.owed(thread, now),
          snoozedUntil: snoozedUntil > now ? snoozedUntil : null,
        });
      }
    }
    return list;
  };

  const plan = (now: number) => {
    const armed = !disposed && input.armed();
    const current = armed ? members(now) : [];
    const owed = current.some((member) => member.owed && pinClassReminds(member.definition));
    // The clock starts when something becomes owed, so nothing rings at once after a quiet spell.
    if (owed && !hadOwed) since = now;
    hadOwed = owed;
    return armed ? createPinReminder({ now, since, lastSoundAt, members: current }) : null;
  };

  const fire = () => {
    timer = undefined;
    wakeAt = null;
    const now = Date.now();
    const due = plan(now);
    const sound = due !== null && due.wakeAt <= now && due.sound !== null ? due.sound : null;
    const id = sound === null ? null : resolveThreadAlertSound("input", sound);
    if (id === null) {
      schedule();
      return;
    }
    playing = true;
    void input.play(id).then((played) => {
      playing = false;
      // A sound that could not play starts the interval again instead of retrying at once.
      if (played) lastSoundAt = Date.now();
      else since = Date.now();
      schedule();
    });
  };

  const schedule = () => {
    if (playing) return;
    const now = Date.now();
    const next = plan(now)?.wakeAt ?? null;
    if (next === wakeAt) return;
    clearTimeout(timer);
    timer = undefined;
    wakeAt = next;
    // A delay past setTimeout's 32-bit limit fires at once; an early wake derives again.
    if (next !== null)
      timer = setTimeout(fire, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, next - now)));
  };

  return {
    schedule,
    /** A first alert from a reminding class counts as its latest sound. */
    soundPlayed() {
      lastSoundAt = Date.now();
      schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
