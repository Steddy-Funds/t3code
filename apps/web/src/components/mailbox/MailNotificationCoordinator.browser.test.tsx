import type { MailboxView } from "@t3tools/client-runtime/state/mailbox";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthSessionState,
  EnvironmentId,
  MailId,
  type MailSummary,
} from "@t3tools/contracts";
import { type ClientSettingsPatch, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  persistClientSettingsPatch,
} from "~/hooks/useSettings";
import { type DesktopMailAccess, desktopMailShownAtom, getDesktopId } from "~/mailboxDevices";
import type { MailboxState } from "~/state/mailbox";
import { environmentSession } from "~/state/session";

import { fakeTimers, stubGlobal } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { startMailNotifications } from "./MailNotificationCoordinator";

const ONE = EnvironmentId.make("environment:mail-one");
const TWO = EnvironmentId.make("environment:mail-two");
const MAIL_A = MailId.make("00000000-0000-4000-8000-000000000001");
const MAIL_B = MailId.make("00000000-0000-4000-8000-000000000002");

function mail(
  id: MailId,
  title: string,
  status: MailSummary["status"],
  overrides: Partial<MailSummary> = {},
): MailSummary {
  return {
    id,
    revision: 1,
    kind: "decision",
    title,
    origin: {
      arrivedOver: { via: "this_machine", machine: "Desk" },
      claimed: {
        environmentId: ONE,
        machine: "Desk",
        origin: "internal",
        thread: { threadId: "thread:1" as never, title: "release-bot" },
      },
    },
    sentAt: "2026-12-25T10:00:00.000Z",
    queuedAt: "2026-12-25T11:00:00.000Z",
    status,
    opened: false,
    questionCount: 1,
    fileCount: 0,
    ...overrides,
  };
}

function ready(
  mails: ReadonlyArray<MailSummary>,
  environmentId: EnvironmentId = ONE,
  notifications?: MailboxView["notifications"],
): Extract<MailboxState, { state: "ready" }> {
  const view: MailboxView = {
    ...(notifications ? { notifications } : {}),
    now: "2026-12-25T12:00:00.000Z",
    mails,
    icons: {},
    counts: { open: mails.filter((item) => item.status.state === "open").length, incoming: 0 },
    closedRevision: 0,
    stuck: [],
  };
  return { state: "ready", environmentId, name: "Desk", away: null, view };
}

class TestNotification extends EventTarget {
  static permission = "granted";
  static autoShow = true;
  static throwOnConstruct = false;
  static requestPermission: (() => Promise<NotificationPermission>) | undefined;
  static sent: Array<TestNotification> = [];
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    if (TestNotification.throwOnConstruct) throw new Error("notifications unavailable");
    TestNotification.sent.push(this);
    if (TestNotification.autoShow) {
      queueMicrotask(() => {
        if (this.close.mock.calls.length === 0) this.dispatchEvent(new Event("show"));
      });
    }
  }
}

function sessionFor(access: DesktopMailAccess): AsyncResult.AsyncResult<AuthSessionState, never> {
  if (access === "pending") return AsyncResult.initial(true);
  const scopes =
    access === "allowed" ? [AuthOrchestrationOperateScope] : [AuthOrchestrationReadScope];
  return AsyncResult.success({
    authenticated: true,
    auth: {
      policy: "desktop-managed-local",
      bootstrapMethods: [],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
    scopes,
    permissions: scopes,
    sessionId: AuthSessionId.make("session-1"),
  });
}

function setup(
  initialSettings: ClientSettingsPatch = { notificationMode: "notifications" },
  initialAccess: DesktopMailAccess = "allowed",
) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  const sessionAtom = Atom.make(sessionFor(initialAccess)).pipe(Atom.keepAlive);
  stack.use(vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom));
  const mailboxAtom = Atom.make<MailboxState>({ state: "loading" }).pipe(Atom.keepAlive);
  const shown: number[] = [];
  const opened: number[] = [];
  const unable: number[] = [];
  const alertsBlocked: boolean[] = [];
  stack.defer(
    registry.subscribe(desktopMailShownAtom, (receipt) => {
      if (receipt) shown.push(...receipt.shown);
      if (receipt?.opened) opened.push(...receipt.opened);
      if (receipt?.unable) unable.push(...receipt.unable);
      if (receipt?.alertsBlocked !== undefined) alertsBlocked.push(receipt.alertsBlocked);
    }),
  );
  const routeListeners = new Set<() => void>();
  const navigate = vi.fn(() => Promise.resolve());
  const playSound = vi.fn(async () => true);
  let toastSeq = 0;
  let openMailId: MailId | undefined;
  let focused = false;
  TestNotification.sent = [];
  TestNotification.autoShow = true;
  TestNotification.throwOnConstruct = false;
  TestNotification.requestPermission = undefined;

  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...initialSettings });
  stack.defer(() => __resetClientSettingsPersistenceForTests());
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible"));
  const toastAdd = vi
    .spyOn(toastManager, "add")
    .mockImplementation(() => `toast-${(toastSeq += 1)}`);
  const toastClose = vi.spyOn(toastManager, "close").mockImplementation(() => undefined);
  stack.use(toastAdd);
  stack.use(toastClose);

  const router = {
    navigate,
    get state() {
      return {
        matches: openMailId === undefined ? [] : [{ params: { mailId: openMailId } }],
      };
    },
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;

  return {
    shown,
    opened,
    unable,
    alertsBlocked,
    navigate,
    playSound,
    toastAdd,
    toastClose,
    setFocused: (next: boolean) => {
      focused = next;
    },
    setAccess: (next: DesktopMailAccess) => {
      registry.set(sessionAtom, sessionFor(next));
    },
    start: () => {
      stack.defer(startMailNotifications(registry, router, mSource, { mailboxAtom, playSound }));
    },
    push: (next: MailboxState) => {
      registry.set(mailboxAtom, next);
    },
    openMail: (mailId: MailId | undefined) => {
      openMailId = mailId;
      for (const listener of routeListeners) listener();
    },
    patchSettings: async (patch: ClientSettingsPatch) => {
      await persistClientSettingsPatch(patch, async () => undefined);
    },
    [Symbol.dispose]: () => {
      stack.dispose();
      registry.dispose();
    },
  };
}

describe("startMailNotifications", () => {
  const bridge = {
    onMailPresence: () => () => {},
    onNotificationBadgeClear: () => () => {},
  };
  const assigned = (eventId: number) => {
    const id = getDesktopId();
    return ready([mail(MAIL_A, "A follow-up", { state: "open" })], ONE, {
      devices: [
        { kind: "desktop", id, name: "Studio", enabled: true, active: true, connected: true },
      ],
      hasApnsKey: false,
      desktopNotices: [{ deviceId: id, mailId: MAIL_A, eventId }],
    });
  };

  it("counts a follow-up as shown and opened only in the focused mail", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using app = setup();
    app.start();
    app.openMail(MAIL_A);
    app.setFocused(true);
    app.push(assigned(1));
    await vi.waitFor(() => expect(app.shown).toEqual([1]));
    expect(app.opened).toEqual([1]);
    expect(TestNotification.sent).toHaveLength(0);
    app.setFocused(false);
    app.push(assigned(2));
    await vi.waitFor(() => expect(app.shown).toEqual([1, 2]));
    expect(app.opened).toEqual([1]);
    expect(TestNotification.sent).toHaveLength(1);
  });

  it("repeats only the receipt when an already shown offer returns after reconnect", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using app = setup();
    app.start();
    const active = assigned(21);
    app.push(active);
    await vi.waitFor(() => expect(app.shown).toEqual([21]));
    app.push({ ...active, away: "reconnecting" });
    app.push(active);
    await vi.waitFor(() => expect(app.shown).toEqual([21, 21]));
    app.push({ ...active, away: "offline" });
    app.push(
      ready(active.view.mails, ONE, {
        devices: [],
        desktopNotices: [],
        hasApnsKey: false,
      }),
    );
    app.push(active);
    await vi.waitFor(() => expect(app.shown).toEqual([21, 21, 21]));
    expect(TestNotification.sent).toHaveLength(1);
  });

  it("waits for the session before falling back on desktop so arriving mail is shown once", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using app = setup(undefined, "pending");
    const notifications = { devices: [], hasApnsKey: false, desktopNotices: [] };
    app.push(ready([], ONE, notifications));
    app.start();
    app.push(ready([mail(MAIL_A, "A follow-up", { state: "open" })], ONE, notifications));
    expect(TestNotification.sent).toHaveLength(0);
    app.setAccess("allowed");
    expect(TestNotification.sent).toHaveLength(0);
    app.push(assigned(1));
    await vi.waitFor(() => expect(app.shown).toEqual([1]));
    expect(TestNotification.sent.map((item) => item.title)).toEqual(["A follow-up"]);
  });

  it("still alerts on new mail over a read-only desktop connection", () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using app = setup(undefined, "pending");
    const notifications = { devices: [], hasApnsKey: false, desktopNotices: [] };
    app.push(ready([], ONE, notifications));
    app.start();
    app.push(ready([mail(MAIL_A, "Read only", { state: "open" })], ONE, notifications));
    expect(TestNotification.sent).toHaveLength(0);
    app.setAccess("denied");
    expect(TestNotification.sent.map((item) => item.title)).toEqual(["Read only"]);
    expect(app.shown).toEqual([]);
  });

  it("on a server without receipts, only alerts on this desktop when enabled and in use", () => {
    using _bridge = stubGlobal("desktopBridge", {
      onMailPresence: () => () => {},
      onNotificationBadgeClear: () => () => {},
    });
    using app = setup();
    app.push(ready([], ONE, { devices: [], hasApnsKey: false }));
    app.start();
    const id = window.localStorage.getItem("t3.mailbox.desktopId")!;
    expect(id).toBeTruthy();
    const another = {
      kind: "desktop" as const,
      id: "00000000-0000-4000-8000-000000000003",
      name: "Other",
      active: true,
      enabled: true,
    };
    const push = (enabled: boolean, active: boolean, title: string) => {
      const arrived = mail(MAIL_A, title, { state: "open" });
      const notifications = {
        devices: [another, { ...another, id, name: "Here", enabled, active }],
        hasApnsKey: false,
      };
      app.push(ready([], ONE, notifications));
      app.push(ready([arrived], ONE, notifications));
    };
    push(false, true, "Disabled");
    push(true, false, "Away");
    push(true, true, "Here");
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Here"]);
  });

  it("on reconnect shows the newest three assigned mails once even on an idle desktop", async () => {
    using _bridge = stubGlobal("desktopBridge", {
      onMailPresence: () => () => {},
      onNotificationBadgeClear: () => () => {},
    });
    using app = setup();
    app.push(ready([], ONE, { devices: [], hasApnsKey: false }));
    app.start();
    const id = window.localStorage.getItem("t3.mailbox.desktopId")!;
    const waiting = Array.from({ length: 6 }, (_, index) =>
      mail(MailId.make(`00000000-0000-4000-8000-00000000000${index}`), `Mail ${index}`, {
        state: "open",
      }),
    );
    const state = ready(waiting, ONE, {
      devices: [
        { kind: "desktop", id, name: "Studio", enabled: true, active: false, connected: true },
      ],
      hasApnsKey: false,
      desktopNotices: waiting.map(({ id: mailId }, index) => ({
        mailId,
        deviceId: index === 5 ? "somewhere-else" : id,
        eventId: index + 1,
      })),
    });
    app.push(state);
    app.push({ ...state });
    expect(TestNotification.sent.map(({ title }) => title).toSorted()).toEqual([
      "Mail 2",
      "Mail 3",
      "Mail 4",
    ]);
    await vi.waitFor(() => expect(app.shown.toSorted()).toEqual([1, 2, 3, 4, 5]));
    TestNotification.permission = "denied";
    try {
      app.push(
        ready(waiting, ONE, {
          devices: [
            { kind: "desktop", id, name: "Studio", enabled: true, active: true, connected: true },
          ],
          hasApnsKey: false,
          desktopNotices: [{ deviceId: id, mailId: waiting[5]!.id, eventId: 6 }],
        }),
      );
      await app.patchSettings({ notificationMode: "notifications" });
      expect(app.shown).not.toContain(6);
    } finally {
      TestNotification.permission = "granted";
    }
  });

  it("keeps a tab quiet only for an active desktop, without replay on a switch", () => {
    using app = setup();
    const desktop = {
      kind: "desktop" as const,
      id: "00000000-0000-4000-8000-000000000003",
      name: "Studio",
      active: true,
      enabled: true,
    };
    const phone = {
      kind: "iphone" as const,
      id: "00000000-0000-4000-8000-000000000004",
      name: "Phone",
      hasToken: true,
      enabled: true,
    };
    const waiting = mail(MAIL_A, "Desktop", { state: "open" });
    const second = mail(MAIL_B, "Phone", { state: "open" });
    app.push(ready([]));
    app.start();
    app.push(ready([waiting], ONE, { devices: [desktop], hasApnsKey: true }));
    app.push(ready([waiting, second], ONE, { devices: [phone], hasApnsKey: true }));
    app.push(ready([waiting, second], ONE, { devices: [], hasApnsKey: false }));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Phone"]);
    app.push(ready([], ONE, { devices: [desktop], hasApnsKey: true }));
    app.push(ready([waiting], ONE, { devices: [{ ...desktop, active: false }], hasApnsKey: true }));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Phone", "Desktop"]);
    expect(app.playSound).not.toHaveBeenCalled();
    expect(app.toastAdd).not.toHaveBeenCalled();
  });

  it("skips mail already waiting at startup, notifies on new mail, and opens it on click", () => {
    using app = setup();
    const existing = mail(MAIL_A, "Already waiting", { state: "open" });
    app.push(ready([existing]));
    app.start();
    expect(TestNotification.sent).toHaveLength(0);
    expect(app.toastAdd).not.toHaveBeenCalled();

    const arrived = mail(MAIL_B, "Staging cutover", { state: "open" });
    app.push(ready([existing, arrived]));
    expect(TestNotification.sent).toHaveLength(1);
    expect(TestNotification.sent[0]?.title).toBe("Staging cutover");
    expect(TestNotification.sent[0]?.options.body).toBe("release-bot");
    expect(TestNotification.sent[0]?.options.silent).toBe(true);

    TestNotification.sent[0]?.dispatchEvent(new Event("click"));
    expect(app.navigate).toHaveBeenCalledWith({
      to: "/mailbox/$mailId",
      params: { mailId: MAIL_B },
    });
  });

  it("notifies on an agent reply or scheduled return, and stays quiet on Undo or Bring back now", () => {
    using app = setup();
    const until = "2026-12-25T14:00:00.000Z";
    const heldReply = mail(MAIL_A, "Deployment", {
      state: "held",
      outcome: "answered",
      undoUntil: "2026-12-25T12:00:10.000Z",
    });
    const delayed = mail(MAIL_B, "Release notes", { state: "delayed", until }, { opened: true });
    app.push(ready([heldReply, delayed]));
    app.start();

    app.push(
      ready([
        mail(MAIL_A, "Deployment", { state: "open" }),
        mail(MAIL_B, "Release notes", { state: "open" }, { opened: true }),
      ]),
    );
    expect(TestNotification.sent).toHaveLength(0);

    app.push(
      ready([
        mail(MAIL_A, "Deployment", {
          state: "closed",
          outcome: "answered",
          closedAt: "2026-12-25T12:05:00.000Z",
        }),
        mail(MAIL_B, "Release notes", { state: "delayed", until }, { opened: true }),
      ]),
    );
    app.push(
      ready([
        mail(MAIL_A, "Deployment", { state: "open" }, { queuedAt: "2026-12-25T13:00:00.000Z" }),
        mail(MAIL_B, "Release notes", { state: "open" }, { queuedAt: until, opened: true }),
      ]),
    );
    expect(TestNotification.sent.map((entry) => entry.title)).toEqual([
      "Deployment",
      "Release notes",
    ]);

    // A previously opened mail waking on schedule keeps its notice across unrelated updates.
    app.push(
      ready([
        mail(MAIL_A, "Deployment", { state: "open" }, { queuedAt: "2026-12-25T13:00:00.000Z" }),
        mail(MAIL_B, "Release notes", { state: "open" }, { queuedAt: until, opened: true }),
      ]),
    );
    expect(TestNotification.sent[1]?.close).not.toHaveBeenCalled();
  });

  it("stays silent for the mail open in the focused window and closes toasts when opened", () => {
    using app = setup({
      notificationMode: "notifications-and-sound",
      inAppNotificationsEnabled: true,
    });
    app.setFocused(true);
    app.openMail(MAIL_A);
    app.push(
      ready([
        mail(MAIL_A, "Open right here", {
          state: "closed",
          outcome: "answered",
          closedAt: "2026-12-25T12:05:00.000Z",
        }),
      ]),
    );
    app.start();

    app.push(ready([mail(MAIL_A, "Open right here", { state: "open" })]));
    expect(app.toastAdd).not.toHaveBeenCalled();
    expect(app.playSound).not.toHaveBeenCalled();
    expect(TestNotification.sent).toHaveLength(0);

    app.push(
      ready([
        mail(MAIL_A, "Open right here", { state: "open" }),
        mail(MAIL_B, "Needs approval", { state: "open" }),
      ]),
    );
    expect(app.playSound).toHaveBeenCalledWith("input", expect.any(Function));
    expect(app.toastAdd).toHaveBeenCalledTimes(1);
    const toast = app.toastAdd.mock.calls[0]?.[0] as {
      title: string;
      description: string;
      actionProps: { children: string; onClick: () => void };
    };
    expect(toast.title).toBe("Needs approval");
    expect(toast.description).toBe("release-bot");
    expect(toast.actionProps.children).toBe("Open mail");

    app.openMail(MAIL_B);
    expect(app.toastClose).toHaveBeenCalledWith("toast-1");
    toast.actionProps.onClick();
    expect(app.navigate).toHaveBeenCalledWith({
      to: "/mailbox/$mailId",
      params: { mailId: MAIL_B },
    });
  });

  it("respects settings, tracks while muted, and resets cleanly when the mailbox changes", async () => {
    using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false });
    app.setFocused(true);
    app.push(ready([]));
    app.start();

    app.push(ready([mail(MAIL_A, "Quiet mail", { state: "open" })]));
    expect(app.toastAdd).not.toHaveBeenCalled();
    expect(app.playSound).not.toHaveBeenCalled();
    expect(TestNotification.sent).toHaveLength(0);

    await app.patchSettings({
      notificationMode: "notifications-and-sound",
      inAppNotificationsEnabled: true,
    });
    expect(app.toastAdd).not.toHaveBeenCalled();
    expect(app.playSound).not.toHaveBeenCalled();

    app.push(ready([mail(MAIL_B, "Other machine mail", { state: "open" })], TWO));
    expect(app.toastAdd).not.toHaveBeenCalled();
    expect(app.playSound).not.toHaveBeenCalled();

    app.push(
      ready(
        [
          mail(MAIL_B, "Other machine mail", { state: "open" }),
          mail(MAIL_A, "Fresh on two", { state: "open" }),
        ],
        TWO,
      ),
    );
    expect(app.toastAdd).toHaveBeenCalledTimes(1);
    await app.patchSettings({ inAppNotificationsEnabled: false });
    expect(app.toastClose).toHaveBeenCalledWith("toast-1");
  });

  it("closes a pending desktop notification when opened elsewhere, disabled, or focused", async () => {
    using app = setup();
    app.push(ready([]));
    app.start();

    app.push(ready([mail(MAIL_A, "Read on phone", { state: "open" })]));
    const first = TestNotification.sent[0];
    expect(first).toBeDefined();

    app.push(ready([mail(MAIL_A, "Read on phone", { state: "open" }, { opened: true })]));
    expect(first?.close).toHaveBeenCalledTimes(1);

    app.push(
      ready([
        mail(MAIL_A, "Read on phone", { state: "open" }, { opened: true }),
        mail(MAIL_B, "Focus clears me", { state: "open" }),
      ]),
    );
    const second = TestNotification.sent[1];
    expect(second).toBeDefined();
    window.dispatchEvent(new Event("focus"));
    expect(second?.close).toHaveBeenCalledTimes(1);

    app.push(
      ready([
        mail(MAIL_A, "Read on phone", { state: "open" }, { opened: true }),
        mail(MAIL_B, "Focus clears me", {
          state: "closed",
          outcome: "answered",
          closedAt: "2026-12-25T12:10:00.000Z",
        }),
      ]),
    );
    app.push(
      ready([
        mail(MAIL_A, "Read on phone", { state: "open" }, { opened: true }),
        mail(MAIL_B, "Focus clears me", { state: "open" }),
      ]),
    );
    const third = TestNotification.sent[2];
    expect(third).toBeDefined();
    await app.patchSettings({ notificationMode: "sound" });
    expect(third?.close).toHaveBeenCalledTimes(1);
  });

  it("sequences desktop tags on Windows so replacement notices are not dropped", () => {
    using app = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    app.push(ready([]));
    app.start();

    app.push(ready([mail(MAIL_A, "First ping", { state: "open" })]));
    app.push(
      ready([
        mail(MAIL_A, "First ping", {
          state: "closed",
          outcome: "answered",
          closedAt: "2026-12-25T12:05:00.000Z",
        }),
      ]),
    );
    app.push(ready([mail(MAIL_A, "Second ping", { state: "open" })]));
    expect(TestNotification.sent).toHaveLength(2);
    expect(TestNotification.sent[0]?.options.tag).toMatch(/^m-[0-9a-f]{16}-1$/);
    expect(TestNotification.sent[1]?.options.tag).toMatch(/^m-[0-9a-f]{16}-2$/);
  });

  it("uses only the desktop device switch for registered desktop mail alerts, keeping mode for sound and non-registered clients", async () => {
    {
      using _bridge = stubGlobal("desktopBridge", bridge);
      using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false });
      app.start();
      app.setFocused(true);
      app.push(assigned(1));
      await vi.waitFor(() => expect(app.shown).toEqual([1]));
      expect(app.toastAdd).toHaveBeenCalledTimes(1);
      expect(app.playSound).not.toHaveBeenCalled();
      expect(app.alertsBlocked).toEqual([]);
      await app.patchSettings({ notificationMode: "off", inAppNotificationsEnabled: false });
      expect(app.toastClose).not.toHaveBeenCalled();

      app.setFocused(false);
      app.push(assigned(2));
      await vi.waitFor(() => expect(app.shown).toEqual([1, 2]));
      expect(TestNotification.sent).toHaveLength(1);
      expect(app.playSound).not.toHaveBeenCalled();
      await app.patchSettings({ notificationMode: "sound" });
      expect(TestNotification.sent[0]?.close).not.toHaveBeenCalled();

      app.push(assigned(3));
      await vi.waitFor(() => expect(app.shown).toEqual([1, 2, 3]));
      expect(TestNotification.sent).toHaveLength(2);
      expect(app.playSound).toHaveBeenCalledTimes(1);
    }

    {
      using _bridge = stubGlobal("desktopBridge", bridge);
      using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false }, "denied");
      const notifications = { devices: [], hasApnsKey: false, desktopNotices: [] };
      app.push(ready([], ONE, notifications));
      app.start();
      app.setFocused(true);
      app.push(ready([mail(MAIL_A, "Denied desktop", { state: "open" })], ONE, notifications));
      expect(app.toastAdd).not.toHaveBeenCalled();
      app.setFocused(false);
      app.push(
        ready(
          [
            mail(MAIL_A, "Denied desktop", { state: "open" }),
            mail(MAIL_B, "Denied background", { state: "open" }),
          ],
          ONE,
          notifications,
        ),
      );
      expect(TestNotification.sent).toHaveLength(0);
    }
  });

  it("shows nothing and clears pending notices when the registered desktop switch is off", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using app = setup({
      notificationMode: "notifications-and-sound",
      inAppNotificationsEnabled: true,
    });
    const id = getDesktopId();
    const state = (enabled: boolean, eventId: number) =>
      ready([mail(MAIL_A, "Switch test", { state: "open" })], ONE, {
        devices: [{ kind: "desktop", id, name: "Studio", enabled, active: true, connected: true }],
        hasApnsKey: false,
        desktopNotices: [{ deviceId: id, mailId: MAIL_A, eventId }],
      });
    app.start();
    app.setFocused(true);
    app.push(state(false, 1));
    await Promise.resolve();
    expect(app.toastAdd).not.toHaveBeenCalled();
    expect(app.playSound).not.toHaveBeenCalled();
    expect(app.shown).toEqual([]);

    app.setFocused(false);
    app.push(state(false, 2));
    await Promise.resolve();
    expect(TestNotification.sent).toHaveLength(0);
    expect(app.shown).toEqual([]);

    app.setFocused(true);
    app.push(state(true, 3));
    await vi.waitFor(() => expect(app.shown).toEqual([3]));
    expect(app.toastAdd).toHaveBeenCalledTimes(1);

    app.setFocused(false);
    app.push(state(true, 4));
    await vi.waitFor(() => expect(app.shown).toEqual([3, 4]));
    expect(TestNotification.sent).toHaveLength(1);

    app.push(state(false, 4));
    expect(app.toastClose).toHaveBeenCalledWith("toast-1");
    expect(TestNotification.sent[0]?.close).toHaveBeenCalledTimes(1);
  });

  it("waits for show before sending a receipt and reports unable on error, close, throw, denied permission, or silence", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using _timers = fakeTimers();
    using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false });
    TestNotification.autoShow = false;
    app.start();

    app.push(assigned(10));
    expect(TestNotification.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.shown).toEqual([]);
    expect(app.unable).toEqual([]);
    TestNotification.sent[0]?.dispatchEvent(new Event("show"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([10]);
    expect(app.unable).toEqual([]);
    expect(app.alertsBlocked).toEqual([false]);

    app.push(assigned(11));
    expect(TestNotification.sent).toHaveLength(2);
    TestNotification.sent[1]?.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([10]);
    expect(app.unable).toEqual([11]);
    expect(app.alertsBlocked).toEqual([false, true]);

    app.push(assigned(12));
    expect(TestNotification.sent).toHaveLength(3);
    TestNotification.sent[2]?.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([10]);
    expect(app.unable).toEqual([11, 12]);

    app.push(assigned(13));
    expect(TestNotification.sent).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(app.shown).toEqual([10]);
    expect(app.unable).toEqual([11, 12]);
    await vi.advanceTimersByTimeAsync(1);
    expect(TestNotification.sent[3]?.close).toHaveBeenCalledTimes(1);
    expect(app.shown).toEqual([10]);
    expect(app.unable).toEqual([11, 12, 13]);

    TestNotification.permission = "denied";
    try {
      app.push(assigned(14));
      await vi.advanceTimersByTimeAsync(1);
      expect(app.unable).toEqual([11, 12, 13, 14]);
    } finally {
      TestNotification.permission = "granted";
    }

    TestNotification.throwOnConstruct = true;
    try {
      app.push(assigned(15));
      await vi.advanceTimersByTimeAsync(1);
      expect(app.unable).toEqual([11, 12, 13, 14, 15]);
    } finally {
      TestNotification.throwOnConstruct = false;
    }

    app.push(assigned(16));
    TestNotification.sent[4]?.dispatchEvent(new Event("show"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([10, 16]);
    expect(app.alertsBlocked.at(-1)).toBe(false);
  });

  it("alerts in a browser tab when the only active desktop has blocked notifications", () => {
    using app = setup();
    const blockedDesktop = {
      kind: "desktop" as const,
      id: "00000000-0000-4000-8000-000000000003",
      name: "Studio",
      active: true,
      enabled: true,
      alertsBlocked: true,
    };
    app.push(ready([], ONE, { devices: [blockedDesktop], hasApnsKey: false }));
    app.start();
    app.push(
      ready([mail(MAIL_A, "Blocked Mac fallback", { state: "open" })], ONE, {
        devices: [blockedDesktop],
        hasApnsKey: false,
      }),
    );
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Blocked Mac fallback"]);
  });

  it("re-presents as a foreground toast or opened when T3 is focused before show fires", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using _timers = fakeTimers();
    using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false });
    TestNotification.autoShow = false;
    app.start();

    app.push(assigned(40));
    expect(TestNotification.sent).toHaveLength(1);
    app.setFocused(true);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(1);
    expect(TestNotification.sent[0]?.close).toHaveBeenCalledTimes(1);
    expect(app.toastAdd).toHaveBeenCalledTimes(1);
    expect(app.shown).toEqual([40]);
    expect(app.unable).toEqual([]);
    expect(app.alertsBlocked).toEqual([]);

    app.setFocused(false);
    const id = getDesktopId();
    app.push(
      ready(
        [
          mail(MAIL_A, "First", { state: "open" }),
          mail(MAIL_B, "Opened on focus", { state: "open" }),
        ],
        ONE,
        {
          devices: [
            { kind: "desktop", id, name: "Studio", enabled: true, active: true, connected: true },
          ],
          hasApnsKey: false,
          desktopNotices: [{ deviceId: id, mailId: MAIL_B, eventId: 41 }],
        },
      ),
    );
    expect(TestNotification.sent).toHaveLength(2);
    app.openMail(MAIL_B);
    app.setFocused(true);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([40, 41]);
    expect(app.opened).toEqual([41]);
    expect(app.toastAdd).toHaveBeenCalledTimes(1);

    app.openMail(undefined);
    app.setFocused(false);
    app.push(assigned(42));
    expect(TestNotification.sent).toHaveLength(3);
    TestNotification.sent[2]?.dispatchEvent(new Event("show"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([40, 41, 42]);
    app.setFocused(true);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.toastAdd).toHaveBeenCalledTimes(1);
    expect(app.shown).toEqual([40, 41, 42]);
  });

  it("does not let an older silence timeout overwrite a newer successful show", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using _timers = fakeTimers();
    using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false });
    TestNotification.autoShow = false;
    const id = getDesktopId();
    const device = {
      kind: "desktop" as const,
      id,
      name: "Studio",
      enabled: true,
      active: true,
      connected: true,
    };
    app.start();

    app.push(
      ready([mail(MAIL_A, "Older silent", { state: "open" })], ONE, {
        devices: [device],
        hasApnsKey: false,
        desktopNotices: [{ deviceId: id, mailId: MAIL_A, eventId: 50 }],
      }),
    );
    expect(TestNotification.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2_000);
    app.push(
      ready(
        [
          mail(MAIL_A, "Older silent", { state: "open" }),
          mail(MAIL_B, "Newer shown", { state: "open" }),
        ],
        ONE,
        {
          devices: [device],
          hasApnsKey: false,
          desktopNotices: [
            { deviceId: id, mailId: MAIL_A, eventId: 50 },
            { deviceId: id, mailId: MAIL_B, eventId: 51 },
          ],
        },
      ),
    );
    expect(TestNotification.sent).toHaveLength(2);
    TestNotification.sent[1]?.dispatchEvent(new Event("show"));
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shown).toEqual([51]);
    expect(app.alertsBlocked).toEqual([false]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.unable).toEqual([50]);
    expect(app.alertsBlocked).toEqual([false]);
  });

  it("does not show a notification if the mail is opened or removed while waiting for permission", async () => {
    using _bridge = stubGlobal("desktopBridge", bridge);
    using app = setup({ notificationMode: "off", inAppNotificationsEnabled: false });
    let resolvePermission: ((value: NotificationPermission) => void) | undefined;
    TestNotification.permission = "default";
    TestNotification.requestPermission = vi.fn(
      () =>
        new Promise<NotificationPermission>((resolve) => {
          resolvePermission = resolve;
        }),
    );
    try {
      app.start();
      app.push(assigned(60));
      expect(TestNotification.requestPermission).toHaveBeenCalledTimes(1);
      expect(TestNotification.sent).toHaveLength(0);

      const id = getDesktopId();
      app.push(
        ready([mail(MAIL_A, "A follow-up", { state: "open" }, { opened: true })], ONE, {
          devices: [
            { kind: "desktop", id, name: "Studio", enabled: true, active: true, connected: true },
          ],
          hasApnsKey: false,
          desktopNotices: [],
        }),
      );
      TestNotification.permission = "granted";
      resolvePermission?.("granted");
      await Promise.resolve();
      await Promise.resolve();
      expect(TestNotification.sent).toHaveLength(0);
      expect(app.shown).toEqual([]);
      expect(app.unable).toEqual([]);
    } finally {
      TestNotification.permission = "granted";
      TestNotification.requestPermission = undefined;
    }
  });
});
