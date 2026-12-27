import type { Notification, NotificationResponse } from "expo-notifications";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import { installAgentNotificationNavigation } from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  type AgentNotificationBudgetAlert,
  extractAgentNotificationBudgetAlert,
  extractAgentNotificationDeepLink,
  extractMailNotificationClear,
  extractMailNotificationTarget,
  isSameNotificationDeepLink,
  mailDeepLinkOnScreen,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

const readyQueue = vi.hoisted(() => [] as Array<() => void>);

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  addNotificationReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  getLastNotificationResponseAsync: vi.fn(),
  clearLastNotificationResponseAsync: vi.fn(),
}));
vi.mock("../../lib/rootNavigation", () => ({
  whenRootNavigationReady: (callback: () => void) => {
    readyQueue.push(callback);
  },
}));
vi.mock("../../native/androidLaunchIntent", () => ({
  consumeAndroidLaunchIntent: vi.fn(),
}));
vi.mock("./androidNotifications", () => ({ setAndroidThreadOnScreen: vi.fn() }));

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

function remotePushResponse(payload: Record<string, unknown>, identifier = "remote-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data: {},
        },
        trigger: {
          type: "push",
          payload,
        },
      },
    },
  };
}

afterEach(() => {
  readyQueue.length = 0;
  vi.restoreAllMocks();
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("extracts explicit and fallback mailbox deep links", async () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/mailbox/env%201/mail%2F9",
        }),
      ),
    ).toBe("/mailbox/env%201/mail%2F9");
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          mailId: "mail/9",
        }),
      ),
    ).toBe("/mailbox/env%201/mail%2F9");
    expect(mailDeepLinkOnScreen("/mailbox/env-1/mail-2")).toBe("/mailbox/env-1/mail-2");
    expect(mailDeepLinkOnScreen("/mailbox/mail-2")).toBe("/mailbox/mail-2");
    expect(mailDeepLinkOnScreen("/threads/env-1/thread-2")).toBeNull();
    expect(isSameNotificationDeepLink("/mailbox/env-1/mail-2", "/mailbox/mail-2")).toBe(true);
    expect(isSameNotificationDeepLink("/mailbox/env-1/mail-3", "/mailbox/mail-2")).toBe(false);
    expect(isSameNotificationDeepLink("/mailbox/env-1/mail-2", "/mailbox/env-2/mail-2")).toBe(
      false,
    );

    const sameMailNotification = responseWithData({
      environmentId: "env-1",
      mailId: "mail-2",
    }).notification as Notification;
    expect(
      (await foregroundNotificationBehavior(sameMailNotification, "/mailbox/mail-2", new Set()))
        .shouldShowBanner,
    ).toBe(false);
    expect(
      (await foregroundNotificationBehavior(sameMailNotification, "/mailbox/mail-3", new Set()))
        .shouldShowBanner,
    ).toBe(true);
  });

  it("extracts direct APNs mail targets and silent clear payloads from trigger.payload", async () => {
    const pushAlert = remotePushResponse({
      aps: { alert: { title: "New mail", body: "Agent" }, badge: 3 },
      environmentId: "env-2",
      mailId: "mail-9",
      queuedAt: "2026-12-27T10:00:00.000Z",
    });
    expect(extractAgentNotificationDeepLink(pushAlert)).toBe("/mailbox/env-2/mail-9");
    expect(extractMailNotificationTarget(pushAlert)).toEqual({
      environmentId: "env-2",
      mailId: "mail-9",
      queuedAt: "2026-12-27T10:00:00.000Z",
    });

    const silentClear = remotePushResponse({
      aps: { badge: 1, "content-available": 1 },
      environmentId: "env-2",
      clearedMailIds: ["mail-9", "mail-10"],
    });
    expect(extractMailNotificationClear(silentClear)).toEqual({
      environmentId: "env-2",
      clearedMailIds: ["mail-9", "mail-10"],
      badge: 1,
    });
    expect(
      await foregroundNotificationBehavior(
        silentClear.notification as Notification,
        null,
        new Set(),
      ),
    ).toEqual({
      shouldShowBanner: false,
      shouldShowList: false,
      shouldPlaySound: false,
      shouldSetBadge: false,
    });
    expect(
      await foregroundNotificationBehavior(
        pushAlert.notification as Notification,
        null,
        new Set(),
        undefined,
        async (target) =>
          target.environmentId === "env-2" && target.queuedAt === "2026-12-27T10:00:00.000Z",
      ),
    ).toEqual({
      shouldShowBanner: false,
      shouldShowList: false,
      shouldPlaySound: false,
      shouldSetBadge: true,
    });
    expect(
      (
        await foregroundNotificationBehavior(
          pushAlert.notification as Notification,
          null,
          new Set(),
          undefined,
          async () => {
            throw new Error("dedup failed");
          },
        )
      ).shouldShowBanner,
    ).toBe(true);
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/thread");
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });
});

describe("installAgentNotificationNavigation", () => {
  const flushReady = () => {
    for (const callback of readyQueue.splice(0)) callback();
  };

  it.each([false, true])(
    "waits for root navigation readiness to consume the cold-start notification intent and keeps routing when cleanup rejects: %s",
    async (cleanupRejects) => {
      const response = responseWithData({ deepLink: "/threads/env/cold" }) as NotificationResponse;
      const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
      const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
      const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
      getLastResponse.mockReset().mockResolvedValue(response);
      clearLastResponse.mockReset().mockResolvedValue();
      consumeLaunchIntent.mockReset().mockImplementation(async () => {
        if (cleanupRejects) throw new Error("native bridge failed");
        return true;
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const navigate = vi.fn();
      const dispose = installAgentNotificationNavigation(navigate);

      try {
        await getLastResponse.mock.results[0]!.value;
        expect(navigate).toHaveBeenCalledExactlyOnceWith("/threads/env/cold");
        expect(clearLastResponse).toHaveBeenCalledOnce();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        await clearLastResponse.mock.results[0]!.value;
        await Promise.resolve();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        flushReady();
        expect(consumeLaunchIntent).toHaveBeenCalledExactlyOnceWith("notification");
        await consumeLaunchIntent.mock.results[0]!.value.catch(() => {});
        expect(warn).toHaveBeenCalledTimes(cleanupRejects ? 1 : 0);

        const handleResponse = vi
          .mocked(Notifications.addNotificationResponseReceivedListener)
          .mock.calls.at(-1)![0];
        handleResponse(response);
        expect(navigate).toHaveBeenCalledTimes(1);
        handleResponse(
          responseWithData(
            { deepLink: "/threads/env/warm" },
            "notification-2",
          ) as NotificationResponse,
        );
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(navigate).toHaveBeenLastCalledWith("/threads/env/warm");
      } finally {
        dispose();
      }
    },
  );

  it("skips consuming the cold-start notification intent if disposed before root navigation is ready", async () => {
    const response = responseWithData({
      deepLink: "/threads/env/disposed",
    }) as NotificationResponse;
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
    const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockResolvedValue();
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const navigate = vi.fn();
    const disposeAfterClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    disposeAfterClear();
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    let resolveClear!: () => void;
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const disposeDuringClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    disposeDuringClear();
    resolveClear();
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(readyQueue).toHaveLength(0);
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();
  });

  it("routes cold-start direct APNs mail taps and dispatches mail clear and suppression hooks", async () => {
    const coldMailTap = remotePushResponse(
      {
        aps: { alert: { title: "New mail", body: "Agent" }, badge: 2 },
        environmentId: "env-remote",
        mailId: "mail-cold",
      },
      "apns-cold-1",
    ) as unknown as NotificationResponse;
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
    getLastResponse.mockReset().mockResolvedValue(coldMailTap);
    clearLastResponse.mockReset().mockResolvedValue();

    const navigate = vi.fn();
    const onMailResponseOpened = vi.fn();
    const onMailClearReceived = vi.fn();
    const onRemoteMailPresented = vi.fn();
    const dispose = installAgentNotificationNavigation(navigate, {
      suppressesRemoteMail: (target) => target.environmentId === "env-connected",
      onMailResponseOpened,
      onMailClearReceived,
      onRemoteMailPresented,
    });

    try {
      await getLastResponse.mock.results[0]!.value;
      expect(navigate).toHaveBeenCalledExactlyOnceWith("/mailbox/env-remote/mail-cold");
      expect(onMailResponseOpened).toHaveBeenCalledExactlyOnceWith({
        environmentId: "env-remote",
        mailId: "mail-cold",
      });

      const handler = vi.mocked(Notifications.setNotificationHandler).mock.calls.at(-1)![0]!;
      const suppressedBehavior = await handler.handleNotification(
        remotePushResponse({
          environmentId: "env-connected",
          mailId: "mail-dup",
        }).notification as unknown as Notification,
      );
      expect(suppressedBehavior.shouldShowBanner).toBe(false);
      expect(onRemoteMailPresented).not.toHaveBeenCalled();

      const shownBehavior = await handler.handleNotification(
        remotePushResponse({
          environmentId: "env-other",
          mailId: "mail-shown",
        }).notification as unknown as Notification,
      );
      expect(shownBehavior.shouldShowBanner).toBe(true);
      expect(onRemoteMailPresented).toHaveBeenCalledExactlyOnceWith({
        environmentId: "env-other",
        mailId: "mail-shown",
      });

      const onReceived = vi
        .mocked(Notifications.addNotificationReceivedListener)
        .mock.calls.at(-1)![0];
      onReceived(
        remotePushResponse({
          aps: { badge: 0, "content-available": 1 },
          environmentId: "env-remote",
          clearedMailIds: ["mail-cold"],
        }).notification as unknown as Notification,
      );
      expect(onMailClearReceived).toHaveBeenCalledExactlyOnceWith({
        environmentId: "env-remote",
        clearedMailIds: ["mail-cold"],
        badge: 0,
      });
    } finally {
      dispose();
    }
  });

  it("wires budgetAlertHandledByMailbox into the foreground notification handler", async () => {
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const setHandler = vi.mocked(Notifications.setNotificationHandler);
    getLastResponse.mockReset().mockResolvedValue(null);
    setHandler.mockClear();

    const budgetAlertHandledByMailbox = vi.fn(
      async (alert: AgentNotificationBudgetAlert) =>
        alert.environmentId === "env-1" &&
        alert.threadId === "thread-1" &&
        alert.mailbox === "env-mb",
    );
    const dispose = installAgentNotificationNavigation(vi.fn(), { budgetAlertHandledByMailbox });
    try {
      const handler = setHandler.mock.calls.at(-1)?.[0];
      expect(handler).toBeDefined();
      const budgetAlert = {
        kind: "over" as const,
        key: "over-1",
        at: "2026-12-27T10:00:00.000Z",
        mailbox: "env-mb",
      };
      const suppressed = await handler!.handleNotification(
        responseWithData({
          deepLink: "/threads/env-1/thread-1",
          budgetAlert,
        }).notification as Notification,
      );
      expect(suppressed.shouldShowBanner).toBe(false);
      expect(suppressed.shouldShowList).toBe(false);
      expect(suppressed.shouldPlaySound).toBe(false);

      const approvalPush = await handler!.handleNotification(
        responseWithData({
          deepLink: "/threads/env-1/thread-1",
        }).notification as Notification,
      );
      expect(approvalPush.shouldShowBanner).toBe(true);
      expect(approvalPush.shouldPlaySound).toBe(true);
      expect(budgetAlertHandledByMailbox).toHaveBeenCalledTimes(1);
      expect(budgetAlertHandledByMailbox).toHaveBeenCalledWith({
        environmentId: "env-1",
        threadId: "thread-1",
        ...budgetAlert,
      });
    } finally {
      dispose();
    }
  });
});

describe("foregroundNotificationBehavior budget alert deduplication", () => {
  const ALERT_AT = "2026-12-27T10:00:00.000Z";

  it("extracts budgetAlert metadata only from thread pushes that carry a valid mailbox alert", () => {
    const alert = {
      kind: "over" as const,
      key: "over-1",
      at: ALERT_AT,
      mailbox: "env-mb",
    };
    expect(
      extractAgentNotificationBudgetAlert(
        responseWithData({ deepLink: "/threads/env%201/t%2F2", budgetAlert: alert }),
      ),
    ).toEqual({ environmentId: "env 1", threadId: "t/2", ...alert });
    expect(
      extractAgentNotificationBudgetAlert(
        responseWithData({ environmentId: "env 1", threadId: "t/2", budgetAlert: alert }),
      ),
    ).toEqual({ environmentId: "env 1", threadId: "t/2", ...alert });
    expect(
      extractAgentNotificationBudgetAlert(
        responseWithData({ deepLink: "/threads/env-1/thread-1" }),
      ),
    ).toBeNull();
    expect(
      extractAgentNotificationBudgetAlert(
        responseWithData({
          deepLink: "/threads/env-1/thread-1",
          budgetAlert: { kind: "over", key: "over-1", at: ALERT_AT },
        }),
      ),
    ).toBeNull();
    expect(
      extractAgentNotificationBudgetAlert(
        responseWithData({ deepLink: "/mailbox/env-1/mail-1", budgetAlert: alert }),
      ),
    ).toBeNull();
  });

  it.each(["over", "late", "stopped"] as const)(
    "keeps a foreground %s budget alert push quiet only when that alert's mail rang here",
    async (kind) => {
      const budgetAlert = {
        kind,
        key: `${kind}-1`,
        at: ALERT_AT,
        mailbox: "env-mb",
      };
      const push = responseWithData({
        deepLink: "/threads/env-1/thread-1",
        budgetAlert,
      }).notification as Notification;

      const handled = await foregroundNotificationBehavior(
        push,
        null,
        new Set(["/threads/env-1/thread-1"]),
        async () => true,
      );
      expect(handled).toEqual({
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      });

      const notArrived = await foregroundNotificationBehavior(
        push,
        null,
        new Set(),
        async () => false,
      );
      expect(notArrived.shouldShowBanner).toBe(true);
      expect(notArrived.shouldPlaySound).toBe(true);

      const errored = await foregroundNotificationBehavior(push, null, new Set(), async () => {
        throw new Error("check failed");
      });
      expect(errored.shouldShowBanner).toBe(true);
      expect(errored.shouldPlaySound).toBe(true);
    },
  );

  it("never suppresses an approval or legacy push that carries no budgetAlert metadata", async () => {
    const callback = vi.fn(() => true);
    const approvalPush = responseWithData({
      deepLink: "/threads/env-1/thread-1",
    }).notification as Notification;

    const behavior = await foregroundNotificationBehavior(approvalPush, null, new Set(), callback);
    expect(behavior.shouldShowBanner).toBe(true);
    expect(behavior.shouldShowList).toBe(true);
    expect(behavior.shouldPlaySound).toBe(true);
    expect(callback).not.toHaveBeenCalled();

    const withoutMailbox = responseWithData({
      deepLink: "/threads/env-1/thread-1",
      budgetAlert: { kind: "over", key: "over-1", at: ALERT_AT },
    }).notification as Notification;
    const withoutMailboxBehavior = await foregroundNotificationBehavior(
      withoutMailbox,
      null,
      new Set(),
      callback,
    );
    expect(withoutMailboxBehavior.shouldShowBanner).toBe(true);
    expect(withoutMailboxBehavior.shouldPlaySound).toBe(true);
    expect(callback).not.toHaveBeenCalled();

    const mailPush = responseWithData({
      deepLink: "/mailbox/env-1/mail-9",
    }).notification as Notification;
    const mailBehavior = await foregroundNotificationBehavior(mailPush, null, new Set(), callback);
    expect(mailBehavior.shouldShowBanner).toBe(true);
    expect(mailBehavior.shouldPlaySound).toBe(true);
    expect(callback).not.toHaveBeenCalled();
  });
});
