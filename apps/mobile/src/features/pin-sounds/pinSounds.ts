import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  type PinTagCatalogs,
  resolvePinChips,
  serverLastVisitedAt,
} from "@t3tools/client-runtime/state/pin-chips";
import type { EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  createPinReminderClock,
  createThreadNotificationGate,
  isPinnedThreadOwed,
  isSnoozedForNotification,
  type NotificationSoundId,
  observeThreadForNotification,
  ownPinClass,
  pinClassReminds,
  resolveThreadAlertSound,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "@t3tools/client-runtime/state/thread-notifications";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  type EnvironmentId,
  isBackgroundedThread,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import type { ThreadBudgetAlert } from "@t3tools/shared/threadBudgetAlert";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type { Atom, AtomRegistry } from "effect/reactivity";

/** What a dropped connection brings back rings at most once in this time, over all machines. */
const CATCH_UP_MS = 30_000;
/**
 * On return, updates for what happened in the background can trail the snapshot at hand. Until this
 * has passed they stay silent, and so far the notifications keep their own sound.
 */
const RETURN_MS = 3_000;

interface PinnedThreadState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly budgetAlert: ThreadBudgetAlert["kind"] | null;
}

interface WatchedEnvironment {
  unsubscribe: () => void;
  /** Pinned threads only: no other thread has a class to ring for. */
  pinned: Map<ThreadId, PinnedThreadState>;
  live: boolean;
  /** Threads whose change came with the first snapshot after a gap. */
  caughtUp: ReadonlySet<ThreadId>;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

export interface PinSoundsInput {
  readonly registry: AtomRegistry.AtomRegistry;
  /** This device's switch, and whether backgrounded threads sit on their own shelf. */
  readonly preferencesAtom: Atom.Atom<{
    readonly enabled: boolean;
    readonly backgroundedShelfEnabled: boolean;
  }>;
  readonly environmentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
  readonly shellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly pinTagCatalogsAtom: Atom.Atom<PinTagCatalogs>;
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  readonly pendingSubagentRequestsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, PendingSubagentRequest>>;
  readonly delegatedUnderParentAtom: Atom.Atom<ReadonlySet<string>>;
  readonly inFront: () => boolean;
  /** Reports the app coming to the front and leaving for the background. */
  readonly subscribeInFront: (listener: (inFront: boolean) => void) => () => void;
  /** False while a player or recorder has the audio: `play` would refuse. */
  readonly canPlay: () => boolean;
  readonly subscribeCanPlay: (listener: () => void) => () => void;
  /** Resolves true once the sound has started. */
  readonly play: (sound: NotificationSoundId, mayPlay: () => boolean) => Promise<boolean>;
  readonly stopSounds: () => void;
  /** The threads this app rings for, whose notifications then come without a sound. */
  readonly setThreadsRingingHere: (
    threads: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>,
  ) => void;
  /** True only when Mail actually rang audibly on this device for this exact budget alert. */
  readonly budgetAlertRangByMail?: (target: {
    readonly mailboxEnvironmentId: EnvironmentId;
    readonly threadEnvironmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly alertAt: string;
  }) => boolean | Promise<boolean>;
}

/** Rings for pinned threads from now until disposed; what already waits stays silent until a reminder. */
function startRinging(input: PinSoundsInput): () => void {
  const { registry } = input;
  const startedAt = Date.now();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  let disposed = false;
  let returning = true;
  let rangCatchingUpAt = Number.NEGATIVE_INFINITY;

  const hidesBackgrounded = () => registry.get(input.preferencesAtom).backgroundedShelfEnabled;
  const isSilenced = ({ raw, thread }: PinnedThreadState) =>
    registry
      .get(input.hiddenThreadKeysAtom)
      .has(scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id })) ||
    (hidesBackgrounded() && isBackgroundedThread(raw));
  const pinClassOf = (thread: EnvironmentThreadShell) =>
    ownPinClass(registry.get(input.pinTagCatalogsAtom), thread);
  const livePinned = () =>
    [...watched.values()].flatMap((entry) => (entry.live ? [...entry.pinned.values()] : []));

  const reminder = createPinReminderClock({
    armed: () => !disposed,
    chips: () =>
      resolvePinChips(
        livePinned().map(({ thread }) => thread),
        registry.get(input.pinTagCatalogsAtom),
        null,
        {
          now: new Date().toISOString(),
          hiddenThreadKeys: registry.get(input.hiddenThreadKeysAtom),
          backgroundedShelfEnabled: hidesBackgrounded(),
          lastVisitedAt: serverLastVisitedAt,
        },
      ),
    liveThread: (key) => {
      const state = livePinned().find(
        ({ thread }) =>
          scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }) === key,
      );
      return state === undefined || isSilenced(state) ? null : state.thread;
    },
    pinClass: pinClassOf,
    owed: (thread, now) =>
      isPinnedThreadOwed(thread, registry.get(input.pinTagCatalogsAtom), serverLastVisitedAt, now),
    play: (sound) => input.play(sound, () => !disposed),
  });

  const refresh = () => {
    if (disposed) return;
    const rings = !returning && input.canPlay();
    input.setThreadsRingingHere(
      (rings ? livePinned() : []).flatMap((state) => {
        const pinClass = pinClassOf(state.thread);
        return pinClass !== null &&
          pinClass.alert !== "quiet" &&
          pinClass.sound !== "none" &&
          !isSilenced(state)
          ? [{ environmentId: state.thread.environmentId, threadId: state.thread.id }]
          : [];
      }),
    );
    reminder.schedule();
  };

  const playAlert = (
    pinClass: NonNullable<ReturnType<typeof pinClassOf>>,
    kind: ThreadNotificationKind,
    caughtUp: boolean,
  ) => {
    const sound = resolveThreadAlertSound(kind, pinClass.sound);
    if (sound === null) return;
    const now = Date.now();
    if (caughtUp) {
      if (now < rangCatchingUpAt + CATCH_UP_MS) return;
      rangCatchingUpAt = now;
    }
    void input
      .play(sound, () => !disposed)
      .then((played) => {
        if (played && pinClassReminds(pinClass)) reminder.soundPlayed();
        if (!played && caughtUp && rangCatchingUpAt === now)
          rangCatchingUpAt = Number.NEGATIVE_INFINITY;
      });
  };

  const ring = (state: PinnedThreadState, kind: ThreadNotificationKind, caughtUp: boolean) => {
    const pinClass = pinClassOf(state.thread);
    if (pinClass === null || pinClass.alert === "quiet" || isSilenced(state)) return;
    if (kind === "input" && state.budgetAlert !== null) {
      const alert = state.raw.budget?.alerts?.[state.budgetAlert];
      if (alert?.mailbox !== undefined && input.budgetAlertRangByMail !== undefined) {
        try {
          const handled = input.budgetAlertRangByMail({
            mailboxEnvironmentId: alert.mailbox,
            threadEnvironmentId: state.thread.environmentId,
            threadId: state.thread.id,
            alertAt: DateTime.formatIso(alert.at),
          });
          if (typeof handled === "boolean") {
            if (handled) return;
            playAlert(pinClass, kind, caughtUp);
            return;
          }
          void handled
            .catch(() => false)
            .then((rangByMail) => {
              if (disposed || rangByMail) return;
              playAlert(pinClass, kind, caughtUp);
            });
          return;
        } catch {}
      }
    }
    playAlert(pinClass, kind, caughtUp);
  };

  const observe = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const { pinned: previous, live: wasLive } = entry;
    const next = new Map<ThreadId, PinnedThreadState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const requests = registry.get(input.pendingSubagentRequestsAtom(environmentId));
    const underParent = registry.get(input.delegatedUnderParentAtom);
    const changed: Array<[PinnedThreadState | undefined, PinnedThreadState]> = [];
    for (const raw of threads) {
      if (raw.fired || raw.pinnedAt === null) continue;
      if (isShownUnderParent({ environmentId, threadId: raw.id }, raw, underParent)) continue;
      const prior = previous.get(raw.id);
      const subagentRequest = requests.get(raw.id) ?? null;
      if (wasLive && prior?.raw === raw && prior.subagentRequest === subagentRequest) {
        next.set(raw.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, raw, subagentRequest);
      const state = { raw, subagentRequest, thread, ...observeThreadForNotification(thread) };
      next.set(raw.id, state);
      changed.push([prior, state]);
    }
    const same = wasLive && changed.length === 0 && next.size === previous.size;
    entry.live = true;
    entry.pinned = next;
    if (same) return;
    entry.caughtUp = new Set(
      wasLive
        ? [...entry.caughtUp].filter((id) => !changed.some(([, { thread }]) => thread.id === id))
        : changed.map(([, { thread }]) => thread.id),
    );
    refresh();
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, returning ? undefined : prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet: state.raw.latestRunStopRequested === true || state.raw.latestRunQuiet === true,
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watch = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      pinned: new Map(),
      live: false,
      caughtUp: new Set(),
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.pinned.get(threadId);
        if (state !== undefined) ring(state, kind, entry.caughtUp.has(threadId));
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const reobserve = () => {
      if (threads !== null) observe(environmentId, entry, threads);
    };
    const stops = [
      registry.subscribe(
        input.shellStateAtom(environmentId),
        (shell) => {
          if (shell.status === "live" && Option.isSome(shell.snapshot)) {
            if (threads === shell.snapshot.value.threads) return;
            threads = shell.snapshot.value.threads;
            reobserve();
            return;
          }
          threads = null;
          if (!entry.live) return;
          entry.live = false;
          entry.gate.pause();
          // The connection the app came back on was already dead: its rows are from before the pause.
          if (Date.now() < startedAt + CATCH_UP_MS) {
            entry.pinned = new Map();
            entry.gate.clear();
          }
          refresh();
        },
        { immediate: true },
      ),
      registry.subscribe(input.pendingSubagentRequestsAtom(environmentId), reobserve),
      registry.subscribe(input.delegatedUnderParentAtom, reobserve),
    ];
    entry.unsubscribe = () => {
      for (const stop of stops) stop();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const ids = registry.get(input.environmentIdsAtom);
    for (const [environmentId, entry] of watched) {
      if (ids.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of ids) {
      if (!watched.has(environmentId)) watched.set(environmentId, watch(environmentId));
    }
    refresh();
  };

  const stops = [
    registry.subscribe(input.environmentIdsAtom, syncEnvironments, { immediate: true }),
    registry.subscribe(input.pinTagCatalogsAtom, refresh),
    registry.subscribe(input.hiddenThreadKeysAtom, refresh),
    registry.subscribe(input.preferencesAtom, refresh),
    input.subscribeCanPlay(refresh),
  ];
  const returned = setTimeout(() => {
    returning = false;
    refresh();
  }, RETURN_MS);
  return () => {
    disposed = true;
    clearTimeout(returned);
    for (const stop of stops) stop();
    for (const entry of watched.values()) entry.unsubscribe();
    reminder.dispose();
    input.stopSounds();
    input.setThreadsRingingHere([]);
  };
}

/**
 * Plays pin class sounds and reminders while the app is in front and this device's switch is on.
 * In the background it holds no timer and no subscription to threads.
 */
export function startPinSounds(input: PinSoundsInput): () => void {
  let stopRinging: (() => void) | null = null;
  let inFront = input.inFront();
  const sync = () => {
    const wanted = inFront && input.registry.get(input.preferencesAtom).enabled;
    if (wanted === (stopRinging !== null)) return;
    if (wanted) {
      stopRinging = startRinging(input);
    } else {
      stopRinging?.();
      stopRinging = null;
    }
  };
  const unsubscribe = input.registry.subscribe(input.preferencesAtom, sync, { immediate: true });
  const unsubscribeInFront = input.subscribeInFront((next) => {
    inFront = next;
    sync();
  });
  return () => {
    unsubscribe();
    unsubscribeInFront();
    stopRinging?.();
  };
}
