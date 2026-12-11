import { msg } from "gt-react-native";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenRunFailure,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  threadSearchMatchKey,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  createInboxReturnTracker,
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { filterPinnedRowsByChips, type PinChip } from "@t3tools/client-runtime/state/pin-chips";
import {
  groupThreadsByCreatedDay,
  pullRequestShelfMatches,
  resolveSidebarThreadSection,
  sortThreadsByBurnRate,
  threadWatchesPullRequest,
  type PullRequestShelfFilter,
  type WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import {
  isBackgroundedThread,
  isListedThreadLineage,
  type EnvironmentId,
  type PinTagSlug,
  type ProjectId,
} from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import type { MenuAction } from "@react-native-menu/menu";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import { formatCreatedTime, formatDayHeading } from "./threadListCreatedDays";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderDrivers(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<string> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread);
  const drivers = stack.flatMap((instanceId) => {
    const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
    return driver === undefined ? [] : [driver];
  });
  const currentDriver = providers.find(
    (provider) => provider.instanceId === stack[stack.length - 1],
  )?.driver;
  return currentDriver === undefined ? [] : drivers;
}

export type ThreadListV2Status =
  | "approval"
  | "input"
  | "request"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";
export type ThreadListV2Shelf = "review" | "working" | "snoozed" | "backgrounded" | "settled";

export type ThreadListV2SwipeAction =
  | "archive"
  | "settle"
  | "unsettle"
  | "snooze"
  | "unsnooze"
  | "foreground";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: "card" | "slim";
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
  readonly backgrounded?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.backgrounded === true) {
    return { primary: "foreground", secondary: null };
  }
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

// Nested keeps iOS menus short: UIKit scrolls a taller menu, and that scroll
// cancels press-drag-release selection.
export function layoutThreadListV2RowMenuActions(
  input: {
    readonly nested: boolean;
    readonly direct: readonly MenuAction[];
    readonly reorder: readonly MenuAction[];
    readonly pin: readonly MenuAction[];
    readonly secondary: readonly MenuAction[];
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  if (!input.nested) {
    return [...input.direct, ...input.reorder, ...input.pin, ...input.secondary];
  }
  return [
    ...input.direct,
    ...input.pin,
    {
      id: "more",
      title: resolve(msg("More", { $context: "menu that holds more thread actions" })),
      image: "ellipsis.circle",
      subactions: [
        ...(input.reorder.length > 1
          ? [
              {
                id: "arrange-menu",
                title: resolve(msg("Arrange", { $context: "submenu for reordering threads" })),
                image: "arrow.up.arrow.down",
                subactions: [...input.reorder],
              },
            ]
          : input.reorder),
        ...input.secondary,
      ],
    },
  ];
}

export function resolveThreadListV2SnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListV2LayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = 25;

export function threadHasUnseenCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  const status = thread.latestRun?.status;
  if (status === "interrupted" || status === "cancelled") return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export function resolveThreadListV2Status(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
    | "pendingBackgroundTasks"
  >,
): ThreadListV2Status {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest?.kind === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest?.kind === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) {
    return "waiting";
  }
  return "ready";
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: "card" | "slim";
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg("Woke", { $context: "thread came back from snooze" }))
        : (input.statusLabel ?? input.timeLabel);
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, or waiting if background work holds it. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] &
    Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): ThreadListV2Status {
  const status = resolveThreadListV2Status(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  if (hasUnseenRunFailure(thread)) return status;
  return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ? "waiting" : "ready";
}

function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortThreadsForListV2<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly environmentId?: string | undefined;
  },
>(threads: readonly T[]): T[] {
  return sortActiveThreadsByOrderKey(threads);
}

export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly backgroundedShelfEnabled?: boolean;
  readonly reviewShelfEnabled?: boolean;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const checkWorking = input.isWorking ?? isThreadWorking;
  const threads = input.threads.filter((thread) => {
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) return false;
    if (
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true
    ) {
      return false;
    }
    if (input.backgroundedShelfEnabled === true && isBackgroundedThread(thread.source)) {
      return false;
    }
    if (
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      effectiveSnoozed(thread, { now: input.now })
    ) {
      return false;
    }
    if ((thread.pinnedAt != null) !== (input.section === "pinned")) return false;
    if (
      input.section === "active" &&
      input.reviewShelfEnabled === true &&
      checkWorking(thread) &&
      threadWatchesPullRequest(thread)
    ) {
      return false;
    }
    return true;
  });
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly snoozed: boolean;
  readonly backgrounded: boolean;
  readonly pinned: boolean;
  readonly review: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
  /** Listed by creation date: its time label is when the thread was created. */
  readonly created?: boolean;
}

export interface ThreadListV2ShelfMeta {
  readonly shelf: ThreadListV2Shelf;
  readonly count: number;
  readonly headerIndex: number;
}

export interface ThreadListV2DayMeta {
  readonly dayKey: string;
  /** A thread of the day, for the heading's date. */
  readonly createdAt: string;
  readonly headerIndex: number;
}

/** Pin classes the chips show; pinned rows of the other classes stay out of the list. */
export interface ThreadListV2PinFilter {
  readonly classByKey: ReadonlyMap<string, PinTagSlug>;
  readonly shown: ReadonlyArray<PinTagSlug>;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  /** Visible shelves in list order, each pointing to where its rows begin in `items`. */
  readonly shelves: ReadonlyArray<ThreadListV2ShelfMeta>;
  /** The created-date view's day headings, each pointing to where its rows begin in `items`. */
  readonly days: ReadonlyArray<ThreadListV2DayMeta>;
  /** Pinned rows the pin chips hide; reordering waits until every pinned row shows. */
  readonly hiddenPinnedCount: number;
  readonly reviewCount: number;
  readonly reviewFilterCounts: Readonly<Record<PullRequestShelfFilter, number>>;
  readonly workingCount: number;
  readonly snoozedCount: number;
  readonly backgroundedCount: number;
  readonly settledCount: number;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2ShelfListItem {
  readonly type: "v2-shelf";
  readonly key: `v2-shelf:${ThreadListV2Shelf}`;
  readonly shelf: ThreadListV2Shelf;
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
  readonly filter?: PullRequestShelfFilter;
  readonly filterCounts?: Readonly<Record<PullRequestShelfFilter, number>>;
  readonly sort?: WorkingShelfSort;
}

export interface ThreadListV2DayListItem {
  readonly type: "v2-day";
  readonly key: `v2-day:${string}`;
  readonly label: string;
}

export interface ThreadListV2PinChipsListItem {
  readonly type: "v2-pin-chips";
  readonly key: "v2-pin-chips";
  readonly chips: ReadonlyArray<PinChip>;
  readonly shown: ReadonlyArray<PinTagSlug>;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2ShelfListItem
  | ThreadListV2DayListItem
  | ThreadListV2PinChipsListItem;

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-pending" ||
    value.type === "v2-shelf" ||
    value.type === "v2-day" ||
    value.type === "v2-pin-chips"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.backgrounded === item.item.backgrounded &&
        previous.item.pinned === item.item.pinned &&
        previous.item.review === item.item.review &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.item.created === item.item.created &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-shelf":
      return (
        previous.type === "v2-shelf" &&
        previous.shelf === item.shelf &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled &&
        previous.filter === item.filter &&
        previous.filterCounts?.all === item.filterCounts?.all &&
        previous.filterCounts?.draft === item.filterCounts?.draft &&
        previous.filterCounts?.open === item.filterCounts?.open &&
        previous.sort === item.sort
      );
    case "v2-day":
      return previous.type === "v2-day" && previous.label === item.label;
    case "v2-pin-chips":
      return (
        previous.type === "v2-pin-chips" &&
        previous.chips === item.chips &&
        previous.shown.length === item.shown.length &&
        previous.shown.every((slug, index) => slug === item.shown[index])
      );
  }
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed, backgrounded } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant === "card" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      threadHasUnseenCompletion(thread))
  )
    return "";
  if (item.created === true) return formatCreatedTime(thread.createdAt);
  const settledTimestamp =
    variant === "slim" && !snoozed && !backgrounded ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

const EMPTY_REVIEW_FILTER_COUNTS: Readonly<Record<PullRequestShelfFilter, number>> = {
  all: 0,
  draft: 0,
  open: 0,
};

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly shelves?: ReadonlyArray<ThreadListV2ShelfMeta>;
  readonly reviewShelfExpanded?: boolean;
  readonly reviewShelfFilter?: PullRequestShelfFilter;
  readonly reviewFilterCounts?: Readonly<Record<PullRequestShelfFilter, number>>;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfSort?: WorkingShelfSort;
  readonly snoozedShelfExpanded?: boolean;
  readonly backgroundedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly days?: ReadonlyArray<ThreadListV2DayMeta>;
  /** Pin chips sit above the pinned rows; empty draws no row. */
  readonly pinChips?: ReadonlyArray<PinChip>;
  readonly shownPinClasses?: ReadonlyArray<PinTagSlug>;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threadItems = input.items.map((item): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      !item.backgrounded &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    const move =
      item.variant === "card" && !item.review && item.created !== true
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    return {
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListV2ListItem => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const shelves = (input.shelves ?? []).filter((shelf) => shelf.count > 0);
  const firstShelfIndex = shelves[0]?.headerIndex ?? threadItems.length;
  const days = input.days ?? [];
  const firstHeaderIndex = Math.min(firstShelfIndex, days[0]?.headerIndex ?? threadItems.length);
  const pinChips = input.pinChips ?? [];
  const result: ThreadListV2ListItem[] = [
    ...(pinChips.length > 0
      ? [
          {
            type: "v2-pin-chips",
            key: "v2-pin-chips",
            chips: pinChips,
            shown: input.shownPinClasses ?? [],
          } satisfies ThreadListV2PinChipsListItem,
        ]
      : []),
    ...pendingItems,
    ...threadItems.slice(0, firstHeaderIndex),
  ];
  for (let index = 0; index < days.length; index += 1) {
    const day = days[index]!;
    const endIndex = days[index + 1]?.headerIndex ?? threadItems.length;
    result.push({
      type: "v2-day",
      key: `v2-day:${day.dayKey}`,
      label: formatDayHeading(day.createdAt, Date.parse(input.snoozeLabelNow ?? ""), resolve),
    });
    result.push(...threadItems.slice(day.headerIndex, endIndex));
  }
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const shelfExpanded = (shelf: ThreadListV2Shelf): boolean => {
    switch (shelf) {
      case "review":
        return input.reviewShelfExpanded !== false;
      case "working":
        return input.workingShelfExpanded === true;
      case "snoozed":
        return input.snoozedShelfExpanded === true;
      case "backgrounded":
        return input.backgroundedShelfExpanded === true;
      case "settled":
        return input.settledShelfExpanded !== false;
    }
  };
  for (let index = 0; index < shelves.length; index += 1) {
    const meta = shelves[index]!;
    const endIndex = shelves[index + 1]?.headerIndex ?? threadItems.length;
    result.push({
      type: "v2-shelf",
      key: `v2-shelf:${meta.shelf}`,
      shelf: meta.shelf,
      count: meta.count,
      expanded: shelfExpanded(meta.shelf),
      disabled: shelfDisabled,
      ...(meta.shelf === "review"
        ? {
            filter: input.reviewShelfFilter ?? "all",
            filterCounts: input.reviewFilterCounts ?? {
              all: meta.count,
              draft: 0,
              open: 0,
            },
          }
        : {}),
      ...(meta.shelf === "working"
        ? {
            sort: input.workingShelfSort ?? "recent",
          }
        : {}),
    });
    result.push(...threadItems.slice(meta.headerIndex, endIndex));
  }
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

// Immutable shells and field-only sorting make element-identical inputs produce identical output.
let lastSettledInput: ReadonlyArray<EnvironmentThreadShell> = [];
let lastSettledOutput: ReadonlyArray<EnvironmentThreadShell> = [];

function sortSettledThreadsReusingLast(
  settled: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (settled.length === lastSettledInput.length) {
    let same = true;
    for (let index = 0; index < settled.length; index += 1) {
      if (settled[index] !== lastSettledInput[index]) {
        same = false;
        break;
      }
    }
    if (same) return lastSettledOutput;
  }
  lastSettledInput = settled;
  lastSettledOutput = sortSettledThreads(settled);
  return lastSettledOutput;
}

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly reviewShelfEnabled?: boolean;
  readonly reviewShelfExpanded?: boolean;
  readonly reviewShelfFilter?: PullRequestShelfFilter;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfSort?: WorkingShelfSort;
  readonly burnRates?: ReadonlyMap<string, number>;
  readonly backgroundedShelfEnabled?: boolean;
  readonly backgroundedShelfExpanded?: boolean;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
  readonly pinFilter?: ThreadListV2PinFilter;
  /**
   * Lists every thread below the pinned rows newest created first, in days, down to `since`: the
   * oldest moment every environment has loaded all its threads for (null when all is loaded).
   */
  readonly createdView?: { readonly since: string | null };
}): ThreadListV2Layout {
  const now = input.now;
  const reviewShelfEnabled = input.reviewShelfEnabled === true;
  const workingShelfEnabled = input.workingShelfEnabled === true;
  const backgroundedShelfEnabled = input.backgroundedShelfEnabled === true;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            backgroundedShelfEnabled,
            reviewShelfEnabled,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const query = foldSearchQuery(input.searchQuery);
  const nowMs = Date.parse(now);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;

  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const review: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  const backgrounded: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  let nextSnoozeWakeAt: string | null = null;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const listedThreads = input.threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      (input.environmentId === null || thread.environmentId === input.environmentId) &&
      (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // The same matches as the command palette, typo fallback included. Only
  // listed threads are ranked: a hidden exact match must not turn typos off.
  const rankedMatches =
    query.length > 0
      ? rankSearchItems(listedThreads, (thread, options) =>
          scoreThreadSearch(query, threadSearchSubject(thread, null), nowMs, {
            ...options,
            picks: false,
          }),
        ).map(({ item }) => item)
      : null;
  const matchingThreads = rankedMatches === null ? null : new Set(rankedMatches);
  // Threads listed only because their messages match; only their rows show
  // the message and open at it.
  const contentOnlyThreadKeys = new Set<string>();
  for (const thread of listedThreads) {
    if (matchingThreads !== null && !matchingThreads.has(thread)) {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      if (input.matchedThreadKeys?.has(key) !== true) continue;
      contentOnlyThreadKeys.add(key);
    }
    const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
    const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
    const hasQueuedMessages =
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
    const section = resolveSidebarThreadSection({
      backgrounded: backgroundedShelfEnabled && isBackgroundedThread(thread.source),
      snoozed: supportsSnooze && effectiveSnoozed(thread, { now }),
      settled: supportsSettlement && thread.settledOverride === "settled" && !hasQueuedMessages,
      pinned: thread.pinnedAt != null,
    });
    if (section === "backgrounded") {
      backgrounded.push(thread);
      continue;
    }
    if (section === "snoozed") {
      snoozed.push(thread);
      if (
        thread.snoozedUntil != null &&
        (nextSnoozeWakeAt === null ||
          parseTimestampMs(thread.snoozedUntil) < parseTimestampMs(nextSnoozeWakeAt))
      ) {
        nextSnoozeWakeAt = thread.snoozedUntil;
      }
      continue;
    }
    if (section === "settled") {
      settled.push(thread);
      continue;
    }
    if (section === "pinned") {
      pinned.push(thread);
      continue;
    }
    const workingNow = (input.isWorking ?? isThreadWorking)(thread);
    if (reviewShelfEnabled && workingNow && threadWatchesPullRequest(thread)) {
      review.push(thread);
    } else if (workingShelfEnabled && workingNow) {
      working.push(thread);
    } else {
      active.push(thread);
    }
  }

  if (rankedMatches !== null) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const slim = new Set([...snoozed, ...backgrounded, ...settled]);
    const snoozedThreads = new Set(snoozed);
    const backgroundedThreads = new Set(backgrounded);
    const pinnedThreads = new Set(pinned);
    const reviewThreads = new Set(review);
    const threadByKey = new Map(
      listedThreads.map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      ]),
    );
    const contentOnly = [...(input.matchedThreadKeys ?? [])].flatMap((key) => {
      const thread = contentOnlyThreadKeys.has(key) ? threadByKey.get(key) : undefined;
      return thread ? [thread] : [];
    });
    const results = [...rankedMatches, ...contentOnly];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        backgrounded: backgroundedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        review: reviewThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      shelves: [],
      days: [],
      hiddenPinnedCount: 0,
      reviewCount: 0,
      reviewFilterCounts: EMPTY_REVIEW_FILTER_COUNTS,
      workingCount: 0,
      snoozedCount: 0,
      backgroundedCount: 0,
      settledCount: 0,
      nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  const orderedActive = workingShelfEnabled
    ? sortInboxThreadsByReturn(active, input.inboxReturnAt)
    : applyPendingThreadOrder(sortThreadsForListV2(active), "active", pending);
  const orderedReview = sortWorkingThreadsBySend(review);
  const reviewFilterCounts: Readonly<Record<PullRequestShelfFilter, number>> =
    orderedReview.length === 0
      ? EMPTY_REVIEW_FILTER_COUNTS
      : {
          all: orderedReview.length,
          draft: orderedReview.filter((thread) => pullRequestShelfMatches(thread, "draft")).length,
          open: orderedReview.filter((thread) => pullRequestShelfMatches(thread, "open")).length,
        };
  const orderedWorkingBySend = sortWorkingThreadsBySend(working);
  const orderedWorking =
    input.workingShelfSort === "burn" && input.burnRates
      ? sortThreadsByBurnRate(orderedWorkingBySend, input.burnRates, (thread) =>
          threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        )
      : orderedWorkingBySend;
  const orderedSnoozed = [...snoozed].sort(
    (left, right) =>
      parseTimestampMs(left.snoozedUntil ?? "") - parseTimestampMs(right.snoozedUntil ?? ""),
  );
  const orderedBackgrounded = sortThreadsForListV2(backgrounded);
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const reviewFilter = input.reviewShelfFilter ?? "all";
  // The selected thread stays listed even when the review filter or a collapsed shelf would hide it.
  const visibleReview =
    input.reviewShelfExpanded !== false
      ? orderedReview.filter(
          (thread) =>
            pullRequestShelfMatches(thread, reviewFilter) ||
            `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        )
      : orderedReview.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleWorking =
    input.workingShelfExpanded === true
      ? orderedWorking
      : orderedWorking.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleSnoozed =
    input.snoozedShelfExpanded === true
      ? orderedSnoozed
      : orderedSnoozed.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleBackgrounded =
    input.backgroundedShelfExpanded === true
      ? orderedBackgrounded
      : orderedBackgrounded.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const orderedSettled = sortSettledThreadsReusingLast(settled);
  const listedSettled =
    input.isListedSettled === undefined
      ? orderedSettled
      : orderedSettled.filter(input.isListedSettled);
  const settledTotal = orderedSettled.length + (input.unloadedSettledCount ?? 0);
  const settledLimit = input.settledLimit ?? Number.POSITIVE_INFINITY;
  const limitedSettled =
    listedSettled.length > settledLimit ? listedSettled.slice(0, settledLimit) : listedSettled;
  const selectedSettled =
    selectedThreadKey === null ||
    limitedSettled.some((thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey)
      ? undefined
      : orderedSettled.find(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const pagedSettled =
    selectedSettled === undefined ? limitedSettled : [...limitedSettled, selectedSettled];
  const visibleSettled =
    input.settledShelfExpanded !== false
      ? pagedSettled
      : pagedSettled.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );

  const items: ThreadListV2Item[] = [];
  const shelves: ThreadListV2ShelfMeta[] = [];
  const orderedPinned = applyPendingThreadOrder(
    sortPinnedThreadsByOrderKey(pinned),
    "pinned",
    pending,
  );
  const displayedPinned =
    input.pinFilter === undefined
      ? orderedPinned
      : filterPinnedRowsByChips(
          orderedPinned,
          (thread) => `${thread.environmentId}:${thread.id}`,
          input.pinFilter.classByKey,
          input.pinFilter.shown,
          selectedThreadKey,
        );
  for (const thread of displayedPinned) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      backgrounded: false,
      pinned: true,
      review: false,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  if (input.createdView !== undefined) {
    const snoozedThreads = new Set(snoozed);
    const reviewThreads = new Set(review);
    const settledThreads = new Set(listedSettled);
    const days: ThreadListV2DayMeta[] = [];
    for (const day of groupThreadsByCreatedDay(
      [...orderedActive, ...orderedReview, ...orderedWorking, ...orderedSnoozed, ...listedSettled],
      input.createdView.since,
      // The open thread keeps its row, as on the shelves, even when older than the range.
      selectedThreadKey,
    )) {
      days.push({
        dayKey: day.dayKey,
        createdAt: day.threads[0]!.createdAt,
        headerIndex: items.length,
      });
      for (const thread of day.threads) {
        const isSnoozed = snoozedThreads.has(thread);
        const slim = isSnoozed || settledThreads.has(thread);
        items.push({
          thread,
          variant: slim ? "slim" : "card",
          snoozed: isSnoozed,
          backgrounded: false,
          pinned: false,
          review: reviewThreads.has(thread),
          wokeAt: slim ? null : resolveThreadListV2WokeAt(thread, { now }),
          isLast: false,
          created: true,
        });
      }
    }
    const lastCreated = items.at(-1);
    if (lastCreated) items[items.length - 1] = { ...lastCreated, isLast: true };
    return {
      items,
      hiddenSettledCount: 0,
      listedSettledThreads: listedSettled,
      shelves: [],
      days,
      hiddenPinnedCount: orderedPinned.length - displayedPinned.length,
      reviewCount: orderedReview.length,
      reviewFilterCounts,
      workingCount: orderedWorking.length,
      snoozedCount: orderedSnoozed.length,
      backgroundedCount: orderedBackgrounded.length,
      settledCount: settledTotal,
      nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }
  for (const thread of orderedActive) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      backgrounded: false,
      pinned: false,
      review: false,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  if (orderedReview.length > 0) {
    shelves.push({ shelf: "review", count: orderedReview.length, headerIndex: items.length });
    for (const thread of visibleReview) {
      items.push({
        thread,
        variant: "card",
        snoozed: false,
        backgrounded: false,
        pinned: false,
        review: true,
        wokeAt: resolveThreadListV2WokeAt(thread, { now }),
        isLast: false,
      });
    }
  }
  if (orderedWorking.length > 0) {
    shelves.push({ shelf: "working", count: orderedWorking.length, headerIndex: items.length });
    for (const thread of visibleWorking) {
      items.push({
        thread,
        variant: "card",
        snoozed: false,
        backgrounded: false,
        pinned: false,
        review: false,
        wokeAt: resolveThreadListV2WokeAt(thread, { now }),
        isLast: false,
      });
    }
  }
  if (orderedSnoozed.length > 0) {
    shelves.push({ shelf: "snoozed", count: orderedSnoozed.length, headerIndex: items.length });
    for (const thread of visibleSnoozed) {
      items.push({
        thread,
        variant: "slim",
        snoozed: true,
        backgrounded: false,
        pinned: false,
        review: false,
        wokeAt: null,
        isLast: false,
      });
    }
  }
  if (orderedBackgrounded.length > 0) {
    shelves.push({
      shelf: "backgrounded",
      count: orderedBackgrounded.length,
      headerIndex: items.length,
    });
    for (const thread of visibleBackgrounded) {
      items.push({
        thread,
        variant: "slim",
        snoozed: false,
        backgrounded: true,
        pinned: false,
        review: false,
        wokeAt: null,
        isLast: false,
      });
    }
  }
  if (settledTotal > 0) {
    shelves.push({ shelf: "settled", count: settledTotal, headerIndex: items.length });
    for (const thread of visibleSettled) {
      items.push({
        thread,
        variant: "slim",
        snoozed: false,
        backgrounded: false,
        pinned: false,
        review: false,
        wokeAt: null,
        isLast: false,
      });
    }
  }
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    hiddenSettledCount: Math.max(0, settledTotal - pagedSettled.length),
    listedSettledThreads: listedSettled,
    shelves,
    days: [],
    hiddenPinnedCount: orderedPinned.length - displayedPinned.length,
    reviewCount: orderedReview.length,
    reviewFilterCounts,
    workingCount: orderedWorking.length,
    snoozedCount: orderedSnoozed.length,
    backgroundedCount: orderedBackgrounded.length,
    settledCount: settledTotal,
    nextSnoozeWakeAt,
    contentOnlyThreadKeys,
  };
}
