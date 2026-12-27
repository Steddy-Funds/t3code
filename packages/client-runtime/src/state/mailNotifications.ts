import {
  mailNeedsAttention,
  type EnvironmentId,
  type MailId,
  type MailStatus,
  type MailSummary,
} from "@t3tools/contracts";

interface MailNotificationState {
  readonly status: MailStatus;
  readonly queuedAt: MailSummary["queuedAt"];
}

export interface MailNotificationSnapshot {
  readonly environmentId: EnvironmentId;
  readonly states: ReadonlyMap<MailId, MailNotificationState>;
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
  const states = new Map<MailId, MailNotificationState>();
  for (const { id, status, queuedAt } of next.mails) states.set(id, { status, queuedAt });
  const snapshot = { environmentId: next.environmentId, states };
  if (previous === null || previous.environmentId !== next.environmentId) {
    return { snapshot, arrived: [] };
  }
  const arrived = next.mails.filter((mail) => {
    if (!mailNeedsAttention(mail) || mail.broughtBack) return false;
    const before = previous.states.get(mail.id);
    if (
      before === undefined ||
      before.status.state === "incoming" ||
      before.status.state === "closed"
    )
      return true;
    if (before.status.state === "delayed") return mail.queuedAt === before.status.until;
    return mail.queuedAt !== before.queuedAt;
  });
  return { snapshot, arrived };
}
