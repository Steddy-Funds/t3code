import type { ComputeGrant, ComputeRawPermission } from "@t3tools/contracts";

/** One folder a line, as typed. */
export const parseFolders = (text: string): string[] => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  ),
];

const HOUR_SECONDS = 3600;
export const SANDBOX_DURATIONS = [1, 4, 8, 24, 72, 168].map((hours) => hours * HOUR_SECONDS);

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

/** A positive number of `unit`s as typed, in the whole base units the server takes. */
export function parseAmount(text: string, unit: number): number | null {
  const value = Number(text.trim().replace(",", "."));
  if (text.trim() === "" || !Number.isFinite(value) || value <= 0) return null;
  const amount = Math.round(value * unit);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}
