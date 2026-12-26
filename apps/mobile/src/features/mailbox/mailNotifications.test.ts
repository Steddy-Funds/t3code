import { EnvironmentId, IsoDateTime, MailId, type MailSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deliverMailArrival,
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
});
