import type {
  ComputeAdapter,
  ComputeBudgetPolicy,
  ComputeCommitProblem,
  ComputeCommits,
  ComputeGrant,
  ComputeInventory,
  ComputeRawPermission,
} from "@t3tools/contracts";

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

export const shortCommit = (id: string) => id.slice(0, 7);

/** The message without the subject that the list shows, which is its first paragraph as one line. */
export function afterSubject(message: string, subject: string): string {
  const end = message.search(/\n[^\S\n]*\n/);
  const first = end === -1 ? message : message.slice(0, end);
  const line = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line(first) === line(subject) ? message.slice(first.length).trim() : message;
}

/** The commits are fine then. Only the branch can't take them. */
export const isTakenBranch = (rule: ComputeCommitProblem["rule"]) =>
  rule === "diverged" || rule === "checked_out";

export const COMMIT_PROMPT = "Commit your changes.";
export const pullRequestPrompt = (branch: string) => `Open a pull request for \`${branch}\`.`;

/** Asks the agent to change its commits so that all of them can leave the sandbox. */
export function fixCommitsPrompt({
  base,
  problems,
}: Pick<ComputeCommits, "base" | "problems">): string {
  const again = problems.find(({ rule }) => rule === "history" || rule === "invalid_object");
  if (again) {
    const start = again.rule === "history" ? again.commit : base;
    // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt sent to the agent
    return `Your commits can't leave the sandbox as they are. Run \`git reset --soft ${start}\` and commit the work again with normal Git commands.`;
  }
  if (problems.some(({ rule }) => rule === "too_many")) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt sent to the agent
    return `At most 100 commits can leave the sandbox at once. Squash yours, for example with \`git rebase -i ${base}\`.`;
  }
  return [
    "These changes can't leave the sandbox:",
    ...problems.map(
      ({ rule, commit, path }) =>
        `- ${path === undefined ? "a file" : JSON.stringify(path)} in commit ${shortCommit(commit)} (${rule.replaceAll("_", " ")})`,
    ),
    "Take them out of those commits themselves, for example with fixup commits and `git rebase -i --autosquash`. A later commit on top does not help.",
  ].join("\n");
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

/** Whether new sandboxes can be made at a provider: not at one switched off or being emptied. */
export const takesNew = ({ enabled, draining, off, capabilities }: ComputeAdapter) =>
  enabled && !draining && !off && capabilities.includes("create");

/** A new sandbox at one provider, which T3 makes without a grant at the lowest price saved for it. */
export interface NewSandbox {
  readonly key: string;
  readonly adapter: ComputeAdapter;
  readonly hourlyMicros: number;
}

export const newSandboxes = ({ adapters, budget }: ComputeInventory): readonly NewSandbox[] =>
  (budget?.policy.createWithoutAsking ?? [])
    .flatMap((adapterId) => {
      const adapter = adapters.find((candidate) => candidate.adapterId === adapterId);
      const prices = (budget?.policy.rates ?? []).flatMap((rate) =>
        rate.adapterId === adapterId ? [rate.hourlyMicros] : [],
      );
      return adapter && takesNew(adapter) && prices.length > 0
        ? [{ key: `new:${adapterId}`, adapter, hourlyMicros: Math.min(...prices) }]
        : [];
    })
    .sort((a, b) => a.hourlyMicros - b.hourlyMicros);

/** `github.com`, of a remote given as `host/owner/repository`. A remote on disk is named by its folder. */
export const gitHost = (remote: string) => {
  const parts = remote.split("/").filter(Boolean);
  return (/^([/.~]|[a-z]:|file:)/i.test(remote) ? parts.at(-1) : parts[0]) ?? remote;
};
