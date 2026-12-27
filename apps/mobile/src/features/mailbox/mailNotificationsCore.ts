import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import { type EnvironmentId, mailNeedsAttention, type MailSummary } from "@t3tools/contracts";

import {
  encodeMailDeepLink,
  extractMailNotificationTarget,
  isSameNotificationDeepLink,
  type MailNotificationClear,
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

export interface MailNotificationPermission {
  readonly granted: boolean;
  readonly ios?: { readonly allowsSound?: boolean | null } | undefined;
}

export interface MailArrivalDeliveryDeps {
  readonly os: string;
  readonly getDeepLinkOnScreen: () => string | null;
  readonly getPermissions: () => Promise<MailNotificationPermission>;
  readonly ensureAndroidChannel: () => Promise<void>;
  readonly scheduleNotification: (request: ScheduledMailNotification) => Promise<unknown>;
  readonly showNotice: (notice: MailArrivalNotice) => void;
}

export interface BudgetAlertMailTarget {
  readonly mailboxEnvironmentId: string;
  readonly threadEnvironmentId: string;
  readonly threadId: string;
  readonly alertAt: string;
}

const MAX_TRACKED_MAIL_DELIVERIES = 100;

interface TrackedBudgetMailDelivery {
  readonly mailboxEnvironmentId: string;
  readonly mailId: string;
  readonly threadEnvironmentId: string;
  readonly threadId: string;
  readonly sentAtMs: number;
  status: "pending" | "audible" | "silent";
  readonly audible: Promise<boolean>;
}

export interface MailArrivalTracker {
  readonly record: (
    mailboxEnvironmentId: EnvironmentId,
    mail: MailSummary,
    audible: Promise<boolean>,
  ) => void;
  readonly didBudgetMailRing: (
    target: BudgetAlertMailTarget,
    matchingMailIds?: ReadonlySet<string>,
  ) => boolean | Promise<boolean>;
  readonly clear: () => void;
}

export function isOpenBudgetMailForAlert(
  mail: MailSummary,
  target: Pick<BudgetAlertMailTarget, "threadEnvironmentId" | "threadId" | "alertAt">,
): boolean {
  if (!mailNeedsAttention(mail) || mail.broughtBack) return false;
  const claimed = mail.origin.claimed;
  if (claimed.origin !== "t3") return false;
  if (String(claimed.environmentId) !== target.threadEnvironmentId) return false;
  if (claimed.thread === undefined || String(claimed.thread.threadId) !== target.threadId) {
    return false;
  }
  const alertAtMs = Date.parse(target.alertAt);
  const sentAtMs = Date.parse(mail.sentAt);
  if (!Number.isFinite(alertAtMs) || !Number.isFinite(sentAtMs)) return false;
  return sentAtMs >= alertAtMs;
}

export function createMailArrivalTracker(): MailArrivalTracker {
  const entries: Array<TrackedBudgetMailDelivery> = [];

  return {
    record(mailboxEnvironmentId, mail, audible) {
      const claimed = mail.origin.claimed;
      if (claimed.origin !== "t3" || claimed.thread === undefined) return;
      const sentAtMs = Date.parse(mail.sentAt);
      if (!Number.isFinite(sentAtMs)) return;

      const mailboxKey = String(mailboxEnvironmentId);
      const mailKey = String(mail.id);
      const existingIndex = entries.findIndex(
        (entry) => entry.mailboxEnvironmentId === mailboxKey && entry.mailId === mailKey,
      );
      if (existingIndex !== -1) entries.splice(existingIndex, 1);

      const settledAudible = audible.then(
        (ok) => {
          entry.status = ok ? "audible" : "silent";
          return ok;
        },
        () => {
          entry.status = "silent";
          return false;
        },
      );
      const entry: TrackedBudgetMailDelivery = {
        mailboxEnvironmentId: mailboxKey,
        mailId: mailKey,
        threadEnvironmentId: String(claimed.environmentId),
        threadId: String(claimed.thread.threadId),
        sentAtMs,
        status: "pending",
        audible: settledAudible,
      };
      entries.push(entry);
      if (entries.length > MAX_TRACKED_MAIL_DELIVERIES) entries.shift();
    },

    didBudgetMailRing(target, matchingMailIds) {
      const alertAtMs = Date.parse(target.alertAt);
      if (!Number.isFinite(alertAtMs)) return false;
      const matching = entries.filter(
        (entry) =>
          entry.mailboxEnvironmentId === target.mailboxEnvironmentId &&
          entry.threadEnvironmentId === target.threadEnvironmentId &&
          entry.threadId === target.threadId &&
          entry.sentAtMs >= alertAtMs &&
          (matchingMailIds === undefined || matchingMailIds.has(entry.mailId)),
      );
      if (matching.some((entry) => entry.status === "audible")) return true;
      const pending = matching.filter((entry) => entry.status === "pending");
      if (pending.length === 0) return false;
      return Promise.all(pending.map((entry) => entry.audible)).then((results) =>
        results.some(Boolean),
      );
    },

    clear() {
      entries.length = 0;
    },
  };
}

export async function deliverMailArrival(
  deps: MailArrivalDeliveryDeps,
  environmentId: EnvironmentId,
  mail: MailSummary,
): Promise<boolean> {
  const deepLink = encodeMailDeepLink({
    environmentId: String(environmentId),
    mailId: String(mail.id),
  });
  if (deepLink === null || isSameNotificationDeepLink(deepLink, deps.getDeepLinkOnScreen())) {
    return false;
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
        return deps.os === "ios" && permission.ios?.allowsSound === true;
      }
    } catch {}
  }
  deps.showNotice({
    id: `${environmentId}:${mail.id}`,
    title: mail.title,
    agent,
    deepLink,
  });
  return false;
}

interface MailNotificationClearDeps {
  readonly os: string;
  readonly getPresentedNotifications: () => Promise<ReadonlyArray<unknown>>;
  readonly dismissNotification: (identifier: string) => Promise<unknown>;
  readonly setBadgeCount: (badge: number) => Promise<unknown>;
  readonly dismissNoticeFor: (environmentId: string, mailIds: ReadonlySet<string>) => void;
}

function presentedNotificationIdentifier(notification: unknown): string | null {
  if (typeof notification !== "object" || notification === null) return null;
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) return null;
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" && identifier.length > 0 ? identifier : null;
}

export async function clearDeliveredMailNotificationsCore(
  deps: MailNotificationClearDeps,
  environmentId: string,
  mailIds: ReadonlyArray<string>,
): Promise<void> {
  const wanted = new Set(mailIds.filter((mailId) => mailId.length > 0));
  if (wanted.size === 0) return;
  deps.dismissNoticeFor(environmentId, wanted);
  if (deps.os !== "ios" && deps.os !== "android") return;
  try {
    const presented = await deps.getPresentedNotifications();
    const dismissals: Array<Promise<unknown>> = [];
    for (const notification of presented) {
      const target = extractMailNotificationTarget({ notification });
      if (target === null || target.environmentId !== environmentId || !wanted.has(target.mailId)) {
        continue;
      }
      const identifier = presentedNotificationIdentifier(notification);
      if (identifier !== null) {
        dismissals.push(deps.dismissNotification(identifier).catch(() => undefined));
      }
    }
    if (dismissals.length > 0) await Promise.all(dismissals);
  } catch {}
}

export async function handleMailClearPushCore(
  deps: MailNotificationClearDeps,
  clear: MailNotificationClear,
): Promise<void> {
  await clearDeliveredMailNotificationsCore(deps, clear.environmentId, clear.clearedMailIds);
  if (deps.os === "ios" && clear.badge !== null) {
    try {
      await deps.setBadgeCount(clear.badge);
    } catch {}
  }
}
