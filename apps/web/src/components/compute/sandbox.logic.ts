import type { ComputeBudgetPolicy, ComputeGrant, ComputeRawPermission } from "@t3tools/contracts";

/** One path a line, as typed. */
export const parseLines = (text: string): string[] => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  ),
];

/** Skills come from one fixed commit, so only its full hash will do. */
export const isFullCommit = (text: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text);

/** The message without the subject that the list shows, which is its first paragraph as one line. */
export function afterSubject(message: string, subject: string): string {
  const end = message.search(/\n[^\S\n]*\n/);
  const first = end === -1 ? message : message.slice(0, end);
  const line = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line(first) === line(subject) ? message.slice(first.length).trim() : message;
}

const HOUR_SECONDS = 3600;
export const SANDBOX_DURATIONS = [1, 4, 8, 24, 72, 168].map((hours) => hours * HOUR_SECONDS);
/** Among durations: as long as the sandbox itself lasts, which changes every second. */
export const UNTIL_STOP = 0;

/** Ends on the hour, so asking again after a lost answer sends the same request. */
export function grantExpiresAtMs(seconds: number, nowMs = Date.now()): number {
  const hourMs = HOUR_SECONDS * 1000;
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

/** An amount of `unit`s as typed, in the whole base units the server takes. Zero only if `min` is 0. */
export function parseAmount(text: string, unit: number, min: 0 | 1 = 1): number | null {
  const value = Number(text.trim().replace(",", "."));
  if (text.trim() === "" || !Number.isFinite(value)) return null;
  const amount = Math.round(value * unit);
  return Number.isSafeInteger(amount) && amount >= min ? amount : null;
}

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

/** When the money counts from: a new period starts when the old one ended, and none in the future. */
export function periodStartMs(
  current: Pick<ComputeBudgetPolicy, "startsAtMs" | "endsAtMs"> | undefined,
  nowMs: number,
): number {
  // On the hour, so a retry sends the same request.
  const hourMs = HOUR_SECONDS * 1000;
  const hour = Math.floor(nowMs / hourMs) * hourMs;
  return current && nowMs < current.endsAtMs
    ? Math.min(current.startsAtMs, hour)
    : Math.max(current?.endsAtMs ?? 0, hour);
}
