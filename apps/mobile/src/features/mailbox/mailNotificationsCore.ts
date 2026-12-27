import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import { type EnvironmentId, mailNeedsAttention, type MailSummary } from "@t3tools/contracts";

import {
  encodeMailDeepLink,
  extractMailNotificationTarget,
  isSameNotificationDeepLink,
  type MailNotificationClear,
  type MailNotificationTarget,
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
const MAIL_PUSH_DEDUP_WINDOW_MS = 2 * 60 * 1_000;

export function mailMessageVersion(mail: Pick<MailSummary, "queuedAt" | "sentAt">): string {
  return mail.queuedAt ?? mail.sentAt;
}

interface TrackedLocalMailDelivery {
  readonly environmentId: string;
  readonly mailId: string;
  readonly messageVersion: string;
  readonly recordedAt: number;
  status: "pending" | "notified" | "failed";
  readonly notified: Promise<boolean>;
  matchedLegacyPush: boolean;
}

interface TrackedRemoteMailPresentation {
  readonly environmentId: string;
  readonly mailId: string;
  readonly messageVersion: string | null;
  readonly recordedAt: number;
  consumedByVersion: string | null;
}

export interface MailPushDeduplicator {
  readonly recordLocalDelivery: (
    environmentId: string,
    mailId: string,
    messageVersion: string,
    notified: Promise<boolean>,
  ) => void;
  readonly shouldSuppressRemotePush: (
    target: MailNotificationTarget,
    currentMessageVersion?: string | null,
  ) => boolean | Promise<boolean>;
  readonly recordRemotePresented: (target: MailNotificationTarget) => void;
  readonly observeInitialSnapshot: (
    environmentId: string,
    mails: ReadonlyArray<Pick<MailSummary, "id" | "queuedAt" | "sentAt">>,
  ) => void;
  readonly wasRemotePresented: (
    environmentId: string,
    mailId: string,
    messageVersion: string,
  ) => boolean;
  readonly clear: () => void;
}

export function createMailPushDeduplicator(now: () => number = Date.now): MailPushDeduplicator {
  const localDeliveries: Array<TrackedLocalMailDelivery> = [];
  const remotePresentations: Array<TrackedRemoteMailPresentation> = [];

  const prune = () => {
    const cutoff = now() - MAIL_PUSH_DEDUP_WINDOW_MS;
    while (localDeliveries.length > 0 && localDeliveries[0]!.recordedAt < cutoff) {
      localDeliveries.shift();
    }
    while (remotePresentations.length > 0 && remotePresentations[0]!.recordedAt < cutoff) {
      remotePresentations.shift();
    }
  };

  return {
    recordLocalDelivery(environmentId, mailId, messageVersion, notified) {
      prune();
      const existingIndex = localDeliveries.findIndex(
        (entry) =>
          entry.environmentId === environmentId &&
          entry.mailId === mailId &&
          entry.messageVersion === messageVersion,
      );
      if (existingIndex !== -1) localDeliveries.splice(existingIndex, 1);

      const settled = notified.then(
        (ok) => {
          entry.status = ok ? "notified" : "failed";
          return ok;
        },
        () => {
          entry.status = "failed";
          return false;
        },
      );
      const entry: TrackedLocalMailDelivery = {
        environmentId,
        mailId,
        messageVersion,
        recordedAt: now(),
        status: "pending",
        notified: settled,
        matchedLegacyPush: false,
      };
      localDeliveries.push(entry);
      if (localDeliveries.length > MAX_TRACKED_MAIL_DELIVERIES) localDeliveries.shift();
    },

    shouldSuppressRemotePush(target, currentMessageVersion) {
      prune();
      if (target.queuedAt !== undefined) {
        const match = localDeliveries.find(
          (entry) =>
            entry.environmentId === target.environmentId &&
            entry.mailId === target.mailId &&
            entry.messageVersion === target.queuedAt,
        );
        if (!match || match.status === "failed") return false;
        if (match.status === "notified") return true;
        return match.notified;
      }

      for (let index = localDeliveries.length - 1; index >= 0; index -= 1) {
        const entry = localDeliveries[index]!;
        if (
          entry.environmentId !== target.environmentId ||
          entry.mailId !== target.mailId ||
          entry.status === "failed" ||
          entry.matchedLegacyPush
        ) {
          continue;
        }
        if (
          currentMessageVersion !== undefined &&
          currentMessageVersion !== null &&
          entry.messageVersion !== currentMessageVersion
        ) {
          return false;
        }
        if (entry.status === "notified") {
          entry.matchedLegacyPush = true;
          return true;
        }
        return entry.notified.then((ok) => {
          if (ok) entry.matchedLegacyPush = true;
          return ok;
        });
      }
      return false;
    },

    recordRemotePresented(target) {
      prune();
      const messageVersion = target.queuedAt ?? null;
      if (messageVersion !== null) {
        const existingIndex = remotePresentations.findIndex(
          (entry) =>
            entry.environmentId === target.environmentId &&
            entry.mailId === target.mailId &&
            entry.messageVersion === messageVersion,
        );
        if (existingIndex !== -1) remotePresentations.splice(existingIndex, 1);
      }
      remotePresentations.push({
        environmentId: target.environmentId,
        mailId: target.mailId,
        messageVersion,
        recordedAt: now(),
        consumedByVersion: null,
      });
      if (remotePresentations.length > MAX_TRACKED_MAIL_DELIVERIES) remotePresentations.shift();
    },

    observeInitialSnapshot(environmentId, mails) {
      prune();
      if (remotePresentations.length === 0) return;
      const versionByMailId = new Map<string, string>();
      for (const mail of mails) {
        versionByMailId.set(String(mail.id), mailMessageVersion(mail));
      }
      for (const entry of remotePresentations) {
        if (
          entry.environmentId === environmentId &&
          entry.messageVersion === null &&
          entry.consumedByVersion === null
        ) {
          const version = versionByMailId.get(entry.mailId);
          if (version !== undefined) entry.consumedByVersion = version;
        }
      }
    },

    wasRemotePresented(environmentId, mailId, messageVersion) {
      prune();
      for (let index = remotePresentations.length - 1; index >= 0; index -= 1) {
        const entry = remotePresentations[index]!;
        if (entry.environmentId !== environmentId || entry.mailId !== mailId) continue;
        if (entry.messageVersion === messageVersion) return true;
      }
      for (let index = remotePresentations.length - 1; index >= 0; index -= 1) {
        const entry = remotePresentations[index]!;
        if (
          entry.environmentId !== environmentId ||
          entry.mailId !== mailId ||
          entry.messageVersion !== null
        ) {
          continue;
        }
        if (entry.consumedByVersion === messageVersion) return true;
        if (entry.consumedByVersion === null) {
          entry.consumedByVersion = messageVersion;
          return true;
        }
      }
      return false;
    },

    clear() {
      localDeliveries.length = 0;
      remotePresentations.length = 0;
    },
  };
}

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

export interface MailArrivalOutcome {
  readonly notified: boolean;
  readonly audible: boolean;
}

export async function deliverMailArrivalOutcome(
  deps: MailArrivalDeliveryDeps,
  environmentId: EnvironmentId,
  mail: MailSummary,
): Promise<MailArrivalOutcome> {
  const deepLink = encodeMailDeepLink({
    environmentId: String(environmentId),
    mailId: String(mail.id),
  });
  if (deepLink === null || isSameNotificationDeepLink(deepLink, deps.getDeepLinkOnScreen())) {
    return { notified: false, audible: false };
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
        return {
          notified: true,
          audible: deps.os === "ios" && permission.ios?.allowsSound === true,
        };
      }
    } catch {}
  }
  deps.showNotice({
    id: `${environmentId}:${mail.id}`,
    title: mail.title,
    agent,
    deepLink,
  });
  return { notified: false, audible: false };
}

export async function deliverMailArrival(
  deps: MailArrivalDeliveryDeps,
  environmentId: EnvironmentId,
  mail: MailSummary,
): Promise<boolean> {
  return (await deliverMailArrivalOutcome(deps, environmentId, mail)).audible;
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
