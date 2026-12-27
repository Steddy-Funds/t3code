import { EnvironmentId, IsoDateTime, MailId, type MailSummary, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clearDeliveredMailNotificationsCore,
  createMailArrivalTracker,
  createMailPushDeduplicator,
  deliverMailArrival,
  deliverMailArrivalOutcome,
  handleMailClearPushCore,
  isMailNotificationsMutedForDevice,
  isOpenBudgetMailForAlert,
  mailMessageVersion,
  type MailArrivalNotice,
  type ScheduledMailNotification,
} from "./mailNotificationsCore";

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

describe("deliverMailArrival", () => {
  it("ensures the Android channel before scheduling a mail notification", async () => {
    const order: Array<string> = [];
    const scheduled: Array<ScheduledMailNotification> = [];
    const notices: Array<MailArrivalNotice> = [];

    await deliverMailArrival(
      {
        os: "android",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true }),
        ensureAndroidChannel: async () => {
          order.push("channel");
        },
        scheduleNotification: async (request) => {
          order.push("schedule");
          scheduled.push(request);
        },
        showNotice: (notice) => notices.push(notice),
      },
      ENV,
      mailSummary(MAIL_ID, "Approve spend"),
    );

    expect(order).toEqual(["channel", "schedule"]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.trigger).toEqual({ channelId: "agent-alerts" });
    expect(scheduled[0]?.content.title).toBe("Approve spend");
    expect(scheduled[0]?.content.body).toBe("Underwriting");
    expect(notices).toEqual([]);
  });

  it("suppresses notifications when the same mail is open via a two-segment route", async () => {
    const scheduled: Array<ScheduledMailNotification> = [];
    const notices: Array<MailArrivalNotice> = [];

    await deliverMailArrival(
      {
        os: "android",
        getDeepLinkOnScreen: () => `/mailbox/${MAIL_ID}`,
        getPermissions: async () => ({ granted: true }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async (request) => {
          scheduled.push(request);
        },
        showNotice: (notice) => notices.push(notice),
      },
      ENV,
      mailSummary(MAIL_ID, "Already open"),
    );

    expect(scheduled).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("falls back to an in-app arrival notice when OS notification permission is not granted", async () => {
    const notices: Array<MailArrivalNotice> = [];

    await deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: false }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: (notice) => notices.push(notice),
      },
      ENV,
      mailSummary(MAIL_ID, "Need review"),
    );

    expect(notices).toEqual([
      {
        id: `${ENV}:${MAIL_ID}`,
        title: "Need review",
        agent: "Underwriting",
        deepLink: `/mailbox/${ENV}/${MAIL_ID}`,
      },
    ]);
  });

  it("reports audible delivery only when a budget alert mail actually rang via OS notification", async () => {
    const threadEnv = EnvironmentId.make("env-thread");
    const threadId = ThreadId.make("thread-budget");
    const alertAt = "2026-12-25T20:00:00.000Z";
    const newerAlertAt = "2026-12-25T20:05:00.000Z";
    const budgetMail = (overrides?: Partial<MailSummary>): MailSummary =>
      ({
        ...mailSummary(MAIL_ID, "Budget alert"),
        origin: {
          arrivedOver: { via: "this_machine", machine: "desk" },
          claimed: {
            environmentId: threadEnv,
            machine: "desk",
            origin: "t3",
            thread: { threadId, title: "Budget task" },
          },
        },
        ...overrides,
      }) as unknown as MailSummary;

    const mail = budgetMail();
    const target = {
      mailboxEnvironmentId: String(ENV),
      threadEnvironmentId: String(threadEnv),
      threadId: String(threadId),
      alertAt,
    };

    expect(isOpenBudgetMailForAlert(mail, target)).toBe(true);
    expect(isOpenBudgetMailForAlert(mail, { ...target, alertAt: newerAlertAt })).toBe(false);
    expect(
      isOpenBudgetMailForAlert(
        budgetMail({ status: { state: "incoming", waitsFor: "screener" } }),
        target,
      ),
    ).toBe(false);
    expect(
      isOpenBudgetMailForAlert(
        budgetMail({ status: { state: "delayed", until: IsoDateTime.make(newerAlertAt) } }),
        target,
      ),
    ).toBe(false);
    expect(isOpenBudgetMailForAlert(budgetMail({ broughtBack: true }), target)).toBe(false);
    expect(isOpenBudgetMailForAlert(mailSummary(MAIL_ID, "Not t3"), target)).toBe(false);

    const tracker = createMailArrivalTracker();
    let resolveSchedule: (() => void) | undefined;
    let markScheduleStarted: (() => void) | undefined;
    const scheduleStarted = new Promise<void>((resolve) => {
      markScheduleStarted = resolve;
    });
    const inFlight = deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true, ios: { allowsSound: true } }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: () => {
          markScheduleStarted?.();
          return new Promise<void>((resolve) => {
            resolveSchedule = resolve;
          });
        },
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    tracker.record(ENV, mail, inFlight);

    const pendingCheck = tracker.didBudgetMailRing(target, new Set([String(MAIL_ID)]));
    expect(pendingCheck).toBeInstanceOf(Promise);
    await scheduleStarted;
    resolveSchedule?.();
    expect(await pendingCheck).toBe(true);
    expect(tracker.didBudgetMailRing(target, new Set([String(MAIL_ID)]))).toBe(true);
    expect(tracker.didBudgetMailRing({ ...target, alertAt: newerAlertAt })).toBe(false);
    expect(tracker.didBudgetMailRing(target, new Set(["other-mail"]))).toBe(false);

    const deniedAudible = await deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: false }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    expect(deniedAudible).toBe(false);

    const mutedIosAudible = await deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true, ios: { allowsSound: false } }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    expect(mutedIosAudible).toBe(false);

    const unspecifiedIosSound = await deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    expect(unspecifiedIosSound).toBe(false);

    const androidAudible = await deliverMailArrival(
      {
        os: "android",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    expect(androidAudible).toBe(false);

    const failedScheduleAudible = await deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => {
          throw new Error("schedule failed");
        },
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    expect(failedScheduleAudible).toBe(false);

    tracker.record(ENV, mail, Promise.resolve(false));
    expect(await tracker.didBudgetMailRing(target, new Set([String(MAIL_ID)]))).toBe(false);
  });
});

describe("clearDeliveredMailNotificationsCore and handleMailClearPushCore", () => {
  it("clears both local and remote APNs delivered notifications for matching mails and updates badge on iOS", async () => {
    const dismissed: Array<string> = [];
    const badges: Array<number> = [];
    const noticesDismissed: Array<ReadonlyArray<string>> = [];

    const presented = [
      {
        request: {
          identifier: "local-match",
          content: { data: { environmentId: String(ENV), mailId: String(MAIL_ID) } },
        },
      },
      {
        request: {
          identifier: "remote-match",
          content: { data: {} },
          trigger: {
            type: "push",
            payload: { environmentId: String(ENV), mailId: String(MAIL_ID) },
          },
        },
      },
      {
        request: {
          identifier: "other-mail",
          content: { data: {} },
          trigger: {
            type: "push",
            payload: { environmentId: String(ENV), mailId: "other-mail-id" },
          },
        },
      },
      {
        request: {
          identifier: "other-env",
          content: { data: { environmentId: "env-other", mailId: String(MAIL_ID) } },
        },
      },
    ];

    const deps = {
      os: "ios",
      getPresentedNotifications: async () => presented,
      dismissNotification: async (identifier: string) => {
        dismissed.push(identifier);
      },
      setBadgeCount: async (badge: number) => {
        badges.push(badge);
      },
      dismissNoticeFor: (_envId: string, mailIds: ReadonlySet<string>) => {
        noticesDismissed.push([...mailIds]);
      },
    };

    await handleMailClearPushCore(deps, {
      environmentId: String(ENV),
      clearedMailIds: [String(MAIL_ID)],
      badge: 2,
    });

    expect(dismissed).toEqual(["local-match", "remote-match"]);
    expect(badges).toEqual([2]);
    expect(noticesDismissed).toEqual([[String(MAIL_ID)]]);

    dismissed.length = 0;
    badges.length = 0;
    await clearDeliveredMailNotificationsCore({ ...deps, os: "android" }, String(ENV), [
      String(MAIL_ID),
    ]);
    expect(dismissed).toEqual(["local-match", "remote-match"]);
    expect(badges).toEqual([]);
  });
});

describe("createMailPushDeduplicator", () => {
  it("suppresses only remote pushes for messages locally delivered and lets second replies ring within two minutes", async () => {
    const firstAt = "2026-12-25T20:00:00.000Z";
    const secondAt = "2026-12-25T20:00:30.000Z";
    let now = Date.parse(firstAt);
    const dedup = createMailPushDeduplicator(() => now);

    expect(
      await dedup.shouldSuppressRemotePush({
        environmentId: String(ENV),
        mailId: String(MAIL_ID),
        queuedAt: firstAt,
      }),
    ).toBe(false);

    let resolveSchedule!: (ok: boolean) => void;
    const pendingDelivery = new Promise<boolean>((resolve) => {
      resolveSchedule = resolve;
    });
    dedup.recordLocalDelivery(String(ENV), String(MAIL_ID), firstAt, pendingDelivery);

    const pendingCheck = dedup.shouldSuppressRemotePush({
      environmentId: String(ENV),
      mailId: String(MAIL_ID),
      queuedAt: firstAt,
    });
    expect(pendingCheck).toBeInstanceOf(Promise);
    resolveSchedule(true);
    expect(await pendingCheck).toBe(true);
    expect(
      await dedup.shouldSuppressRemotePush({
        environmentId: String(ENV),
        mailId: String(MAIL_ID),
      }),
    ).toBe(false);

    now += 30_000;
    expect(
      await dedup.shouldSuppressRemotePush({
        environmentId: String(ENV),
        mailId: String(MAIL_ID),
        queuedAt: secondAt,
      }),
    ).toBe(false);

    const failedOutcome = await deliverMailArrivalOutcome(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true, ios: { allowsSound: true } }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => {
          throw new Error("schedule failed");
        },
        showNotice: () => undefined,
      },
      ENV,
      mailSummary(MAIL_ID, "Failed local"),
    );
    expect(failedOutcome).toEqual({ notified: false, audible: false });
    dedup.recordLocalDelivery(String(ENV), String(MAIL_ID), secondAt, Promise.resolve(false));
    expect(
      await dedup.shouldSuppressRemotePush({
        environmentId: String(ENV),
        mailId: String(MAIL_ID),
        queuedAt: secondAt,
      }),
    ).toBe(false);

    dedup.recordRemotePresented({
      environmentId: String(ENV),
      mailId: String(MAIL_ID),
      queuedAt: firstAt,
    });
    expect(dedup.wasRemotePresented(String(ENV), String(MAIL_ID), firstAt)).toBe(true);
    expect(dedup.wasRemotePresented(String(ENV), String(MAIL_ID), secondAt)).toBe(false);

    const legacy = createMailPushDeduplicator(() => now);
    legacy.recordRemotePresented({ environmentId: String(ENV), mailId: String(MAIL_ID) });
    expect(legacy.wasRemotePresented(String(ENV), String(MAIL_ID), firstAt)).toBe(false);
    expect(legacy.wasRemotePresented(String(ENV), String(MAIL_ID), secondAt)).toBe(false);
    expect(
      mailMessageVersion({
        sentAt: IsoDateTime.make(firstAt),
        queuedAt: IsoDateTime.make(secondAt),
      }),
    ).toBe(secondAt);

    expect(
      isMailNotificationsMutedForDevice(
        {
          hasApnsKey: true,
          devices: [
            { id: "phone-1", name: "iPhone", kind: "iphone", enabled: false, hasToken: true },
          ],
        },
        "phone-1",
      ),
    ).toBe(true);
    expect(
      isMailNotificationsMutedForDevice(
        {
          hasApnsKey: true,
          devices: [
            { id: "phone-1", name: "iPhone", kind: "iphone", enabled: true, hasToken: true },
          ],
        },
        "phone-1",
      ),
    ).toBe(false);
    expect(isMailNotificationsMutedForDevice(undefined, "phone-1")).toBe(false);
  });
});
