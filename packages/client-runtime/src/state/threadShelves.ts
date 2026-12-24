import {
  DEFAULT_SNOOZE_REASONS,
  type EnvironmentId,
  MAX_SHOWN_SNOOZE_REASONS,
  MIN_SHOWN_SNOOZE_REASONS,
  type SnoozeReasonSetting,
  type ThreadId,
  type ThreadPullRequestLink,
  type ThreadSnoozePicker,
  type ThreadSnoozeReason,
} from "@t3tools/contracts";

import { scopedThreadKey } from "../environment/scoped.ts";
import type { AgentTreeSummary } from "./threadShell.ts";

export type SidebarSection =
  | "pinned"
  | "active"
  | "review"
  | "working"
  | "snoozed"
  | "backgrounded"
  | "settled";

/** Shelves the app places threads on; a drop cannot move a thread onto or off of them. */
export function isPlacedSidebarSection(
  section: SidebarSection | null | undefined,
): section is "review" | "working" {
  return section === "review" || section === "working";
}

export type PullRequestShelfFilter = "all" | "draft" | "open";

export type WorkingShelfSort = "recent" | "burn";

/** Hottest agent tree first; threads with no rate keep their order below. */
export function sortThreadsByBurnRate<T>(
  threads: readonly T[],
  rates: ReadonlyMap<string, number>,
  keyOf: (thread: T) => string,
): readonly T[] {
  if (rates.size === 0) return threads;
  return [...threads].sort((a, b) => (rates.get(keyOf(b)) ?? 0) - (rates.get(keyOf(a)) ?? 0));
}

export type PullRequestShelfThread = {
  readonly pullRequests: ReadonlyArray<
    Pick<ThreadPullRequestLink, "watch" | "source" | "snapshot">
  >;
};

// Mirrors the watches that hold the thread open: a merged PR's watch ends without a wake.
function watchedPullRequests(thread: PullRequestShelfThread) {
  return thread.pullRequests.filter(
    (link) =>
      link.watch !== undefined &&
      link.source !== "stack-dismissed" &&
      link.snapshot?.state !== "merged",
  );
}

export function threadWatchesPullRequest(thread: PullRequestShelfThread): boolean {
  return watchedPullRequests(thread).length > 0;
}

export function pullRequestShelfMatches(
  thread: PullRequestShelfThread,
  filter: PullRequestShelfFilter,
): boolean {
  if (filter === "all") return true;
  return watchedPullRequests(thread).some(
    ({ snapshot }) => snapshot?.state === "open" && snapshot.isDraft === (filter === "draft"),
  );
}

export function resolveSidebarThreadSection(input: {
  readonly backgrounded: boolean;
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
}): SidebarSection {
  if (input.backgrounded && !input.settled) return "backgrounded";
  if (input.snoozed) return "snoozed";
  if (input.settled) return "settled";
  if (input.pinned) return "pinned";
  return "active";
}

/**
 * Drops the owner from "owner/repo" names unless another project shares the repo name,
 * so the owner shows only to tell forks apart.
 */
export function shortProjectDisplayNames(
  names: ReadonlyArray<string>,
): ReadonlyMap<string, string> {
  const repoName = (name: string) => name.slice(name.lastIndexOf("/") + 1);
  const counts = new Map<string, number>();
  for (const name of new Set(names)) {
    const repo = repoName(name).toLowerCase();
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return new Map(
    names.map((name) => {
      const repo = repoName(name);
      return [name, (counts.get(repo.toLowerCase()) ?? 0) > 1 ? name : repo] as const;
    }),
  );
}

// Ids are stored in client settings and mobile preferences, so never rename one.
const SIDEBAR_DETAILS_ITEMS = [{ id: "agentLineage", defaultOn: false }] as const;

export type SidebarDetailsItem = (typeof SIDEBAR_DETAILS_ITEMS)[number];
export type SidebarDetailsItemId = SidebarDetailsItem["id"];
export type SidebarDetailsVisibility = Readonly<Record<SidebarDetailsItemId, boolean>>;

export function resolveSidebarDetailsVisibility(settings: {
  readonly sidebarDetailsItems: Readonly<Record<string, boolean>>;
}): SidebarDetailsVisibility {
  return Object.fromEntries(
    SIDEBAR_DETAILS_ITEMS.map((item) => [
      item.id,
      settings.sidebarDetailsItems[item.id] ?? item.defaultOn,
    ]),
  ) as Record<SidebarDetailsItemId, boolean>;
}

export function showsFullAgentLineage(settings: {
  readonly sidebarDetailsItems: Readonly<Record<string, boolean>>;
}): boolean {
  return resolveSidebarDetailsVisibility(settings).agentLineage;
}

/** Stores only changed items, so a later default change reaches everyone else. */
export function setSidebarDetailsItem(
  settings: { readonly sidebarDetailsItems: Readonly<Record<string, boolean>> },
  id: SidebarDetailsItemId,
  on: boolean,
): Record<string, boolean> {
  const item = SIDEBAR_DETAILS_ITEMS.find((candidate) => candidate.id === id);
  const { [id]: _previous, ...rest } = settings.sidebarDetailsItems;
  return on === item?.defaultOn ? rest : { ...rest, [id]: on };
}

/**
 * Active agents show from two, the thread and one more, ones out of reach included; lineage from
 * one agent below it.
 */
export function showsAgentBadge(agents: AgentTreeSummary, fullLineage: boolean): boolean {
  return fullLineage ? agents.size > 1 : agents.live + agents.unreachable >= 2;
}

/** The first shown reasons, at most four. Fewer than two shown falls back to the defaults. */
export function promptSnoozeReasons(
  settings: ReadonlyArray<SnoozeReasonSetting>,
): ReadonlyArray<SnoozeReasonSetting> {
  const shown = settings.filter((reason) => reason.shown).slice(0, MAX_SHOWN_SNOOZE_REASONS);
  return shown.length >= MIN_SHOWN_SNOOZE_REASONS ? shown : DEFAULT_SNOOZE_REASONS;
}

/** A picked wake time: menu presets carry a label, the custom picker's choice does not. */
export interface SnoozeChoice {
  readonly snoozedUntil: string;
  readonly label?: string;
}

export function snoozeChoiceOrigin(choice: SnoozeChoice): {
  readonly picker: ThreadSnoozePicker;
  readonly presetLabel?: string;
} {
  return choice.label === undefined
    ? { picker: "custom" }
    : { picker: "preset", presetLabel: choice.label };
}

export function snoozeReasonAnswer(reason: SnoozeReasonSetting, note = ""): ThreadSnoozeReason {
  const trimmed = note.trim();
  return trimmed
    ? { id: reason.id, label: reason.label, note: trimmed }
    : { id: reason.id, label: reason.label };
}

/**
 * The "By date created" list: newest first, cut at `completeSince` (the oldest moment every thread
 * is loaded for), in runs of the same local calendar day.
 */
export function groupThreadsByCreatedDay<
  T extends {
    readonly createdAt: string;
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
  },
>(
  threads: readonly T[],
  completeSince: string | null,
  keepThreadKey: string | null = null,
): Array<{ readonly dayKey: string; readonly threads: T[] }> {
  const sinceMs = completeSince === null ? Number.NEGATIVE_INFINITY : Date.parse(completeSince);
  const dated = threads.flatMap((thread) => {
    const ms = Date.parse(thread.createdAt);
    if (Number.isNaN(ms)) return [];
    const kept =
      keepThreadKey !== null &&
      scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }) ===
        keepThreadKey;
    return ms < sinceMs && !kept ? [] : [{ thread, ms }];
  });
  dated.sort((left, right) => right.ms - left.ms);
  const days: Array<{ readonly dayKey: string; readonly threads: T[] }> = [];
  for (const { thread, ms } of dated) {
    // Day headings follow the device's calendar, which DateTime does not model.
    // oxlint-disable-next-line effecttsgo/global-date -- This adapter needs direct access to the Node runtime.
    const date = new Date(ms);
    const dayKey = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    const last = days.at(-1);
    if (last?.dayKey === dayKey) last.threads.push(thread);
    else days.push({ dayKey, threads: [thread] });
  }
  return days;
}
