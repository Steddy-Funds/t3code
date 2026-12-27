import type { AnyRouter } from "@tanstack/react-router";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  PLAIN_PIN_TAG_DEFINITION,
  pinTagOf,
  type PinTagDefinition,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  navigate: vi.fn(),
  sound: vi.fn(async (_sound: string, _shouldPlay: () => boolean) => true),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
// Top-level exports are read as the mock module loads, so the atoms are made here, not below.
vi.mock(import("../state/pinChips"), async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  return {
    usePinChips: (() => []) as never,
    readPinChips: (() => []) as never,
    pinTagCatalogs: (() => new Map()) as never,
    pinChipsAtom: EffectAtom.make<ReadonlyArray<unknown>>([]) as never,
    pinTagCatalogsAtom: EffectAtom.make(new Map()) as never,
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound as never,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { getMessages } from "gt-react";

import { pinChipsAtom, pinTagCatalogsAtom } from "../state/pinChips";
import { environmentProjects } from "../state/projects";
import { useUiStateStore } from "../uiStateStore";
vi.mock(import("../state/mailbox"), async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  return {
    mailboxStateAtom: EffectAtom.make({
      state: "ready",
      away: null,
      environmentId: "one",
    }) as never,
  };
});
import { startThreadNotifications } from "./ThreadNotificationCoordinator";

const MINUTE = 60_000;
const BASE = Date.parse("2026-09-13T08:00:00.000Z");
const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");
const PINNED_AT = DateTime.makeUnsafe("2026-09-13T06:00:00.000Z");
/** After the shell's pending request (07:00), so a thread visited then no longer owes it. */
const SEEN_AT = Date.parse("2026-09-13T07:30:00.000Z");

const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
// The mocked module exports plain writable atoms in place of the derived ones.
const chipsAtom = pinChipsAtom as unknown as Atom.Writable<
  ReadonlyArray<unknown>,
  ReadonlyArray<unknown>
>;
const catalogsAtom = pinTagCatalogsAtom as unknown as Atom.Writable<
  ReadonlyMap<string, ReadonlyArray<PinTagDefinition>>,
  ReadonlyMap<string, ReadonlyArray<PinTagDefinition>>
>;

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

let focused = false;

type Phase = "working" | "asking" | "completed";

interface ThreadOptions {
  readonly phase?: Phase;
  /** Stored tags; a pinned thread with none is in the plain `pin` class. */
  readonly tags?: ReadonlyArray<string>;
  readonly pinned?: boolean;
  readonly snoozedUntil?: number;
  readonly snoozedAt?: number;
  /** The server's last visit of the thread; a request newer than it is owed. */
  readonly visitedAt?: number;
  /** An older server sends no `lastVisitedAt` at all, so only this device's visit counts. */
  readonly omitVisit?: boolean;
}

function threadShell(id: string, options: ThreadOptions = {}) {
  const { phase = "working", tags = [], pinned = true } = options;
  return {
    id,
    projectId: "project",
    title: `Thread ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: "turn",
    activeRunId: null,
    status: phase === "completed" ? "completed" : "running",
    pendingRuntimeRequest:
      phase === "asking" ? { id: "request-1", kind: "user_input", createdAt: SHELL_NOW } : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt:
      phase === "completed" ? DateTime.makeUnsafe("2026-09-13T07:00:01.000Z") : undefined,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    ...(options.omitVisit
      ? {}
      : {
          lastVisitedAt:
            options.visitedAt === undefined
              ? null
              : DateTime.makeUnsafe(new Date(options.visitedAt).toISOString()),
        }),
    deletedAt: null,
    tags,
    pinnedAt: pinned ? PINNED_AT : null,
    snoozedUntil:
      options.snoozedUntil === undefined
        ? null
        : DateTime.makeUnsafe(new Date(options.snoozedUntil).toISOString()),
    snoozedAt:
      options.snoozedAt === undefined
        ? null
        : DateTime.makeUnsafe(new Date(options.snoozedAt).toISOString()),
  };
}

const project = (id: string): EnvironmentProject => ({
  id: ProjectId.make(id),
  environmentId: EnvironmentId.make("one"),
  title: id,
  workspaceRoot: `/repo/${id}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-09-13T07:00:00.000Z",
  updatedAt: "2026-09-13T07:00:00.000Z",
  scripts: [],
});

type TestShell = ReturnType<typeof threadShell> & { readonly budget?: object };

const live = (...threads: ReadonlyArray<TestShell>) => ({
  status: "live",
  snapshot: Option.some({ threads }),
});

function definition(
  slug: string,
  fields: Pick<PinTagDefinition, "alert"> & Partial<Pick<PinTagDefinition, "sound" | "remind">>,
): PinTagDefinition {
  return { ...PLAIN_PIN_TAG_DEFINITION, slug, label: slug, ...fields };
}

const key = (environmentId: string, threadId: string) =>
  scopedThreadKey({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  });

/**
 * The shared chip list supplies only a reminder's members and their order: whether a member is
 * owed is judged from the shell the coordinator observed, so the chip never says it.
 */
function chip(
  slug: string,
  members: ReadonlyArray<string>,
  options: { snoozed?: ReadonlyArray<string>; working?: ReadonlyArray<string> } = {},
) {
  return {
    slug,
    definition: definition(slug, { alert: "normal" }),
    members,
    rows: members,
    working: options.working ?? [],
    snoozed: options.snoozed ?? [],
    attention: members.filter((member) => !options.working?.includes(member)),
    shown: members.length,
    owed: [],
    entryKeys: members,
  };
}

/** Replaces `navigator.locks` for one test; `undefined` is a client without Web Locks. */
function stubNavigatorLocks(value: unknown): Disposable {
  Object.defineProperty(navigator, "locks", { value, configurable: true });
  return { [Symbol.dispose]: () => void Reflect.deleteProperty(navigator, "locks") };
}

function fakeLocks() {
  type Request = {
    readonly name: string;
    readonly options: { readonly signal?: AbortSignal };
    released: boolean;
    grant: () => void;
  };
  const requests: Request[] = [];
  const locks = {
    request: vi.fn(
      (name: string, options: { readonly signal?: AbortSignal }, callback: () => Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          const entry: Request = {
            name,
            options,
            released: false,
            grant: () =>
              void callback().then(() => {
                entry.released = true;
                resolve();
              }),
          };
          requests.push(entry);
          options.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    ),
  };
  return { locks, requests };
}

// The mocked modules read `state` and the focus flag, so every test resets them before starting.
function setup() {
  vi.clearAllMocks();
  state.sound.mockImplementation(async () => true);
  const stack = new AsyncDisposableStack();
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentProjects.projectsAtom, [project("project"), project("other")]),
    ],
  });
  stack.defer(() => registry.dispose());
  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  stack.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }));
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one"]);
  registry.set(shellAtom("one"), live());
  registry.set(shellAtom("two"), live());
  registry.set(chipsAtom, []);
  registry.set(catalogsAtom, new Map());
  focused = false;
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible"));
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  let stop: (() => void) | null = null;
  const stopOnce = () => {
    const current = stop;
    stop = null;
    current?.();
  };
  return {
    /** Starts the service; `stop()` is the teardown a test may call itself. */
    start() {
      stop = startThreadNotifications(registry, router);
      stack.defer(stopOnce);
    },
    stop: stopOnce,
    /** Resolves once an alert the update raised is out: alerts wait for the loaded texts. */
    async shells(environmentId: string, ...threads: Array<TestShell>) {
      registry.set(shellAtom(environmentId), live(...threads));
      await getMessages();
    },
    shellState: (environmentId: string, value: unknown) =>
      registry.set(shellAtom(environmentId), value),
    setEnvironmentIds: (ids: ReadonlyArray<string>) => registry.set(environmentIdsAtom, ids),
    catalog(environmentId: string, ...definitions: PinTagDefinition[]) {
      registry.set(
        catalogsAtom,
        new Map([...registry.get(catalogsAtom), [environmentId, definitions]]),
      );
    },
    chips: (...chips: ReadonlyArray<ReturnType<typeof chip>>) => registry.set(chipsAtom, chips),
    openThread(environmentId: string, threadId: string) {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings() {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

type App = ReturnType<typeof setup>;

/** A pinned thread of `slug`, already waiting on the user when the service starts. */
function owedPinned(app: App, pinClass: PinTagDefinition, environmentId = "one", ids = ["a"]) {
  app.catalog(environmentId, pinClass);
  void app.shells(
    environmentId,
    ...ids.map((id) => threadShell(id, { phase: "asking", tags: [pinTagOf(pinClass.slug)] })),
  );
  const keys = ids.map((id) => key(environmentId, id));
  app.chips(chip(pinClass.slug, keys));
  return keys;
}

/** The thread's last visit, kept on this device only (`useUiStateStore`); undone on dispose. */
function localVisit(environmentId: string, threadId: string, visitedAt: number): Disposable {
  const visitKey = key(environmentId, threadId);
  useUiStateStore.setState((current) => ({
    threadLastVisitedAtById: {
      ...current.threadLastVisitedAtById,
      [visitKey]: new Date(visitedAt).toISOString(),
    },
  }));
  return {
    [Symbol.dispose]: () =>
      useUiStateStore.setState((current) => {
        const { [visitKey]: _gone, ...rest } = current.threadLastVisitedAtById;
        return { threadLastVisitedAtById: rest };
      }),
  };
}

function fakeClock() {
  return fakeTimers({ now: BASE });
}

const soundCalls = () => state.sound.mock.calls.map(([sound]) => sound);
const sentTitles = () => TestNotification.sent.map(({ title }) => title);

describe("alerts by pin class", () => {
  async function raise(app: App, options: { tags?: ReadonlyArray<string>; pinned?: boolean }) {
    await app.shells("one", threadShell("t", { ...options, phase: "working" }));
    app.start();
    await app.shells("one", threadShell("t", { ...options, phase: "asking" }));
  }

  it("alerts an unpinned thread as normal, with today's input sound", async () => {
    await using app = setup();
    state.mode = "notifications-and-sound";
    await raise(app, { pinned: false });
    expect(soundCalls()).toEqual(["input"]);
    expect(sentTitles()).toEqual(["Input needed"]);
  });

  it.each([
    ["over", "Over its budget"],
    ["late", "Past its due date"],
    ["stopped", "Stopped by its budget"],
  ])("names a budget alert of the kind %s", async (kind, title) => {
    await using app = setup();
    const budget = { alerts: { [kind]: { key: `budget:${kind}`, at: SHELL_NOW } } };
    await app.shells("one", threadShell("t"));
    app.start();
    await app.shells("one", { ...threadShell("t"), budget });
    expect(sentTitles()).toEqual([title]);
  });

  it("leaves the ring to Mail only for alerts going to the mailbox on this client", async () => {
    await using app = setup();
    state.mode = "notifications-and-sound";
    const alerted = (mailbox: string) => ({
      ...threadShell("t"),
      budget: { alerts: { over: { key: mailbox, at: SHELL_NOW, mailbox } } },
    });
    await app.shells("one", threadShell("t"));
    app.start();
    await app.shells("one", alerted("one"));
    expect(sentTitles()).toEqual([]);
    expect(soundCalls()).toEqual([]);
    await app.shells("one", alerted("two"));
    expect(sentTitles()).toEqual(["Over its budget"]);
    expect(soundCalls()).toEqual(["input"]);
  });

  it("alerts a thread of a class its own node's catalog lacks as the plain pin class", async () => {
    await using app = setup();
    state.mode = "notifications-and-sound";
    app.catalog("one", definition("hush", { alert: "quiet" }));
    app.catalog("two", definition("other", { alert: "normal" }));
    app.setEnvironmentIds(["one", "two"]);
    await app.shells("two", threadShell("t", { tags: [pinTagOf("hush")] }));
    app.start();
    await app.shells("two", threadShell("t", { phase: "asking", tags: [pinTagOf("hush")] }));
    // `hush` is quiet on node one, but this thread lives on node two, which does not know it.
    expect(soundCalls()).toEqual(["input"]);
    expect(sentTitles()).toEqual(["Input needed"]);
  });

  it("alerts a thread on a node with no catalog as the plain pin class", async () => {
    await using app = setup();
    state.mode = "notifications-and-sound";
    app.catalog("two", definition("hush", { alert: "quiet" }));
    await raise(app, { tags: [pinTagOf("hush")] });
    expect(soundCalls()).toEqual(["input"]);
  });

  it("reads each thread against its own node's catalog when two nodes define a class differently", async () => {
    await using app = setup();
    state.mode = "notifications-and-sound";
    app.catalog("one", definition("shared", { alert: "quiet" }));
    app.catalog("two", definition("shared", { alert: "normal", sound: "knock" }));
    app.setEnvironmentIds(["one", "two"]);
    const tags = [pinTagOf("shared")];
    await app.shells("one", threadShell("t", { tags }));
    await app.shells("two", threadShell("t", { tags }));
    app.start();
    await app.shells("one", threadShell("t", { phase: "asking", tags }));
    expect(soundCalls()).toEqual([]);
    await app.shells("two", threadShell("t", { phase: "asking", tags }));
    expect(soundCalls()).toEqual(["knock"]);
  });

  describe("quiet", () => {
    const quiet = definition("hush", { alert: "quiet", sound: "bell" });

    it("plays no sound and shows no desktop notification", async () => {
      await using app = setup();
      state.mode = "notifications-and-sound";
      app.catalog("one", quiet);
      await raise(app, { tags: [pinTagOf("hush")] });
      expect(soundCalls()).toEqual([]);
      expect(TestNotification.sent).toEqual([]);
    });

    it("shows no toast", async () => {
      await using app = setup();
      state.mode = "notifications-and-sound";
      state.inApp = true;
      focused = true;
      app.catalog("one", quiet);
      await raise(app, { tags: [pinTagOf("hush")] });
      expect(state.toast).not.toHaveBeenCalled();
    });

    it("stays silent for a completion too", async () => {
      await using app = setup();
      state.mode = "notifications-and-sound";
      state.inApp = true;
      app.catalog("one", quiet);
      const tags = [pinTagOf("hush")];
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "completed", tags }));
      expect(soundCalls()).toEqual([]);
      expect(TestNotification.sent).toEqual([]);
      expect(state.toast).not.toHaveBeenCalled();
    });
  });

  describe("normal", () => {
    it.each([
      ["chime", "chime"],
      ["bell", "bell"],
      ["alarm", "alarm"],
      ["knock", "knock"],
      ["default", "input"],
    ] as const)("plays the class sound %s as %s for an input alert", async (sound, played) => {
      await using app = setup();
      state.mode = "sound";
      app.catalog("one", definition("ping", { alert: "normal", sound }));
      await raise(app, { tags: [pinTagOf("ping")] });
      expect(soundCalls()).toEqual([played]);
    });

    it("plays today's completion sound for a completion of a class with the default sound", async () => {
      await using app = setup();
      state.mode = "sound";
      app.catalog("one", definition("ping", { alert: "normal", sound: "default" }));
      const tags = [pinTagOf("ping")];
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "completed", tags }));
      expect(soundCalls()).toEqual(["completion"]);
    });

    it("plays the class sound for a completion too", async () => {
      await using app = setup();
      state.mode = "sound";
      app.catalog("one", definition("ping", { alert: "normal", sound: "alarm" }));
      const tags = [pinTagOf("ping")];
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "completed", tags }));
      expect(soundCalls()).toEqual(["alarm"]);
    });

    it("plays nothing for sound none but still shows the desktop notification", async () => {
      await using app = setup();
      state.mode = "notifications-and-sound";
      app.catalog("one", definition("ping", { alert: "normal", sound: "none" }));
      await raise(app, { tags: [pinTagOf("ping")] });
      expect(soundCalls()).toEqual([]);
      expect(sentTitles()).toEqual(["Input needed"]);
    });

    it("plays nothing for sound none but still toasts in the foreground", async () => {
      await using app = setup();
      state.mode = "notifications-and-sound";
      state.inApp = true;
      focused = true;
      app.catalog("one", definition("ping", { alert: "normal", sound: "none" }));
      await raise(app, { tags: [pinTagOf("ping")] });
      expect(soundCalls()).toEqual([]);
      expect(state.toast).toHaveBeenCalledTimes(1);
    });

    it("toasts without a sticky timeout", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      app.catalog("one", definition("ping", { alert: "normal" }));
      await raise(app, { tags: [pinTagOf("ping")] });
      expect(state.toast).toHaveBeenCalledTimes(1);
      expect(state.toast.mock.calls[0]![0]).not.toHaveProperty("timeout");
    });
  });

  describe("notification mode off", () => {
    it.each(["quiet", "normal", "urgent"] as const)(
      "plays no sound and shows no desktop notification for a %s class",
      async (alert) => {
        await using app = setup();
        state.mode = "off";
        state.inApp = true;
        app.catalog("one", definition("ping", { alert, sound: "bell" }));
        await raise(app, { tags: [pinTagOf("ping")] });
        expect(soundCalls()).toEqual([]);
        expect(TestNotification.sent).toEqual([]);
      },
    );

    it("plays no sound and shows no desktop notification for an owed urgent thread", async () => {
      await using app = setup();
      state.mode = "off";
      state.inApp = true;
      app.catalog("one", definition("ping", { alert: "urgent", sound: "bell" }));
      await raise(app, { tags: [pinTagOf("ping")] });
      expect(soundCalls()).toEqual([]);
      expect(TestNotification.sent).toEqual([]);
    });

    it("still toasts an urgent owed thread in the foreground, without sound", async () => {
      await using app = setup();
      state.mode = "off";
      state.inApp = true;
      focused = true;
      app.catalog("one", definition("ping", { alert: "urgent", sound: "bell" }));
      await raise(app, { tags: [pinTagOf("ping")] });
      expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0 }));
      expect(soundCalls()).toEqual([]);
    });
  });
});

describe("urgent alerts", () => {
  const urgent = definition("incident", { alert: "urgent", sound: "alarm", remind: "off" });
  const tags = [pinTagOf("incident")];
  const owedKey = key("one", "t");

  /**
   * Starts with `t` working, then has it ask. The shell says whether it is owed: the request is
   * owed unless the thread was visited after it.
   */
  async function ask(app: App, options: { owed: boolean }) {
    app.catalog("one", urgent);
    app.chips(chip("incident", [owedKey]));
    await app.shells("one", threadShell("t", { tags }));
    app.start();
    await app.shells(
      "one",
      threadShell("t", {
        phase: "asking",
        tags,
        ...(options.owed ? {} : { visitedAt: SEEN_AT }),
      }),
    );
  }

  describe("while the thread is owed", () => {
    it("adds a sticky toast with no timeout", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      await ask(app, { owed: true });
      expect(state.toast).toHaveBeenCalledTimes(1);
      expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0 }));
    });

    it("shows a background desktop notification that requires interaction and counts in the badge", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      expect(TestNotification.sent).toHaveLength(1);
      expect(TestNotification.sent[0]!.options.requireInteraction).toBe(true);
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });

    it("keeps the desktop notification when the window gets focus", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      window.dispatchEvent(new Event("focus"));
      expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });

    it("keeps the desktop notification when the badge is cleared", async () => {
      await using app = setup();
      let clearBadge = () => {};
      using _bridge = stubGlobal("desktopBridge", {
        onNotificationBadgeClear: (callback: () => void) => {
          clearBadge = callback;
          return () => {};
        },
        revealWindow: async () => undefined,
      });
      await ask(app, { owed: true });
      clearBadge();
      expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });

    it("closes the desktop notification and drops the badge when it is clicked", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      const notification = TestNotification.sent[0]!;
      notification.dispatchEvent(new Event("click"));
      expect(notification.close).toHaveBeenCalled();
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: EnvironmentId.make("one"), threadId: "t" },
      });
      expect(state.badge).toHaveBeenLastCalledWith(0);
    });

    it("closes the desktop notification and drops the badge when the route resolves to the thread", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      app.openThread("one", "other");
      expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
      app.openThread("one", "t");
      expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(0);
    });

    it("closes the sticky toast when the route resolves to the thread", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      state.toast.mockReturnValue("sticky-toast");
      await ask(app, { owed: true });
      app.openThread("one", "t");
      expect(state.closeToast).toHaveBeenCalledWith("sticky-toast");
    });

    it("closes the desktop notification and drops the badge when the thread is visited on any device", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      await app.shells("one", threadShell("t", { phase: "asking", tags, visitedAt: SEEN_AT }));
      expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(0);
    });

    it("closes the desktop notification and drops the badge when the request resolves", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      await app.shells("one", threadShell("t", { phase: "working", tags }));
      expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(0);
    });

    it("closes the desktop notification when a visit this device made passes the request, on a server that sends no visit", async () => {
      await using app = setup();
      app.catalog("one", urgent);
      app.chips(chip("incident", [owedKey]));
      await app.shells("one", threadShell("t", { tags, omitVisit: true }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "asking", tags, omitVisit: true }));
      expect(TestNotification.sent).toHaveLength(1);
      using _visit = localVisit("one", "t", SEEN_AT);
      // A local visit alone wakes nothing: the next chip list or shell update sweeps.
      app.chips(chip("incident", [owedKey]));
      expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(0);
    });

    it("keeps the desktop notification when only this device visited but the server sends a visit", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      using _visit = localVisit("one", "t", SEEN_AT);
      app.chips(chip("incident", [owedKey]));
      expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });

    it("keeps the desktop notification while a chip update leaves the thread owed on its shell", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      app.chips(chip("incident", [owedKey, key("one", "other")]));
      expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });

    it("keeps the desktop notification when another thread changes on the shell", async () => {
      await using app = setup();
      await ask(app, { owed: true });
      await app.shells(
        "one",
        threadShell("t", { phase: "asking", tags }),
        threadShell("other", { tags }),
      );
      expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });

    it("closes the sticky toast when the thread is visited on any device", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      state.toast.mockReturnValue("sticky-toast");
      await ask(app, { owed: true });
      expect(state.closeToast).not.toHaveBeenCalled();
      await app.shells("one", threadShell("t", { phase: "asking", tags, visitedAt: SEEN_AT }));
      expect(state.closeToast).toHaveBeenCalledWith("sticky-toast");
    });

    it("closes the sticky toast when the request resolves", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      state.toast.mockReturnValue("sticky-toast");
      await ask(app, { owed: true });
      await app.shells("one", threadShell("t", { phase: "working", tags }));
      expect(state.closeToast).toHaveBeenCalledWith("sticky-toast");
    });

    it("keeps the sticky toast while a chip update leaves the thread owed on its shell", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      state.toast.mockReturnValue("sticky-toast");
      await ask(app, { owed: true });
      app.chips(chip("incident", [owedKey]));
      expect(state.closeToast).not.toHaveBeenCalled();
    });

    it("alerts stickily when the shell gains the request before the chip list has caught up", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      app.catalog("one", urgent);
      // The chip list still shows the thread working, with nothing owed.
      app.chips(chip("incident", [owedKey], { working: [owedKey] }));
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "asking", tags }));
      expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0 }));
    });

    it("alerts a background desktop notification that needs interaction before the chip list has caught up", async () => {
      await using app = setup();
      app.catalog("one", urgent);
      app.chips(chip("incident", [owedKey], { working: [owedKey] }));
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "asking", tags }));
      expect(TestNotification.sent[0]!.options.requireInteraction).toBe(true);
      expect(state.badge).toHaveBeenLastCalledWith(1);
    });
  });

  describe("while the thread is not owed", () => {
    it("toasts a completion with no sticky timeout", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      app.catalog("one", urgent);
      app.chips(chip("incident", [owedKey]));
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "completed", tags }));
      expect(state.toast).toHaveBeenCalledTimes(1);
      expect(state.toast.mock.calls[0]![0]).not.toHaveProperty("timeout");
    });

    it("toasts an input alert with no sticky timeout when the chips do not owe it", async () => {
      await using app = setup();
      state.inApp = true;
      focused = true;
      await ask(app, { owed: false });
      expect(state.toast).toHaveBeenCalledTimes(1);
      expect(state.toast.mock.calls[0]![0]).not.toHaveProperty("timeout");
    });

    it("shows a transient desktop notification that the window focus closes", async () => {
      await using app = setup();
      app.catalog("one", urgent);
      app.chips(chip("incident", [owedKey]));
      await app.shells("one", threadShell("t", { tags }));
      app.start();
      await app.shells("one", threadShell("t", { phase: "completed", tags }));
      const notification = TestNotification.sent[0]!;
      expect(notification.options.requireInteraction).toBe(false);
      expect(state.badge).toHaveBeenLastCalledWith(1);
      window.dispatchEvent(new Event("focus"));
      expect(notification.close).toHaveBeenCalled();
      expect(state.badge).toHaveBeenLastCalledWith(0);
    });

    it("plays the class sound like a normal alert", async () => {
      await using app = setup();
      state.mode = "sound";
      await ask(app, { owed: false });
      expect(soundCalls()).toEqual(["alarm"]);
    });
  });

  it("closes a normal desktop notification on window focus, unlike an urgent one", async () => {
    await using app = setup();
    app.catalog("one", definition("ping", { alert: "normal" }));
    await app.shells("one", threadShell("t", { tags: [pinTagOf("ping")] }));
    app.start();
    await app.shells("one", threadShell("t", { phase: "asking", tags: [pinTagOf("ping")] }));
    const notification = TestNotification.sent[0]!;
    expect(notification.options.requireInteraction).toBe(false);
    window.dispatchEvent(new Event("focus"));
    expect(notification.close).toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);
  });
});

describe("the pin reminder", () => {
  const ping = definition("ping", { alert: "normal", sound: "default", remind: "5m" });

  it("plays no sound at start, then exactly one input sound after five minutes", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, ping);
    app.start();
    expect(soundCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(soundCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(soundCalls()).toEqual(["input"]);
  });

  it("follows this tab's project filter: silent outside it, a whole interval after it widens", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, ping);
    app.start();
    const filter = (...keys: string[]) =>
      useUiStateStore.setState({ sidebarProjectScopeKeys: keys });

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    filter("one:/repo/other");
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(soundCalls()).toEqual([]);

    filter("one:/repo/other", "one:/repo/project");
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(soundCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(soundCalls()).toEqual(["input"]);
  });

  it("plays the class sound when it is not the default", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, definition("ping", { alert: "urgent", sound: "knock", remind: "5m" }));
    app.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(soundCalls()).toEqual(["knock"]);
  });

  it("asks again five minutes after the sound played", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, ping);
    app.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sound).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(state.sound).toHaveBeenCalledTimes(3);
  });

  it("tries again five minutes later, not at once, when the sound did not play", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    state.sound.mockImplementation(async () => false);
    owedPinned(app, ping);
    app.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sound).toHaveBeenCalledTimes(2);
  });

  it("rings once per interval for two owed members of reminding classes", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    const first = key("one", "a");
    const second = key("one", "b");
    app.catalog("one", ping, definition("loud", { alert: "urgent", sound: "bell", remind: "5m" }));
    await app.shells(
      "one",
      threadShell("a", { phase: "asking", tags: [pinTagOf("ping")] }),
      threadShell("b", { phase: "asking", tags: [pinTagOf("loud")] }),
    );
    app.chips(chip("ping", [first]), chip("loud", [second]));
    app.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(soundCalls()).toEqual(["input"]);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(soundCalls()).toEqual(["input", "input"]);
  });

  it("stops when the only owed member is no longer owed", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, ping);
    app.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await app.shells(
      "one",
      threadShell("a", { phase: "asking", tags: [pinTagOf("ping")], visitedAt: SEEN_AT }),
    );
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(soundCalls()).toEqual([]);
  });

  it("stops when the only owed member's request resolves", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, ping);
    app.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await app.shells("one", threadShell("a", { phase: "working", tags: [pinTagOf("ping")] }));
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(soundCalls()).toEqual([]);
  });

  it("stops after a sound once the member is no longer owed", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, ping);
    app.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await app.shells(
      "one",
      threadShell("a", { phase: "asking", tags: [pinTagOf("ping")], visitedAt: SEEN_AT }),
    );
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(state.sound).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a quiet class", definition("ping", { alert: "quiet", sound: "default", remind: "5m" })],
    [
      "a class with sound none",
      definition("ping", { alert: "urgent", sound: "none", remind: "5m" }),
    ],
    [
      "a class with remind off",
      definition("ping", { alert: "urgent", sound: "default", remind: "off" }),
    ],
  ])("never reminds for an owed member of %s", async (_name, pinClass) => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    owedPinned(app, pinClass);
    app.start();
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(state.sound).not.toHaveBeenCalled();
  });

  it("pushes the next reminder to five minutes after a first alert of a reminding class that played", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    const bell = definition("ping", { alert: "normal", sound: "bell", remind: "5m" });
    const tags = [pinTagOf("ping")];
    app.catalog("one", bell);
    const owed = threadShell("a", { phase: "asking", tags });
    await app.shells("one", owed, threadShell("b", { tags }));
    app.chips(chip("ping", [key("one", "a"), key("one", "b")]));
    app.start();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await app.shells("one", owed, threadShell("b", { phase: "asking", tags }));
    await vi.advanceTimersByTimeAsync(0);
    expect(soundCalls()).toEqual(["bell"]);
    // Five minutes after the start would have been here; the alert moved it.
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(soundCalls()).toEqual(["bell"]);
    await vi.advanceTimersByTimeAsync(3 * MINUTE - 1);
    expect(soundCalls()).toEqual(["bell"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(soundCalls()).toEqual(["bell", "bell"]);
  });

  it("does not push the reminder back for a first alert whose sound did not play", async () => {
    using _timers = fakeClock();
    await using app = setup();
    using _locks = stubNavigatorLocks(undefined);
    state.mode = "sound";
    const tags = [pinTagOf("ping")];
    app.catalog("one", ping);
    const owed = threadShell("a", { phase: "asking", tags });
    await app.shells("one", owed, threadShell("b", { tags }));
    app.chips(chip("ping", [key("one", "a"), key("one", "b")]));
    app.start();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    state.sound.mockImplementationOnce(async () => false);
    await app.shells("one", owed, threadShell("b", { phase: "asking", tags }));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.sound).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(state.sound).toHaveBeenCalledTimes(2);
  });

  describe("stale environments", () => {
    it("drops the members of an environment whose shell is not live, so the only owed ones stop the reminder", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      app.shellState("one", {
        ...live(threadShell("a", { phase: "asking", tags: [pinTagOf("ping")] })),
        status: "cached",
      });
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("keeps ringing for the members of other environments that are still live", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      const tags = [pinTagOf("ping")];
      app.setEnvironmentIds(["one", "two"]);
      app.catalog("one", ping);
      app.catalog("two", ping);
      await app.shells("one", threadShell("a", { phase: "asking", tags }));
      await app.shells("two", threadShell("b", { phase: "asking", tags }));
      app.chips(chip("ping", [key("one", "a"), key("two", "b")]));
      app.start();
      app.shellState("one", {
        ...live(threadShell("a", { phase: "asking", tags })),
        status: "cached",
      });
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(soundCalls()).toEqual(["input"]);
    });

    it("starts the clock again from the reconnect when the environment goes live again", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      const tags = [pinTagOf("ping")];
      owedPinned(app, ping);
      app.start();
      app.shellState("one", {
        ...live(threadShell("a", { phase: "asking", tags })),
        status: "cached",
      });
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      await app.shells("one", threadShell("a", { phase: "asking", tags }));
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
      expect(state.sound).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(soundCalls()).toEqual(["input"]);
    });
  });

  describe("notification mode", () => {
    it("never reminds in a mode without sound", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "notifications";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("stops reminding when the mode is switched to off", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      state.mode = "off";
      app.changeSettings();
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("starts reminding when the mode is switched to one with sound", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "notifications";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      state.mode = "notifications-and-sound";
      app.changeSettings();
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
      expect(state.sound).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(soundCalls()).toEqual(["input"]);
    });
  });

  describe("snoozed members", () => {
    const snoozeEnd = BASE + 3 * MINUTE;
    const tags = [pinTagOf("ping")];
    const snoozedKey = key("one", "a");

    it("wakes on its own at the snooze end and judges the member again, with no sound at the snooze end itself", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      app.catalog("one", ping);
      await app.shells(
        "one",
        threadShell("a", {
          phase: "asking",
          tags,
          snoozedUntil: snoozeEnd,
          snoozedAt: BASE - MINUTE,
        }),
      );
      app.chips(chip("ping", [snoozedKey], { snoozed: [snoozedKey] }));
      app.start();
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
      // Still waiting once awake: it is owed from the snooze end, so it rings five minutes on.
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
      expect(state.sound).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(soundCalls()).toEqual(["input"]);
    });

    it("never rings for a snoozed member that no longer waits on the user when its snooze ends", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      app.catalog("one", ping);
      await app.shells(
        "one",
        threadShell("a", {
          phase: "working",
          tags,
          snoozedUntil: snoozeEnd,
          snoozedAt: BASE - MINUTE,
        }),
      );
      app.chips(chip("ping", [snoozedKey], { snoozed: [snoozedKey] }));
      app.start();
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("does not ring while the member is still snoozed", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      app.catalog("one", ping);
      await app.shells(
        "one",
        threadShell("a", {
          phase: "asking",
          tags,
          snoozedUntil: BASE + 60 * MINUTE,
          snoozedAt: BASE - MINUTE,
        }),
      );
      app.chips(chip("ping", [snoozedKey], { snoozed: [snoozedKey] }));
      app.start();
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("does not loop the clock for a member snoozed 30 days, which no timer can wait for", async () => {
      // A browser timer holds at most 2^31-1 ms (about 24.8 days); a longer delay fires at once.
      const MAX_TIMER = 2 ** 31 - 1;
      const LONG_WAIT = 24 * 60 * MINUTE;
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      using timeouts = vi.spyOn(globalThis, "setTimeout");
      state.mode = "sound";
      app.catalog("one", ping);
      await app.shells(
        "one",
        threadShell("a", {
          phase: "asking",
          tags,
          snoozedUntil: BASE + 30 * 24 * 60 * MINUTE,
          snoozedAt: BASE - MINUTE,
        }),
      );
      app.chips(chip("ping", [snoozedKey], { snoozed: [snoozedKey] }));
      app.start();
      await vi.advanceTimersByTimeAsync(1_000);
      const delays = timeouts.mock.calls.map(([, delay]) => delay ?? 0);
      // The reminder asks for no delay a timer cannot hold ...
      expect(delays.filter((delay) => delay > MAX_TIMER).length).toBe(0);
      // ... and does not set its long wait again and again as the timer fires early.
      expect(delays.filter((delay) => delay > LONG_WAIT).length).toBeLessThanOrEqual(1);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("waits out a 30-day snooze in capped wakes, ringing nothing until it ends", async () => {
      const MAX_TIMER = 2 ** 31 - 1;
      const SNOOZE = 30 * 24 * 60 * MINUTE;
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      using timeouts = vi.spyOn(globalThis, "setTimeout");
      state.mode = "sound";
      app.catalog("one", ping);
      await app.shells(
        "one",
        threadShell("a", {
          phase: "asking",
          tags,
          snoozedUntil: BASE + SNOOZE,
          snoozedAt: BASE - MINUTE,
        }),
      );
      app.chips(chip("ping", [snoozedKey], { snoozed: [snoozedKey] }));
      app.start();
      // The app's own timers (connection retries) would all run through a 30-day advance, so the
      // clock jumps to each wake and runs only the reminder's own timer callback.
      const longWaits = () =>
        timeouts.mock.calls.filter(([, delay]) => (delay ?? 0) > 60 * MINUTE) as Array<
          [() => void, number]
        >;
      expect(longWaits().map(([, delay]) => delay)).toEqual([MAX_TIMER]);
      // A capped wake derives again and waits for what is left of the snooze.
      vi.setSystemTime(BASE + MAX_TIMER);
      longWaits()[0]![0]();
      expect(longWaits().map(([, delay]) => delay)).toEqual([MAX_TIMER, SNOOZE - MAX_TIMER]);
      expect(state.sound).not.toHaveBeenCalled();
      // The snooze ends: the thread is owed from then, so it rings five minutes on, not before.
      vi.setSystemTime(BASE + SNOOZE);
      longWaits()[1]![0]();
      expect(longWaits()).toHaveLength(2);
      expect(state.sound).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
      expect(state.sound).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(soundCalls()).toEqual(["input"]);
    });
  });

  describe("the reminder lock", () => {
    it("is requested on the first audio unlock gesture, not before, and only once", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      expect(locks.request).not.toHaveBeenCalled();
      document.dispatchEvent(new Event("pointerdown"));
      expect(locks.request).toHaveBeenCalledTimes(1);
      expect(locks.request).toHaveBeenCalledWith(
        "t3-pin-reminder",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
        expect.any(Function),
      );
      document.dispatchEvent(new Event("pointerdown"));
      document.dispatchEvent(new Event("keydown"));
      expect(locks.request).toHaveBeenCalledTimes(1);
    });

    it("is requested by a keydown gesture as well", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      document.dispatchEvent(new Event("keydown"));
      expect(locks.request).toHaveBeenCalledTimes(1);
    });

    it("is requested at once in the desktop app", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      using _bridge = stubGlobal("desktopBridge", {});
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      expect(locks.request).toHaveBeenCalledTimes(1);
      expect(locks.request.mock.calls[0]![0]).toBe("t3-pin-reminder");
    });

    it("keeps a tab that does not hold the lock silent", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      document.dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("keeps a tab silent that never asked for the lock", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("rings the reminder once the tab is granted the lock", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks, requests } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      document.dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
      requests[0]!.grant();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(soundCalls()).toEqual(["input"]);
    });

    it("rings in every tab when the browser has no Web Locks", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(soundCalls()).toEqual(["input"]);
    });
  });

  describe("teardown", () => {
    it("clears the timer so nothing rings afterwards", async () => {
      using _timers = fakeClock();
      await using app = setup();
      using _locks = stubNavigatorLocks(undefined);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      app.stop();
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(state.sound).not.toHaveBeenCalled();
    });

    it("releases the held lock and aborts the request", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks, requests } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      document.dispatchEvent(new Event("pointerdown"));
      requests[0]!.grant();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(requests[0]!.released).toBe(false);
      app.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests[0]!.released).toBe(true);
      expect(requests[0]!.options.signal?.aborted).toBe(true);
    });

    it("withdraws a lock request that was never granted", async () => {
      using _timers = fakeClock();
      await using app = setup();
      const { locks, requests } = fakeLocks();
      using _locks = stubNavigatorLocks(locks);
      state.mode = "sound";
      owedPinned(app, ping);
      app.start();
      document.dispatchEvent(new Event("pointerdown"));
      app.stop();
      expect(requests[0]!.options.signal?.aborted).toBe(true);
    });
  });
});
