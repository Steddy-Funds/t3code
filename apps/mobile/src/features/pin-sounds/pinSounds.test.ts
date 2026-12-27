import type { EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  PLAIN_PIN_TAG_DEFINITION,
  pinTagOf,
  type PinTagDefinition,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { type PinSoundsInput, startPinSounds } from "./pinSounds";

const OFFLINE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "empty",
  error: Option.none(),
  generation: 0,
  removedAt: new Map(),
};
const ENV = EnvironmentId.make("env");
const OTHER = EnvironmentId.make("other");
const MINUTE = 60_000;
const START = Date.parse("2026-09-13T08:00:00.000Z");
const AT = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");
const URGENT: PinTagDefinition = {
  ...PLAIN_PIN_TAG_DEFINITION,
  slug: "urgent",
  label: "Urgent",
  alert: "urgent",
  sound: "alarm",
  remind: "2m",
};

const threadShell = (id: string, phase: "working" | "asking", snoozedUntil?: number) => ({
  id,
  projectId: "project",
  title: id,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  latestRunId: "turn",
  activeRunId: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  latestRunStartedAt: AT,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  status: "running",
  pendingRuntimeRequest:
    phase === "asking" ? { id: `ask-${id}`, kind: "user_input", createdAt: AT } : null,
  latestRunRequestedAt: AT,
  createdAt: AT,
  updatedAt: AT,
  archivedAt: null,
  lastVisitedAt: null,
  tags: [pinTagOf(URGENT.slug)],
  pinnedAt: AT,
  snoozedUntil:
    snoozedUntil === undefined ? null : DateTime.makeUnsafe(new Date(snoozedUntil).toISOString()),
  snoozedAt: snoozedUntil === undefined ? null : AT,
});

function setup(options?: {
  readonly budgetAlertRangByMail?: PinSoundsInput["budgetAlertRangByMail"];
}) {
  const registry = AtomRegistry.make();
  const preferencesAtom = Atom.make({ enabled: true, backgroundedShelfEnabled: true });
  const shellAtom = Atom.make(OFFLINE).pipe(Atom.keepAlive);
  const otherShellAtom = Atom.make(OFFLINE).pipe(Atom.keepAlive);
  const live = (...threads: ReadonlyArray<ReturnType<typeof threadShell>>) => ({
    ...OFFLINE,
    status: "live" as const,
    snapshot: Option.some({ threads } as unknown as OrchestrationV2ShellSnapshot),
  });
  const audioListeners = new Set<() => void>();
  let audioTaken = false;
  const requestsAtom = Atom.make(new Map());
  const listeners = new Set<(inFront: boolean) => void>();
  const sounds: string[] = [];
  const ringingHere = vi.fn();
  const phone = {
    sounds,
    ringingHere,
    switchOff: () =>
      registry.set(preferencesAtom, { enabled: false, backgroundedShelfEnabled: true }),
    threads: (...threads: ReadonlyArray<ReturnType<typeof threadShell>>) =>
      registry.set(shellAtom, live(...threads)),
    disconnect: () => registry.set(shellAtom, OFFLINE),
    reconnectOther(...threads: ReadonlyArray<ReturnType<typeof threadShell>>) {
      registry.set(otherShellAtom, OFFLINE);
      registry.set(otherShellAtom, live(...threads));
    },
    takeAudio(taken: boolean) {
      audioTaken = taken;
      for (const listener of audioListeners) listener();
    },
    goTo(place: "front" | "background") {
      for (const listener of listeners) listener(place === "front");
    },
    [Symbol.dispose]() {
      stop();
      registry.dispose();
    },
  };
  phone.threads();
  const stop = startPinSounds({
    registry,
    preferencesAtom,
    environmentIdsAtom: Atom.make(new Set([ENV, OTHER])),
    shellStateAtom: (id) => (id === ENV ? shellAtom : otherShellAtom),
    pinTagCatalogsAtom: Atom.make(
      new Map([
        [ENV, [URGENT]],
        [OTHER, [URGENT]],
      ]),
    ),
    hiddenThreadKeysAtom: Atom.make(new Set<string>()),
    pendingSubagentRequestsAtom: () => requestsAtom,
    delegatedUnderParentAtom: Atom.make(new Set<string>()),
    inFront: () => true,
    subscribeInFront: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    canPlay: () => !audioTaken,
    subscribeCanPlay: (listener) => {
      audioListeners.add(listener);
      return () => audioListeners.delete(listener);
    },
    play: async (sound) => {
      if (audioTaken) return false;
      sounds.push(sound);
      return true;
    },
    stopSounds: () => {},
    setThreadsRingingHere: ringingHere,
    ...(options?.budgetAlertRangByMail === undefined
      ? {}
      : { budgetAlertRangByMail: options.budgetAlertRangByMail }),
  });
  return phone;
}

/** Past the first seconds in front, in which the app keeps silent and the notifications do not. */
const settle = () => vi.advanceTimersByTimeAsync(3_000);

/** The timers left once the atom registry has run its own zero-delay cleanup. */
async function waitingTimers() {
  await vi.advanceTimersByTimeAsync(0);
  return vi.getTimerCount();
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps a fired thread quiet even when it has an urgent pin and asks a question", async () => {
  using phone = setup();
  const fired = { messageId: "note", firedAt: "2026-09-13T07:00:00.000Z", deliveries: [] };
  const routing = { ...threadShell("note", "working"), fired };
  const asking = { ...threadShell("note", "asking"), fired };
  phone.threads(routing);
  await settle();
  phone.threads(asking);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(phone.sounds).toEqual([]);
});

it("reminds once per interval while a pinned thread waits and stops when it is answered", async () => {
  using phone = setup();
  phone.threads(threadShell("a", "working"));
  await settle();
  phone.threads(threadShell("a", "asking"));
  expect(phone.sounds).toEqual(["alarm"]);

  await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
  expect(phone.sounds).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(phone.sounds).toEqual(["alarm", "alarm"]);

  phone.threads(threadShell("a", "working"));
  expect(await waitingTimers()).toBe(0);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(phone.sounds).toHaveLength(2);
});

it("stays silent for a snoozed thread until the snooze ends", async () => {
  using phone = setup();
  const until = START + 5 * MINUTE;
  phone.threads(threadShell("a", "asking", until));
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(phone.sounds).toEqual([]);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(phone.sounds).toEqual(["alarm"]);
});

it("holds no timer in the background and does not ring for the gap on return", async () => {
  using phone = setup();
  phone.threads(
    threadShell("a", "asking"),
    threadShell("b", "working"),
    threadShell("c", "working"),
  );
  await settle();
  expect(await waitingTimers()).toBe(1);
  phone.goTo("background");
  expect(await waitingTimers()).toBe(0);
  expect(phone.ringingHere).toHaveBeenLastCalledWith([]);

  // The connection it returns on is dead; the news arrives once it is back.
  phone.goTo("front");
  phone.disconnect();
  phone.threads(threadShell("a", "asking"), threadShell("b", "asking"), threadShell("c", "asking"));
  expect(phone.sounds).toEqual([]);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(phone.sounds).toEqual(["alarm"]);
});

it("rings once for everything a dropped connection brings back", async () => {
  using phone = setup();
  phone.threads(threadShell("a", "working"), threadShell("b", "working"));
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  phone.disconnect();
  phone.threads(threadShell("a", "asking"), threadShell("b", "asking"));
  expect(phone.sounds).toEqual(["alarm"]);
});

it("plays nothing and tells push nothing while the switch is off", async () => {
  using phone = setup();
  phone.threads(threadShell("a", "working"));
  await settle();
  expect(phone.ringingHere).toHaveBeenLastCalledWith([{ environmentId: ENV, threadId: "a" }]);
  phone.switchOff();
  phone.threads(threadShell("a", "asking"));
  expect(phone.sounds).toEqual([]);
  expect(phone.ringingHere).toHaveBeenLastCalledWith([]);
  expect(await waitingTimers()).toBe(0);
});

it("leaves an event from the background to its notification when it arrives late on return", async () => {
  using phone = setup();
  phone.threads(threadShell("a", "working"));
  phone.goTo("background");
  phone.goTo("front");
  // The snapshot at hand is live but older than the event.
  phone.threads(threadShell("a", "asking"));
  expect(phone.ringingHere).toHaveBeenLastCalledWith([]);
  await settle();
  expect(phone.sounds).toEqual([]);
  expect(phone.ringingHere).toHaveBeenLastCalledWith([{ environmentId: ENV, threadId: "a" }]);
});

it("rings for each new question on one machine while another keeps reconnecting", async () => {
  using phone = setup();
  phone.threads(threadShell("a", "working"), threadShell("b", "working"));
  phone.reconnectOther(threadShell("x", "working"));
  await vi.advanceTimersByTimeAsync(30_000);
  phone.reconnectOther(threadShell("x", "asking"));
  phone.threads(threadShell("a", "asking"), threadShell("b", "working"));
  phone.reconnectOther(threadShell("x", "working"));
  phone.threads(threadShell("a", "asking"), threadShell("b", "asking"));
  expect(phone.sounds).toHaveLength(3);
});

it("gives the notifications their sound back while a player or recorder has the audio", async () => {
  using phone = setup();
  phone.threads(threadShell("a", "working"));
  await settle();
  phone.takeAudio(true);
  expect(phone.ringingHere).toHaveBeenLastCalledWith([]);
  phone.takeAudio(false);
  expect(phone.ringingHere).toHaveBeenLastCalledWith([{ environmentId: ENV, threadId: "a" }]);
});

it("leaves a pinned thread's budget alert ring to Mail only when that alert's mail rang audibly here", async () => {
  let mailRang: boolean | Promise<boolean> = true;
  const seenTargets: Array<unknown> = [];
  using phone = setup({
    budgetAlertRangByMail: (target) => {
      seenTargets.push(target);
      return mailRang;
    },
  });
  phone.threads(threadShell("a", "working"));
  await settle();

  const alerted = (
    key: string,
    at: string,
    destination: EnvironmentId,
    kind: "over" | "late" | "stopped" = "over",
  ) =>
    ({
      ...threadShell("a", "working"),
      budget: {
        alerts: {
          [kind]: {
            key,
            at: DateTime.makeUnsafe(at),
            mailbox: destination,
          },
        },
      },
    }) as ReturnType<typeof threadShell>;

  phone.threads(alerted("over-1", "2026-09-13T08:01:00.000Z", ENV));
  expect(phone.sounds).toEqual([]);
  expect(seenTargets.at(-1)).toEqual({
    mailboxEnvironmentId: ENV,
    threadEnvironmentId: ENV,
    threadId: "a",
    alertAt: "2026-09-13T08:01:00.000Z",
  });

  mailRang = false;
  phone.threads(alerted("over-2", "2026-09-13T08:02:00.000Z", ENV));
  expect(phone.sounds).toEqual(["alarm"]);

  mailRang = Promise.resolve(false);
  phone.threads(alerted("late-1", "2026-09-13T08:03:00.000Z", ENV, "late"));
  await Promise.resolve();
  await Promise.resolve();
  expect(phone.sounds).toEqual(["alarm", "alarm"]);

  mailRang = Promise.resolve(true);
  phone.threads(alerted("stopped-1", "2026-09-13T08:04:00.000Z", ENV, "stopped"));
  await Promise.resolve();
  await Promise.resolve();
  expect(phone.sounds).toEqual(["alarm", "alarm"]);

  mailRang = Promise.reject(new Error("permission read failed"));
  phone.threads(alerted("over-3", "2026-09-13T08:05:00.000Z", OTHER));
  await Promise.resolve();
  await Promise.resolve();
  expect(phone.sounds).toEqual(["alarm", "alarm", "alarm"]);
});
