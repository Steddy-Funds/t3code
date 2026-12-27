import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { ProjectThreadAwarenessV2Input } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import type { Notification, NotificationResponse } from "expo-notifications";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import {
  foregroundNotificationBehavior,
  isBudgetAlertHandledByMailbox,
} from "./foregroundNotificationBehavior";
import { installAgentNotificationNavigation } from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  extractAgentNotificationDeepLink,
  extractAgentNotificationThreadRef,
  isSameNotificationDeepLink,
  mailDeepLinkOnScreen,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

const readyQueue = vi.hoisted(() => [] as Array<() => void>);

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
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

  it("extracts explicit and fallback mailbox deep links", () => {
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
      foregroundNotificationBehavior(sameMailNotification, "/mailbox/mail-2", new Set())
        .shouldShowBanner,
    ).toBe(false);
    expect(
      foregroundNotificationBehavior(sameMailNotification, "/mailbox/mail-3", new Set())
        .shouldShowBanner,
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

  it("wires budgetAlertHandledByMailbox into the foreground notification handler", async () => {
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const setHandler = vi.mocked(Notifications.setNotificationHandler);
    getLastResponse.mockReset().mockResolvedValue(null);
    setHandler.mockClear();

    const budgetAlertHandledByMailbox = vi.fn(
      (ref: { readonly environmentId: string; readonly threadId: string }) =>
        ref.environmentId === "env-1" && ref.threadId === "thread-1",
    );
    const dispose = installAgentNotificationNavigation(vi.fn(), { budgetAlertHandledByMailbox });
    try {
      const handler = setHandler.mock.calls.at(-1)?.[0];
      expect(handler).toBeDefined();
      const suppressed = await handler!.handleNotification(
        responseWithData({ deepLink: "/threads/env-1/thread-1" }).notification as Notification,
      );
      expect(suppressed.shouldShowBanner).toBe(false);
      expect(suppressed.shouldShowList).toBe(false);
      expect(suppressed.shouldPlaySound).toBe(false);

      const ringing = await handler!.handleNotification(
        responseWithData({ deepLink: "/threads/env-1/thread-2" }).notification as Notification,
      );
      expect(ringing.shouldShowBanner).toBe(true);
      expect(ringing.shouldPlaySound).toBe(true);
      expect(budgetAlertHandledByMailbox).toHaveBeenCalledWith({
        environmentId: "env-1",
        threadId: "thread-1",
      });
      expect(budgetAlertHandledByMailbox).toHaveBeenCalledWith({
        environmentId: "env-1",
        threadId: "thread-2",
      });
    } finally {
      dispose();
    }
  });
});

describe("foregroundNotificationBehavior budget alert deduplication", () => {
  const ENV_ONE = EnvironmentId.make("env-1");
  const ENV_TWO = EnvironmentId.make("env-2");
  const ALERT_AT = DateTime.makeUnsafe("2026-12-27T10:00:00.000Z");
  const LATER_AT = DateTime.makeUnsafe("2026-12-27T10:05:00.000Z");

  const makeThread = (
    overrides: Partial<ProjectThreadAwarenessV2Input["thread"]> = {},
  ): ProjectThreadAwarenessV2Input["thread"] => ({
    id: ThreadId.make("thread-1"),
    title: "Budgeted work",
    status: "running",
    activityRunStatus: null,
    budget: null,
    budgetStop: undefined,
    fired: undefined,
    delegatedFrom: undefined,
    promotedAt: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    lastVisitedAt: null,
    latestRunBackgroundWake: false,
    latestRunCompletedAt: null,
    latestRunQuiet: false,
    latestRunStopRequested: false,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    pendingBackgroundTasks: [],
    pendingRuntimeRequest: null,
    settledOverride: null,
    updatedAt: ALERT_AT,
    ...overrides,
  });

  const makeBudget = (
    kind: "over" | "late" | "stopped",
    mailbox?: EnvironmentId,
  ): NonNullable<ProjectThreadAwarenessV2Input["thread"]["budget"]> =>
    ({
      alerts: {
        [kind]: {
          key: `${kind}-1`,
          at: ALERT_AT,
          ...(mailbox === undefined ? {} : { mailbox }),
        },
      },
    }) as unknown as NonNullable<ProjectThreadAwarenessV2Input["thread"]["budget"]>;

  it("extracts thread refs from explicit deep links and fallback fields but ignores mail links", () => {
    expect(
      extractAgentNotificationThreadRef(responseWithData({ deepLink: "/threads/env%201/t%2F2" })),
    ).toEqual({ environmentId: "env 1", threadId: "t/2" });
    expect(
      extractAgentNotificationThreadRef(
        responseWithData({ environmentId: "env 1", threadId: "t/2" }),
      ),
    ).toEqual({ environmentId: "env 1", threadId: "t/2" });
    expect(
      extractAgentNotificationThreadRef(responseWithData({ deepLink: "/mailbox/env-1/mail-1" })),
    ).toBeNull();
  });

  it.each(["over", "late", "stopped"] as const)(
    "keeps a foreground %s budget alert push quiet when this app is connected to its mailbox",
    (kind) => {
      const thread = makeThread({
        status: kind === "stopped" ? "interrupted" : "running",
        budget: makeBudget(kind, ENV_ONE),
      });
      const push = responseWithData({ deepLink: "/threads/env-1/thread-1" })
        .notification as Notification;

      const handled = foregroundNotificationBehavior(
        push,
        null,
        new Set(["/threads/env-1/thread-1"]),
        () =>
          isBudgetAlertHandledByMailbox({
            thread,
            connectedMailboxEnvironmentId: ENV_ONE,
          }),
      );
      expect(handled).toEqual({
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      });

      const otherMailbox = foregroundNotificationBehavior(push, null, new Set(), () =>
        isBudgetAlertHandledByMailbox({
          thread,
          connectedMailboxEnvironmentId: ENV_TWO,
        }),
      );
      expect(otherMailbox.shouldShowBanner).toBe(true);
      expect(otherMailbox.shouldPlaySound).toBe(true);

      const disconnected = foregroundNotificationBehavior(push, null, new Set(), () =>
        isBudgetAlertHandledByMailbox({
          thread,
          connectedMailboxEnvironmentId: null,
        }),
      );
      expect(disconnected.shouldShowBanner).toBe(true);
      expect(disconnected.shouldPlaySound).toBe(true);
    },
  );

  it("rings when the alert has no mailbox field or when a non-budget event owns the push", () => {
    const push = responseWithData({ deepLink: "/threads/env-1/thread-1" })
      .notification as Notification;

    const withoutMailbox = makeThread({ budget: makeBudget("over") });
    expect(
      isBudgetAlertHandledByMailbox({
        thread: withoutMailbox,
        connectedMailboxEnvironmentId: ENV_ONE,
      }),
    ).toBe(false);

    const withApproval = makeThread({
      budget: makeBudget("over", ENV_ONE),
      pendingRuntimeRequest: {
        id: "req-1",
        kind: "approval",
        createdAt: LATER_AT,
      } as never,
    });
    expect(
      isBudgetAlertHandledByMailbox({
        thread: withApproval,
        connectedMailboxEnvironmentId: ENV_ONE,
      }),
    ).toBe(false);

    const withSubagentWait = makeThread({
      budget: makeBudget("over", ENV_ONE),
    });
    expect(
      isBudgetAlertHandledByMailbox({
        thread: withSubagentWait,
        pendingSubagentRequest: { requestId: "child-1", updatedAt: LATER_AT },
        connectedMailboxEnvironmentId: ENV_ONE,
      }),
    ).toBe(false);

    const completedAfterAlert = makeThread({
      status: "completed",
      latestRunCompletedAt: LATER_AT,
      budget: makeBudget("over", ENV_ONE),
    });
    expect(
      isBudgetAlertHandledByMailbox({
        thread: completedAfterAlert,
        connectedMailboxEnvironmentId: ENV_ONE,
      }),
    ).toBe(false);

    const visited = makeThread({
      lastVisitedAt: LATER_AT,
      budget: makeBudget("over", ENV_ONE),
    });
    expect(
      isBudgetAlertHandledByMailbox({
        thread: visited,
        connectedMailboxEnvironmentId: ENV_ONE,
      }),
    ).toBe(false);

    const behavior = foregroundNotificationBehavior(push, null, new Set(), () =>
      isBudgetAlertHandledByMailbox({
        thread: withoutMailbox,
        connectedMailboxEnvironmentId: ENV_ONE,
      }),
    );
    expect(behavior.shouldShowBanner).toBe(true);
    expect(behavior.shouldPlaySound).toBe(true);

    const mailPush = responseWithData({
      deepLink: "/mailbox/env-1/mail-9",
    }).notification as Notification;
    const mailCallback = vi.fn(() => true);
    const mailBehavior = foregroundNotificationBehavior(mailPush, null, new Set(), mailCallback);
    expect(mailBehavior.shouldShowBanner).toBe(true);
    expect(mailBehavior.shouldPlaySound).toBe(true);
    expect(mailCallback).not.toHaveBeenCalled();
  });
});
