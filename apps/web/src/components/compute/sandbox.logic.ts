import type { ComputeGrant, ComputeRawPermission } from "@t3tools/contracts";

/** One path a line, as typed. */
export const parseLines = (text: string): string[] => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  ),
];

/** The message without the subject that the list shows, which is its first paragraph as one line. */
export function afterSubject(message: string, subject: string): string {
  const end = message.search(/\n[^\S\n]*\n/);
  const first = end === -1 ? message : message.slice(0, end);
  const line = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line(first) === line(subject) ? message.slice(first.length).trim() : message;
}

/** Ends on the hour, so asking again after a lost answer sends the same request. */
export function grantExpiresAtMs(seconds: number, nowMs = Date.now()): number {
  const hourMs = 3_600_000;
  return Math.ceil((nowMs + seconds * 1000) / hourMs) * hourMs;
}

export type RawAccess = "read" | "write" | "exec";

/** Only `exec` runs commands. The file levels never carry it. */
export const RAW_ACCESS_OPERATIONS: Record<RawAccess, readonly ComputeRawPermission[]> = {
  read: ["read"],
  write: ["read", "write"],
  exec: ["read", "write", "exec"],
};

export const isActiveGrant = (grant: ComputeGrant, nowMs: number) =>
  grant.revokedAtMs === null && grant.expiresAtMs > nowMs;

const pad = (value: number) => String(value).padStart(2, "0");

/** The last day before an end, as a date input holds it. */
export function lastDayOf(endsAtMs: number): string {
  const day = new Date(endsAtMs - 1);
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/** When a day from a date input is over, or null for a day not typed to its end. */
export function endOfDayMs(text: string): number | null {
  const [year, month, day] = text.split("-").map(Number);
  return year && month && day ? new Date(year, month - 1, day + 1).getTime() : null;
}
