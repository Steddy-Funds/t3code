import type { MailSummary } from "@t3tools/contracts";

export interface FireReminderSlot {
  readonly day: string;
  readonly at: string;
  readonly atMs: number;
}

export interface ParsedFireReminderQuestion {
  readonly device: string;
  readonly draftId: string;
  readonly rev: number;
}

export function formatLocalDay(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function nextReminderSlot(
  nowMs: number,
  reminderAt: string | null,
  alreadySentDay?: string | null,
): FireReminderSlot | null {
  if (reminderAt === null) return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(reminderAt);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const now = new Date(nowMs);
  const todayDay = formatLocalDay(now);
  const todayTarget = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    minute,
    0,
    0,
  );
  if (alreadySentDay === todayDay || nowMs >= todayTarget.getTime()) {
    const tomorrowTarget = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
      hour,
      minute,
      0,
      0,
    );
    return {
      day: formatLocalDay(tomorrowTarget),
      at: tomorrowTarget.toISOString(),
      atMs: tomorrowTarget.getTime(),
    };
  }
  return {
    day: todayDay,
    at: todayTarget.toISOString(),
    atMs: todayTarget.getTime(),
  };
}

export function msUntilLocalDayRollover(nowMs: number): number {
  const now = new Date(nowMs);
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0);
  return Math.max(1_000, nextMidnight.getTime() - nowMs);
}

export function parseFireReminderQuestionId(questionId: string): ParsedFireReminderQuestion | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(questionId);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) return null;
  const [tag, device, draftId, rev] = parsed as unknown[];
  if (
    tag !== "fire" ||
    typeof device !== "string" ||
    device.trim().length === 0 ||
    typeof draftId !== "string" ||
    draftId.trim().length === 0 ||
    typeof rev !== "number" ||
    !Number.isInteger(rev) ||
    rev < 0
  ) {
    return null;
  }
  return { device, draftId, rev };
}

export function isFireReminderMail(mail: Pick<MailSummary, "kind" | "origin">): boolean {
  return (
    mail.kind === "reminder" &&
    mail.origin.claimed.origin === "t3" &&
    mail.origin.claimed.thread === undefined
  );
}
