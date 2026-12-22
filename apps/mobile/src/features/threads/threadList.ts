import {
  adjacentGroupMembers,
  threadGroupIcons,
  groupRowsEqual,
  type ThreadGroupRow,
} from "@t3tools/client-runtime/state/thread-groups";
import { type M, mSource, msg, plural, part as gtPart } from "gt-react-native";
import {
  canSnooze,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  filterSearchableThreads,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { arrayElementsEqual, threadKey } from "@t3tools/client-runtime/state/entities";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import {
  buildProjectFolderSections,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  getThreadListOrderedSection,
  layoutThreadGroupSection,
  layoutThreadListRowMenuActions,
  partitionThreadList,
  threadGroupHeadingsEqual,
  withThreadGroupHeadings,
  type ThreadListSection,
  type ThreadListGroupHeading,
  type ThreadListGroupHeadingPlacement,
  type ThreadListGroupListItem,
  projectFolderListItemsAreEqual,
  resolveThreadListSwipeActions,
  resolveThreadSwipeButtons,
  searchThreadList,
  spliceProjectFolderListItems,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListProjectFolder,
  type ThreadListProjectFolderListItem,
  type ThreadListProjectFolderMoreListItem,
  type ThreadListProjectFolders,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  filterPinnedRowsByChips,
  type PinChip,
  type PinSeenEntries,
  resolvePinSelection,
} from "@t3tools/client-runtime/state/pin-chips";
import {
  groupThreadsByCreatedDay,
  pullRequestShelfMatches,
  sortThreadsByBurnRate,
  threadWatchesPullRequest,
  type PullRequestShelfFilter,
  type WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import {
  isBackgroundedThread,
  type EnvironmentId,
  type PinTagSlug,
  type ProjectId,
} from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import { formatCreatedTime, formatDayHeading } from "./threadListCreatedDays";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import type { MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<ThreadListProvider> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread).flatMap((instanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return provider === undefined ? [] : [provider];
  });
  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return stack.at(-1)?.instanceId === currentInstanceId ? stack : [];
}

export type { ThreadListStatus };

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListSnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

export function resolveThreadListSnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, presetOptions(settings), resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListSnoozeMenuSelection(
  input: {
    readonly event: string;
    readonly displayedPresets: ReadonlyArray<SnoozePreset>;
    readonly now: Date;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  m: M,
):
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

export { layoutThreadListRowMenuActions };

const RETURN_SWIPE = { primary: "foreground", secondary: null } as const;

/** A row's own swipe actions. A backgrounded row offers its way back. */
export function resolveThreadRowSwipeActions(
  input: Parameters<typeof resolveThreadListSwipeActions>[0] & { readonly backgrounded: boolean },
) {
  return input.backgrounded ? RETURN_SWIPE : resolveThreadListSwipeActions(input);
}

/** The swipes a row shows: the user's picks, except on a backgrounded row. */
export function resolveThreadRowSwipeButtons(
  actions: ReturnType<typeof resolveThreadRowSwipeActions>,
  ...picks: Parameters<typeof resolveThreadSwipeButtons> extends [unknown, ...infer Rest]
    ? Rest
    : never
) {
  return actions.primary === "foreground" ? actions : resolveThreadSwipeButtons(actions, ...picks);
}

export function resolveThreadListSnoozeGateExpiryMs(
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
export function threadListLayoutTime(input: {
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

export { THREAD_LIST_SETTLED_INITIAL_COUNT, THREAD_LIST_SETTLED_PAGE_COUNT };

export { hasUnseenCompletion as threadHasUnseenCompletion };

export function resolveThreadListWokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  if (wokeAt === null) return null;
  const wokeAtMs = Date.parse(wokeAt);
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export { resolveThreadListStatus, resolveThreadListRowStatus };

export function threadListShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListRowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListVariant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = mSource,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

export { getThreadListOrderedSection };

export interface ThreadListItem {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row its group's heading lists. */
  readonly groupEnd?: boolean;
  /** Its group holds the selected thread. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly review: boolean;
  readonly backgrounded: boolean;
  /** Listed by creation date: its time label is when the thread was created. */
  readonly created: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

export interface ThreadListDay {
  readonly dayKey: string;
  /** A thread of the day, for the heading's date. */
  readonly createdAt: string;
  readonly headerIndex: number;
}

/** Pin classes the chips show; pinned rows of the other classes stay out of the list. */
export interface ThreadListPinFilter {
  readonly classByKey: ReadonlyMap<string, PinTagSlug>;
  readonly shown: ReadonlyArray<PinTagSlug>;
}

export type ReviewShelfCounts = Readonly<Record<PullRequestShelfFilter, number>>;

export interface ThreadListLayout {
  readonly items: ThreadListItem[];
  readonly projectFolders?: ReadonlyArray<ThreadListProjectFolder> | null;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  /** The created-date view's day headings; the shelves are empty while it is on. */
  readonly days: ReadonlyArray<ThreadListDay>;
  /** Pinned rows the pin chips hide; reordering waits until every pinned row shows. */
  readonly hiddenPinnedCount: number;
  /** Where the pinned rows end in `items`. */
  readonly pinnedEndIndex: number;
  readonly reviewCounts: ReviewShelfCounts;
  readonly reviewShelfHeaderIndex: number | null;
  readonly backgroundedCount: number;
  readonly backgroundedShelfHeaderIndex: number | null;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
  /** In list order. */
  readonly groupHeadings?: ReadonlyArray<ThreadListGroupHeadingPlacement>;
}

export interface ThreadListThreadRow {
  readonly type: "list-thread";
  readonly key: string;
  readonly item: ThreadListItem;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListPendingListItem {
  readonly type: "list-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListWorkingShelfListItem {
  readonly type: "list-working-shelf";
  readonly key: "list-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
  readonly sort: WorkingShelfSort;
}

export interface ThreadListReviewShelfListItem {
  readonly type: "list-review-shelf";
  readonly key: "list-review-shelf";
  readonly counts: ReviewShelfCounts;
  readonly filter: PullRequestShelfFilter;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListBackgroundedShelfListItem {
  readonly type: "list-backgrounded-shelf";
  readonly key: "list-backgrounded-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** The line between the pinned rows and the rest of the inbox, which have no headings. */
interface ThreadListPinnedRuleListItem {
  readonly type: "list-pinned-rule";
  readonly key: "list-pinned-rule";
}

export interface ThreadListDayListItem {
  readonly type: "list-day";
  readonly key: `list-day:${string}`;
  readonly label: string;
}

export interface ThreadListPinChipsListItem {
  readonly type: "list-pin-chips";
  readonly key: "list-pin-chips";
  readonly chips: ReadonlyArray<PinChip>;
  readonly shown: ReadonlyArray<PinTagSlug>;
  /** Shown classes the user did not pick: they opened themselves for something new. */
  readonly added: ReadonlyArray<PinTagSlug>;
}

export interface ThreadListSnoozedShelfListItem {
  readonly type: "list-snoozed-shelf";
  readonly key: "list-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListSettledShelfListItem {
  readonly type: "list-settled-shelf";
  readonly key: "list-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export type ThreadListRowItem =
  | ThreadListThreadRow
  | ThreadListGroupListItem
  | ThreadListPendingListItem
  | ThreadListProjectFolderListItem
  | ThreadListProjectFolderMoreListItem
  | ThreadListPinChipsListItem
  | ThreadListPinnedRuleListItem
  | ThreadListDayListItem
  | ThreadListReviewShelfListItem
  | ThreadListBackgroundedShelfListItem
  | ThreadListWorkingShelfListItem
  | ThreadListSnoozedShelfListItem
  | ThreadListSettledShelfListItem;

export function isThreadListRowItem(value: { readonly type: string }): value is ThreadListRowItem {
  return (
    value.type === "list-thread" ||
    value.type === "list-group" ||
    value.type === "list-pending" ||
    value.type === "list-project-folder" ||
    value.type === "list-project-folder-more" ||
    value.type === "list-pin-chips" ||
    value.type === "list-pinned-rule" ||
    value.type === "list-day" ||
    value.type === "list-review-shelf" ||
    value.type === "list-backgrounded-shelf" ||
    value.type === "list-working-shelf" ||
    value.type === "list-snoozed-shelf" ||
    value.type === "list-settled-shelf"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListRowsAreEqual(
  previous: ThreadListRowItem,
  item: ThreadListRowItem,
): boolean {
  switch (item.type) {
    case "list-thread":
      return (
        previous.type === "list-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.groupEnd === item.item.groupEnd &&
        previous.item.groupActive === item.item.groupActive &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.review === item.item.review &&
        previous.item.backgrounded === item.item.backgrounded &&
        previous.item.created === item.item.created &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "list-group":
      return (
        previous.type === "list-group" &&
        previous.sharedWakeLabelText === item.sharedWakeLabelText &&
        threadGroupHeadingsEqual(previous.heading, item.heading)
      );
    case "list-pending":
      return (
        previous.type === "list-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "list-project-folder":
    case "list-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "list-pin-chips":
      return (
        previous.type === "list-pin-chips" &&
        previous.chips === item.chips &&
        arrayElementsEqual(previous.shown, item.shown) &&
        arrayElementsEqual(previous.added, item.added)
      );
    case "list-pinned-rule":
      return previous.type === "list-pinned-rule";
    case "list-day":
      return previous.type === "list-day" && previous.label === item.label;
    case "list-review-shelf":
      return (
        previous.type === "list-review-shelf" &&
        previous.counts.all === item.counts.all &&
        previous.counts.draft === item.counts.draft &&
        previous.counts.open === item.counts.open &&
        previous.filter === item.filter &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-backgrounded-shelf":
      return (
        previous.type === "list-backgrounded-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-working-shelf":
      return (
        previous.type === "list-working-shelf" &&
        previous.sort === item.sort &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-snoozed-shelf":
      return (
        previous.type === "list-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-settled-shelf":
      return (
        previous.type === "list-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

function resolveThreadListItemTimeLabel(
  item: ThreadListItem,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed, backgrounded, created } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant !== "slim" &&
    (resolveThreadListRowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      hasUnseenCompletion(thread))
  )
    return "";
  if (created) return formatCreatedTime(thread.createdAt);
  const settledTimestamp =
    variant === "slim" && !snoozed && !backgrounded ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

/** The shown classes the user did not pick: an auto-add class opens itself for something new. */
export function selfOpenedPinClasses(
  chips: ReadonlyArray<PinChip>,
  picked: ReadonlyArray<PinTagSlug> | null,
  seen: PinSeenEntries,
): ReadonlyArray<PinTagSlug> {
  // With nothing picked, only the classes that open themselves are shown.
  return resolvePinSelection(chips, [], seen).filter((slug) => !picked?.includes(slug));
}

const NO_REVIEW_THREADS: ReviewShelfCounts = { all: 0, draft: 0, open: 0 };

export function buildThreadListRowItems(input: {
  readonly items: ReadonlyArray<ThreadListItem>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly projectFolders?: ThreadListLayout["projectFolders"];
  readonly days?: ThreadListLayout["days"];
  readonly hiddenPinnedCount?: number;
  /** Pin chips sit above the pinned rows; empty draws no row. */
  readonly pinChips?: ReadonlyArray<PinChip>;
  readonly shownPinClasses?: ReadonlyArray<PinTagSlug>;
  readonly addedPinClasses?: ReadonlyArray<PinTagSlug>;
  readonly pinnedEndIndex?: number;
  readonly reviewCounts?: ReviewShelfCounts;
  readonly reviewShelfExpanded?: boolean;
  readonly reviewShelfFilter?: PullRequestShelfFilter;
  readonly reviewShelfHeaderIndex?: number | null;
  readonly backgroundedCount?: number;
  readonly backgroundedShelfExpanded?: boolean;
  readonly backgroundedShelfHeaderIndex?: number | null;
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfSort?: WorkingShelfSort;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly groupHeadings?: ThreadListLayout["groupHeadings"];
  readonly resolve?: MessageResolver;
}): ThreadListRowItem[] {
  const resolve = input.resolve ?? mSource;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const threadItems = input.items.map((item): ThreadListRowItem => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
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
    const listedInOrder = !item.review && !item.backgrounded && !item.created;
    const move =
      item.variant === "card" && listedInOrder
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    const reorderSupported =
      !item.snoozed &&
      listedInOrder &&
      (item.pinned
        ? !input.hiddenPinnedCount &&
          input.pinReorderEnvironmentIds?.has(item.thread.environmentId) === true
        : input.workingShelfEnabled !== true &&
          input.activeReorderEnvironmentIds?.has(item.thread.environmentId) === true);
    return {
      type: "list-thread",
      key: `list-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      reorderSupported,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListRowItem => ({
    type: "list-pending",
    key: `list-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const reviewCounts = input.reviewCounts ?? NO_REVIEW_THREADS;
  const reviewShelfHeaderIndex = input.reviewShelfHeaderIndex ?? null;
  const backgroundedCount = input.backgroundedCount ?? 0;
  const backgroundedShelfHeaderIndex = input.backgroundedShelfHeaderIndex ?? null;
  const days = input.days ?? [];
  const pinChips = input.pinChips ?? [];
  const backgroundedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const snoozedEnd = backgroundedShelfHeaderIndex ?? backgroundedEnd;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const reviewEnd = workingShelfHeaderIndex ?? workingEnd;
  const activeEnd = days[0]?.headerIndex ?? reviewShelfHeaderIndex ?? reviewEnd;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListGroupHeading): ThreadListGroupListItem => ({
    type: "list-group",
    key: `list-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(threadItems, start, end, headings, sections, toGroupItem);
  const folders = input.projectFolders;
  // Folders list only the active section, whose rows have no headings.
  const pinnedEnd = folders?.[0]?.startIndex ?? input.pinnedEndIndex ?? 0;
  const pinnedRows = section(0, pinnedEnd, ["pinned"]);
  const activeRows = folders == null ? section(pinnedEnd, activeEnd, ["active"]) : [];
  const result: ThreadListRowItem[] = [
    ...(pinChips.length > 0
      ? [
          {
            type: "list-pin-chips",
            key: "list-pin-chips",
            chips: pinChips,
            shown: input.shownPinClasses ?? [],
            added: input.addedPinClasses ?? [],
          } satisfies ThreadListPinChipsListItem,
        ]
      : []),
    ...pendingItems,
    ...(folders != null
      ? [
          ...pinnedRows,
          ...spliceProjectFolderListItems(threadItems, activeEnd, folders, shelfDisabled).slice(
            pinnedEnd,
          ),
        ]
      : [
          ...pinnedRows,
          ...(pinnedRows.length > 0 && activeRows.length > 0
            ? [{ type: "list-pinned-rule", key: "list-pinned-rule" } as const]
            : []),
          ...activeRows,
        ]),
  ];
  days.forEach((day, index) => {
    result.push({
      type: "list-day",
      key: `list-day:${day.dayKey}`,
      label: formatDayHeading(day.createdAt, Date.parse(input.snoozeLabelNow ?? ""), resolve),
    });
    result.push(
      ...threadItems.slice(day.headerIndex, days[index + 1]?.headerIndex ?? threadItems.length),
    );
  });
  if (reviewShelfHeaderIndex !== null && reviewCounts.all > 0) {
    result.push({
      type: "list-review-shelf",
      key: "list-review-shelf",
      counts: reviewCounts,
      filter: input.reviewShelfFilter ?? "all",
      expanded: input.reviewShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(reviewShelfHeaderIndex, reviewEnd, ["review"]));
  }
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "list-working-shelf",
      key: "list-working-shelf",
      sort: input.workingShelfSort ?? "recent",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "list-snoozed-shelf",
      key: "list-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (backgroundedShelfHeaderIndex !== null && backgroundedCount > 0) {
    result.push({
      type: "list-backgrounded-shelf",
      key: "list-backgrounded-shelf",
      count: backgroundedCount,
      expanded: input.backgroundedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(backgroundedShelfHeaderIndex, backgroundedEnd, ["backgrounded"]));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "list-settled-shelf",
      key: "list-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return result.map((entry, index) => {
    if (entry.type !== "list-thread" && entry.type !== "list-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "list-thread" || (next?.type === "list-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

const sortSettledThreadsReusingLast = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

export function buildThreadListItems(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly reviewShelfEnabled?: boolean;
  readonly reviewShelfExpanded?: boolean;
  readonly reviewShelfFilter?: PullRequestShelfFilter;
  readonly backgroundedShelfEnabled?: boolean;
  readonly backgroundedShelfExpanded?: boolean;
  readonly pinFilter?: ThreadListPinFilter;
  /**
   * Lists every thread below the pinned rows newest created first, in days, down to `since`: the
   * oldest moment every environment has loaded all its threads for (null when all is loaded).
   */
  readonly createdView?: { readonly since: string | null };
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfSort?: WorkingShelfSort;
  readonly burnRates?: ReadonlyMap<string, number>;
  readonly projectFolders?: ThreadListProjectFolders | null;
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
  /** Groups toggled away from how their section starts (see threadGroupCollapseKey). */
  readonly toggledGroupKeys?: ReadonlySet<string>;
}): ThreadListLayout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListOrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const scopedProjectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const projectFolders = input.projectFolders ?? null;
  const workingShelfEnabled = input.workingShelfEnabled === true && projectFolders === null;
  const partition = partitionThreadList({
    threads: input.threads,
    now,
    environmentId: input.environmentId,
    scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    queuedThreadKeys: input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined,
    workingShelfEnabled,
    isReview: input.reviewShelfEnabled === true ? threadWatchesPullRequest : undefined,
    isBackgrounded:
      input.backgroundedShelfEnabled === true
        ? (thread) => isBackgroundedThread(thread.source)
        : undefined,
    sortActiveBySend: projectFolders !== null,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
  });

  if (foldSearchQuery(input.searchQuery).length > 0) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const { titleMatches, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.matchedThreadKeys,
      Date.parse(now),
      {
        ...(input.projectTitleByKey === undefined
          ? {}
          : {
              projectTitleOf: (thread) =>
                input.projectTitleByKey?.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            }),
        ...(input.environmentLabelById === undefined
          ? {}
          : {
              environmentLabelOf: (thread) =>
                input.environmentLabelById?.get(thread.environmentId) ?? null,
            }),
      },
    );
    const contentOnlyThreadKeys = new Set(
      contentMatches.map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
    );
    const slim = new Set([
      ...partition.snoozedThreads,
      ...partition.backgroundedThreads,
      ...partition.settledThreads,
    ]);
    const reviewThreads = new Set(partition.reviewThreads);
    const backgroundedThreads = new Set(partition.backgroundedThreads);
    const snoozedThreads = new Set(partition.snoozedThreads);
    const pinnedThreads = new Set(partition.pinnedThreads);
    const results = [...titleMatches, ...contentMatches];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        review: reviewThreads.has(thread),
        backgrounded: backgroundedThreads.has(thread),
        created: false,
        wokeAt: slim.has(thread) ? null : resolveThreadListWokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      days: [],
      hiddenPinnedCount: 0,
      pinnedEndIndex: 0,
      reviewCounts: NO_REVIEW_THREADS,
      reviewShelfHeaderIndex: null,
      backgroundedCount: 0,
      backgroundedShelfHeaderIndex: null,
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  // A pending reorder can split a group, so its members are put back together.
  const orderedPinned = adjacentGroupMembers(
    applyPendingThreadOrder(partition.pinnedThreads, "pinned", pending),
  );
  const orderedActive =
    projectFolders !== null || workingShelfEnabled
      ? partition.activeThreads
      : adjacentGroupMembers(
          applyPendingThreadOrder(partition.activeThreads, "active", pending),
          true,
        );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const keyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
  const displayedPinned = input.pinFilter
    ? filterPinnedRowsByChips(
        orderedPinned,
        keyOf,
        input.pinFilter.classByKey,
        input.pinFilter.shown,
        selectedThreadKey,
      )
    : orderedPinned;
  const { reviewThreads, backgroundedThreads } = partition;
  const reviewCounts: ReviewShelfCounts =
    reviewThreads.length === 0
      ? NO_REVIEW_THREADS
      : {
          all: reviewThreads.length,
          draft: reviewThreads.filter((thread) => pullRequestShelfMatches(thread, "draft")).length,
          open: reviewThreads.filter((thread) => pullRequestShelfMatches(thread, "open")).length,
        };
  const shelves = deriveThreadListShelves({
    workingThreads:
      input.workingShelfSort === "burn" && input.burnRates
        ? sortThreadsByBurnRate(partition.workingThreads, input.burnRates, (thread) =>
            threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
          )
        : partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedThreadKey,
    parkedRouteThreadKey: selectedThreadKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
    isListedSettled: input.isListedSettled,
    unloadedSettledCount: input.unloadedSettledCount,
  });

  const items: ThreadListItem[] = [];
  const groupHeadings: ThreadListGroupHeadingPlacement[] = [];
  const groupIcons = threadGroupIcons(input.threads);
  const push = (
    section: ThreadListSection,
    listed: ReadonlyArray<EnvironmentThreadShell>,
    shape: Pick<ThreadListItem, "variant" | "snoozed" | "pinned"> &
      Partial<Pick<ThreadListItem, "review" | "backgrounded" | "created">>,
    loaded: ReadonlyArray<EnvironmentThreadShell> | null = listed,
  ) => {
    // A closed shelf keeps only the open thread. Its group cannot expand until the shelf opens.
    const grouped =
      loaded === null || shape.variant === "folder"
        ? { threads: listed, outlines: null, headings: [], ends: null, activeIds: null }
        : layoutThreadGroupSection({
            threads: listed,
            groupIcons,
            loaded,
            section,
            startIndex: items.length,
            toggledGroupKeys: input.toggledGroupKeys,
            selectedThreadKey,
          });
    groupHeadings.push(...grouped.headings);
    for (const thread of grouped.threads) {
      items.push({
        thread,
        outline: grouped.outlines?.get(thread),
        ...(grouped.ends?.has(thread) ? { groupEnd: true } : {}),
        ...(thread.group && grouped.activeIds?.has(thread.group.id) ? { groupActive: true } : {}),
        review: false,
        backgrounded: false,
        created: false,
        ...shape,
        // A pinned group brings its unpinned members into Pinned.
        pinned: shape.pinned && thread.pinnedAt != null,
        wokeAt: shape.variant !== "slim" ? resolveThreadListWokeAt(thread, { now }) : null,
        isLast: false,
      });
    }
  };
  push("pinned", displayedPinned, { variant: "card", snoozed: false, pinned: true }, orderedPinned);
  const pinnedEndIndex = items.length;
  const hiddenPinnedCount = orderedPinned.length - displayedPinned.length;
  if (input.createdView) {
    const snoozed = new Set(partition.snoozedThreads);
    const settled = new Set(shelves.listedSettledThreads);
    const review = new Set(reviewThreads);
    const days = groupThreadsByCreatedDay(
      [
        ...orderedActive,
        ...reviewThreads,
        ...partition.workingThreads,
        ...partition.snoozedThreads,
        ...shelves.listedSettledThreads,
      ],
      input.createdView.since,
      // The open thread keeps its row, as on the shelves, even when older than the range.
      selectedThreadKey,
    ).map((day): ThreadListDay => {
      const headerIndex = items.length;
      for (const thread of day.threads) {
        const shape = {
          variant: snoozed.has(thread) || settled.has(thread) ? "slim" : "card",
          snoozed: snoozed.has(thread),
          pinned: false,
          review: review.has(thread),
          created: true,
        } as const;
        // A group's threads can fall on several days, so the days list them without headings.
        push("active", [thread], shape, null);
      }
      return { dayKey: day.dayKey, createdAt: day.threads[0]!.createdAt, headerIndex };
    });
    const last = items.at(-1);
    if (last) items[items.length - 1] = { ...last, isLast: true };
    return {
      items,
      hiddenSettledCount: 0,
      listedSettledThreads: shelves.listedSettledThreads,
      days,
      hiddenPinnedCount,
      pinnedEndIndex,
      reviewCounts,
      reviewShelfHeaderIndex: null,
      backgroundedCount: backgroundedThreads.length,
      backgroundedShelfHeaderIndex: null,
      workingCount: shelves.workingCount,
      workingShelfHeaderIndex: null,
      snoozedCount: shelves.snoozedCount,
      snoozedShelfHeaderIndex: null,
      settledCount: shelves.settledCount,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys: new Set<string>(),
      groupHeadings,
    };
  }
  const builtFolders =
    projectFolders === null
      ? null
      : buildProjectFolderSections({
          projectFolders,
          activeThreads: orderedActive,
          startIndex: items.length,
          selectedThreadKey,
        });
  if (builtFolders) {
    push("active", builtFolders.visibleThreads, {
      variant: "folder",
      snoozed: false,
      pinned: false,
    });
  } else {
    push("active", orderedActive, { variant: "card", snoozed: false, pinned: false });
  }
  const isSelected = (thread: EnvironmentThreadShell) => keyOf(thread) === selectedThreadKey;
  const reviewExpanded = input.reviewShelfExpanded !== false;
  const reviewFilter = input.reviewShelfFilter ?? "all";
  const reviewShelfHeaderIndex = reviewThreads.length > 0 ? items.length : null;
  // The open thread stays listed even when the filter or a closed shelf would hide it.
  push(
    "review",
    reviewThreads.filter(
      (thread) =>
        isSelected(thread) || (reviewExpanded && pullRequestShelfMatches(thread, reviewFilter)),
    ),
    { variant: "card", snoozed: false, pinned: false, review: true },
    reviewExpanded ? reviewThreads : null,
  );
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  push(
    "working",
    shelves.visibleWorkingThreads,
    { variant: "card", snoozed: false, pinned: false },
    input.workingShelfExpanded ? partition.workingThreads : null,
  );
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  push(
    "snoozed",
    shelves.visibleSnoozedThreads,
    { variant: "slim", snoozed: true, pinned: false },
    input.snoozedShelfExpanded ? partition.snoozedThreads : null,
  );
  const backgroundedExpanded = input.backgroundedShelfExpanded === true;
  const backgroundedShelfHeaderIndex = backgroundedThreads.length > 0 ? items.length : null;
  push(
    "backgrounded",
    backgroundedExpanded
      ? adjacentGroupMembers(backgroundedThreads, true)
      : backgroundedThreads.filter(isSelected),
    { variant: "slim", snoozed: false, pinned: false, backgrounded: true },
    backgroundedExpanded ? backgroundedThreads : null,
  );
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  push(
    "settled",
    shelves.renderedSettledThreads,
    { variant: "slim", snoozed: false, pinned: false },
    input.settledShelfExpanded !== false ? partition.settledThreads : null,
  );
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    projectFolders: builtFolders?.folders ?? null,
    hiddenSettledCount: shelves.hiddenSettledCount,
    listedSettledThreads: shelves.listedSettledThreads,
    days: [],
    hiddenPinnedCount,
    pinnedEndIndex,
    reviewCounts,
    reviewShelfHeaderIndex,
    backgroundedCount: backgroundedThreads.length,
    backgroundedShelfHeaderIndex,
    workingCount: shelves.workingCount,
    workingShelfHeaderIndex,
    snoozedCount: shelves.snoozedCount,
    snoozedShelfHeaderIndex,
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
    contentOnlyThreadKeys: new Set<string>(),
    groupHeadings,
  };
}
