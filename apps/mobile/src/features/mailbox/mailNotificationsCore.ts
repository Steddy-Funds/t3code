import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailSummary } from "@t3tools/contracts";

import {
  encodeMailDeepLink,
  isSameNotificationDeepLink,
} from "../agent-awareness/notificationPayload";

export interface MailArrivalNotice {
  readonly id: string;
  readonly title: string;
  readonly agent: string;
  readonly deepLink: string;
}

export interface ScheduledMailNotification {
  readonly content: {
    readonly title: string;
    readonly body: string;
    readonly sound: true;
    readonly data: {
      readonly deepLink: string;
      readonly environmentId: string;
      readonly mailId: string;
    };
  };
  readonly trigger: { readonly channelId: "agent-alerts" } | null;
}

export interface MailArrivalDeliveryDeps {
  readonly os: string;
  readonly getDeepLinkOnScreen: () => string | null;
  readonly getPermissions: () => Promise<{ readonly granted: boolean }>;
  readonly ensureAndroidChannel: () => Promise<void>;
  readonly scheduleNotification: (request: ScheduledMailNotification) => Promise<unknown>;
  readonly showNotice: (notice: MailArrivalNotice) => void;
}

export async function deliverMailArrival(
  deps: MailArrivalDeliveryDeps,
  environmentId: EnvironmentId,
  mail: MailSummary,
): Promise<void> {
  const deepLink = encodeMailDeepLink({
    environmentId: String(environmentId),
    mailId: String(mail.id),
  });
  if (
    deepLink === null ||
    isSameNotificationDeepLink(deepLink, deps.getDeepLinkOnScreen())
  ) {
    return;
  }
  const agent = mailAgentName(mail.origin);
  if (deps.os === "ios" || deps.os === "android") {
    try {
      const permission = await deps.getPermissions();
      if (permission.granted) {
        if (deps.os === "android") await deps.ensureAndroidChannel();
        await deps.scheduleNotification({
          content: {
            title: mail.title,
            body: agent,
            sound: true,
            data: {
              deepLink,
              environmentId: String(environmentId),
              mailId: String(mail.id),
            },
          },
          trigger: deps.os === "android" ? { channelId: "agent-alerts" } : null,
        });
        return;
      }
    } catch {}
  }
  deps.showNotice({
    id: `${environmentId}:${mail.id}`,
    title: mail.title,
    agent,
    deepLink,
  });
}
