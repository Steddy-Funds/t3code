import type { EnvironmentId, MailSummary } from "@t3tools/contracts";

export interface MailNotificationSnapshot {
  readonly environmentId: EnvironmentId;
  readonly states: ReadonlyMap<string, MailSummary["status"]["state"]>;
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
  const states = new Map<string, MailSummary["status"]["state"]>();
  for (const mail of next.mails) states.set(mail.id, mail.status.state);
  const snapshot: MailNotificationSnapshot = { environmentId: next.environmentId, states };
  if (previous === null || previous.environmentId !== next.environmentId) {
    return { snapshot, arrived: [] };
  }
  const arrived = next.mails.filter(
    (mail) => mail.status.state === "open" && previous.states.get(mail.id) !== "open",
  );
  return { snapshot, arrived };
}
