import type { EnvironmentId, MailId, MailStatus, MailSummary } from "@t3tools/contracts";

export interface MailNotificationSnapshot {
  readonly environmentId: EnvironmentId;
  readonly states: ReadonlyMap<MailId, MailStatus>;
}

export function newWaitingMails(
  previous: MailNotificationSnapshot | null,
  next: {
    readonly environmentId: EnvironmentId;
    readonly mails: ReadonlyArray<MailSummary>;
  },
): {
  readonly snapshot: MailNotificationSnapshot;
  readonly arrived: ReadonlyArray<MailSummary>;
} {
  const states = new Map<MailId, MailStatus>();
  for (const mail of next.mails) states.set(mail.id, mail.status);
  const snapshot = { environmentId: next.environmentId, states };
  if (previous === null || previous.environmentId !== next.environmentId) {
    return { snapshot, arrived: [] };
  }
  const arrived = next.mails.filter((mail) => {
    if (mail.status.state !== "open") return false;
    const before = previous.states.get(mail.id);
    if (before?.state === "delayed") return mail.queuedAt === before.until;
    return before?.state !== "open";
  });
  return { snapshot, arrived };
}
