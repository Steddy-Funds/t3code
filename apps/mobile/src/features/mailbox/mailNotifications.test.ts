import {
  EnvironmentId,
  IsoDateTime,
  MailId,
  type MailSummary,
  type MailboxView,
} from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { MailboxState } from "./mailboxState";

const state = vi.hoisted(() => ({
  mailbox: { state: "idle" } as MailboxState,
  listeners: new Set<(value: MailboxState) => void>(),
  deepLinkOnScreen: null as string | null,
  calls: [] as Array<string>,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: { currentState: "active" },
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { HIGH: 4 },
  getPermissionsAsync: vi.fn(async () => ({ granted: true })),
  setNotificationChannelAsync: vi.fn(async (id: string) => {
    state.calls.push(`channel:${id}`);
    return null;
  }),
  scheduleNotificationAsync: vi.fn(async () => {
    state.calls.push("schedule");
    return "notif-1";
  }),
}));

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => state.mailbox,
    subscribe: (_atom: unknown, listener: (value: MailboxState) => void) => {
      state.listeners.add(listener);
      return () => {
        state.listeners.delete(listener);
      };
    },
  },
}));

vi.mock("./mailboxState", () => ({
  mailboxStateAtom: {},
}));

vi.mock("../agent-awareness/notificationNavigation", () => ({
  getAgentNotificationDeepLinkOnScreen: () => state.deepLinkOnScreen,
}));

import { installMailNotifications } from "./mailNotifications";

const ENV = EnvironmentId.make("env-1");
const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000301");
const AT = IsoDateTime.make("2026-12-25T20:00:00.000Z");

const mailSummary = (id: MailId, title: string): MailSummary =>
  ({
    id,
    revision: 1,
    kind: "question",
    status: { state: "open" },
    title,
    sentAt: AT,
    queuedAt: AT,
    opened: false,
    questionCount: 0,
    fileCount: 0,
    origin: {
      arrivedOver: { via: "this_machine", machine: "desk" },
      claimed: {
        environmentId: ENV,
        machine: "desk",
        origin: "internal",
        client: "Underwriting",
      },
    },
  }) as unknown as MailSummary;

const readyMailbox = (mails: ReadonlyArray<MailSummary>): MailboxState => ({
  state: "ready",
  environmentId: ENV,
  away: null,
  view: { mails } as unknown as MailboxView,
});

const emitMailbox = (next: MailboxState) => {
  state.mailbox = next;
  for (const listener of state.listeners) listener(next);
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

beforeEach(() => {
  state.mailbox = readyMailbox([]);
  state.listeners.clear();
  state.deepLinkOnScreen = null;
  state.calls.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  state.listeners.clear();
});

describe("installMailNotifications", () => {
  it("creates the agent-alerts Android channel before scheduling a mail notification", async () => {
    const dispose = installMailNotifications();
    try {
      emitMailbox(readyMailbox([mailSummary(MAIL_ID, "Approve spend")]));
      await flushMicrotasks();

      expect(state.calls).toEqual(["channel:agent-alerts", "schedule"]);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: { channelId: "agent-alerts" },
          content: expect.objectContaining({
            title: "Approve spend",
            body: "Underwriting",
          }),
        }),
      );
    } finally {
      dispose();
    }
  });

  it("suppresses notifications when the same mail is already open via a two-segment route", async () => {
    state.deepLinkOnScreen = `/mailbox/${MAIL_ID}`;
    const dispose = installMailNotifications();
    try {
      emitMailbox(readyMailbox([mailSummary(MAIL_ID, "Already open")]));
      await flushMicrotasks();

      expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
