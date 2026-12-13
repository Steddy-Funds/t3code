import {
  narrowPinChipRows,
  pinClassByThreadKey,
  resolvePinChips,
  resolvePinSelection,
  samePinChips,
  serverLastVisitedAt,
  type PinChip,
  type PinSeenEntries,
  type PinTagCatalogs,
} from "@t3tools/client-runtime/state/pin-chips";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import type {
  PullRequestShelfFilter,
  WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import { isListedThreadLineage, type EnvironmentId, type PinTagSlug } from "@t3tools/contracts";
import { useMemo, useState, useSyncExternalStore } from "react";

import { keepMarked } from "../../i18n/messages";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  threadListInboxReturns,
  threadListV2LayoutTime,
} from "./threadListV2";
import { computeThreadMoveAvailability } from "./threadOrder";

/**
 * Screens' select handlers read the content-only key set; a fresh one per list rebuild gave
 * every row a new handler whenever any thread shell changed. Keyed by a string, the set keeps
 * its identity until its keys change.
 */
function useKeySet(newlineSeparatedKeys: string): ReadonlySet<string> {
  return useMemo(
    () => new Set(newlineSeparatedKeys.length === 0 ? [] : newlineSeparatedKeys.split("\n")),
    [newlineSeparatedKeys],
  );
}

type LayoutInput = Parameters<typeof buildThreadListV2Items>[0];

const NO_HIDDEN_THREAD_KEYS: ReadonlySet<string> = new Set();
const NO_PIN_CHIPS: ReadonlyArray<PinChip> = [];
const NO_PIN_TAG_CATALOGS: PinTagCatalogs = new Map();
let lastPinChips: ReadonlyArray<PinChip> = NO_PIN_CHIPS;

/** Chips rebuild with every thread change; an unchanged list keeps its identity, so its row stays. */
function stablePinChips(next: ReadonlyArray<PinChip>): ReadonlyArray<PinChip> {
  if (!samePinChips(lastPinChips, next)) lastPinChips = next.length === 0 ? NO_PIN_CHIPS : next;
  return lastPinChips;
}

/**
 * The React Compiler drops unread dependencies, so pass the expired-grace version through
 * this call to keep inbox updates tied to its subscription.
 */
function observeInbox(
  threads: Parameters<typeof threadListInboxReturns.observe>[0],
  _expiredGraceVersion: number,
) {
  return threadListInboxReturns.observe(threads);
}

/**
 * Shelf callbacks prevent compiler caching across the whole derivation, so each stage keeps
 * its own memo boundary to preserve the list's identity during unrelated navigation renders.
 */
export function useThreadListV2(input: {
  readonly threads: LayoutInput["threads"];
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly searchQuery: string;
  /** Threads that match the search by content, keyed like `threadSearchMatchKey`. */
  readonly searchMatches: ReadonlyMap<string, unknown>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly settledLimit: number;
  readonly now: string;
  readonly pendingOrder: LayoutInput["pendingOrder"];
  readonly shelfPreferencesLoaded: boolean;
  readonly reviewShelfEnabled?: boolean;
  readonly reviewShelfExpanded?: boolean;
  readonly reviewShelfFilter?: PullRequestShelfFilter;
  readonly workingShelfEnabled: boolean;
  readonly workingShelfExpanded: boolean;
  readonly workingShelfSort?: WorkingShelfSort;
  readonly burnRates?: ReadonlyMap<string, number>;
  readonly backgroundedShelfEnabled?: boolean;
  readonly backgroundedShelfExpanded?: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly selectedThreadKey: string | null;
  /** Lists threads by creation date under day headings, below the pinned rows. */
  readonly createdView?: boolean;
  /** Each environment's pin classes; none draws no chips. */
  readonly pinTagCatalogs?: PinTagCatalogs;
  readonly pinChipPicked?: ReadonlyArray<PinTagSlug> | null;
  readonly pinChipSeen?: PinSeenEntries;
}) {
  const {
    threads,
    workingShelfEnabled,
    reviewShelfEnabled = false,
    backgroundedShelfEnabled = false,
  } = input;
  const layoutTime = useMemo(
    () => threadListV2LayoutTime({ threads, now: input.now, searchQuery: input.searchQuery }),
    [threads, input.now, input.searchQuery],
  );
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  const inbox = useMemo(
    () => observeInbox(workingShelfEnabled || reviewShelfEnabled ? threads : null, inboxVersion),
    [threads, workingShelfEnabled, reviewShelfEnabled, inboxVersion],
  );
  // Compute move availability per section; per-row planning is quadratic.
  const moveAvailability = useMemo(() => {
    const sectionAvailability = (section: "pinned" | "active") =>
      computeThreadMoveAvailability({
        allThreads: threads,
        section,
        pendingOrder: input.pendingOrder,
        reorderableEnvironmentIds:
          section === "pinned" ? input.pinReorderEnvironmentIds : input.activeReorderEnvironmentIds,
        ordered: getThreadListV2OrderedSection({
          threads,
          section,
          pendingOrder: input.pendingOrder,
          now: layoutTime,
          settlementEnvironmentIds: input.settlementEnvironmentIds,
          snoozeEnvironmentIds: input.snoozeEnvironmentIds,
          queuedThreadKeys: input.queuedThreadKeys,
          backgroundedShelfEnabled,
          reviewShelfEnabled,
          isWorking: inbox.isWorking,
        }),
      });
    return new Map([
      ...sectionAvailability("pinned"),
      ...(workingShelfEnabled ? [] : sectionAvailability("active")),
    ]);
  }, [
    threads,
    input.pendingOrder,
    input.pinReorderEnvironmentIds,
    input.activeReorderEnvironmentIds,
    layoutTime,
    input.settlementEnvironmentIds,
    input.snoozeEnvironmentIds,
    input.queuedThreadKeys,
    workingShelfEnabled,
    backgroundedShelfEnabled,
    reviewShelfEnabled,
    inbox.isWorking,
  ]);
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const scopes = useMemo(
    () =>
      olderSettledScopes({
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        settlementEnvironmentIds: input.settlementEnvironmentIds,
      }),
    [input.environmentId, input.projectRefs, input.settlementEnvironmentIds],
  );
  const searching = input.searchQuery.trim().length > 0;
  const createdView = input.createdView === true && !searching;
  // Rows the created view asks the older settled pages for; 0 reads none past the shell's cut.
  const createdScopeKey = JSON.stringify(scopes);
  const [createdTail, setCreatedTail] = useState({ scopeKey: createdScopeKey, count: 0 });
  const createdVisibleCount = createdTail.scopeKey === createdScopeKey ? createdTail.count : 0;
  const olderSettledShelf = useOlderSettledShelf({
    scopes,
    expanded: input.settledShelfExpanded || createdView,
    // A search lists only matches, so the shelf would page forever; loaded pages stay.
    visibleCount: searching ? 0 : createdView ? createdVisibleCount : input.settledLimit,
    createdView,
  });
  const { isListed, unloadedCount, completeSince } = olderSettledShelf;
  const catalogs = input.pinTagCatalogs ?? NO_PIN_TAG_CATALOGS;
  const pinChips = useMemo(
    () =>
      stablePinChips(
        resolvePinChips(
          threads.filter((thread) => thread.pinnedAt != null && thread.archivedAt === null),
          catalogs,
          null,
          {
            now: layoutTime,
            hiddenThreadKeys: NO_HIDDEN_THREAD_KEYS,
            backgroundedShelfEnabled,
            lastVisitedAt: serverLastVisitedAt,
          },
        ),
      ),
    [threads, catalogs, layoutTime, backgroundedShelfEnabled],
  );
  const pinChipPicked = input.pinChipPicked ?? null;
  const pinChipSeen = input.pinChipSeen;
  // Chips count every pinned thread; which open by default follows the rows this list can draw.
  const pinSelection = useMemo(() => {
    if (pinChips.length === 0) return null;
    const projectKeys = input.projectRefs
      ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
      : null;
    const listedPinnedKeys = new Set(
      threads.flatMap((thread) =>
        thread.pinnedAt != null &&
        thread.archivedAt === null &&
        isListedThreadLineage(thread.lineage) &&
        (input.environmentId === null || thread.environmentId === input.environmentId) &&
        (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`))
          ? [`${thread.environmentId}:${thread.id}`]
          : [],
      ),
    );
    const narrowed = narrowPinChipRows(pinChips, listedPinnedKeys);
    if (!narrowed.some((chip) => chip.rows.length > 0)) return null;
    return {
      classByKey: pinClassByThreadKey(pinChips),
      shown: resolvePinSelection(narrowed, pinChipPicked, pinChipSeen ?? {}),
    };
  }, [pinChips, threads, input.environmentId, input.projectRefs, pinChipPicked, pinChipSeen]);
  const layout = useMemo(
    () =>
      buildThreadListV2Items({
        pendingOrder: input.pendingOrder,
        threads: threads.filter((thread) => thread.archivedAt === null),
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        searchQuery: input.searchQuery,
        matchedThreadKeys: new Set(input.searchMatches.keys()),
        settlementEnvironmentIds: input.settlementEnvironmentIds,
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        settledLimit: input.settledLimit,
        now: layoutTime,
        reviewShelfEnabled,
        ...(input.reviewShelfExpanded === undefined
          ? {}
          : { reviewShelfExpanded: input.reviewShelfExpanded }),
        ...(input.reviewShelfFilter === undefined
          ? {}
          : { reviewShelfFilter: input.reviewShelfFilter }),
        workingShelfEnabled,
        workingShelfExpanded: input.workingShelfExpanded,
        ...(input.workingShelfSort === undefined
          ? {}
          : { workingShelfSort: input.workingShelfSort }),
        ...(input.burnRates === undefined ? {} : { burnRates: input.burnRates }),
        backgroundedShelfEnabled,
        ...(input.backgroundedShelfExpanded === undefined
          ? {}
          : { backgroundedShelfExpanded: input.backgroundedShelfExpanded }),
        inboxReturnAt: inbox.returnedAt,
        isWorking: inbox.isWorking,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        settledShelfExpanded: input.settledShelfExpanded,
        selectedThreadKey: input.selectedThreadKey,
        isListedSettled: isListed,
        ...(pinSelection === null ? {} : { pinFilter: pinSelection }),
        ...(createdView ? { createdView: { since: completeSince } } : {}),
        unloadedSettledCount: unloadedCount(
          threads.filter(
            (thread) =>
              thread.archivedAt === null &&
              scopes.some(
                (scope) =>
                  scope.environmentId === thread.environmentId &&
                  (scope.projectIds === null || scope.projectIds.includes(thread.projectId)),
              ),
          ),
        ),
      }),
    [
      input.pendingOrder,
      threads,
      input.environmentId,
      input.projectRefs,
      input.searchQuery,
      input.searchMatches,
      input.settlementEnvironmentIds,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      input.settledLimit,
      layoutTime,
      reviewShelfEnabled,
      input.reviewShelfExpanded,
      input.reviewShelfFilter,
      workingShelfEnabled,
      input.workingShelfExpanded,
      input.workingShelfSort,
      input.burnRates,
      backgroundedShelfEnabled,
      input.backgroundedShelfExpanded,
      inbox.returnedAt,
      inbox.isWorking,
      input.snoozedShelfExpanded,
      input.settledShelfExpanded,
      input.selectedThreadKey,
      isListed,
      unloadedCount,
      scopes,
      pinSelection,
      createdView,
      completeSince,
    ],
  );
  useOlderSettledShelfGrowth(olderSettledShelf, layout.listedSettledThreads);
  const contentOnlyThreadKeys = useKeySet([...layout.contentOnlyThreadKeys].sort().join("\n"));
  const pendingTasks = useMemo(() => {
    const scopedProjectKeys =
      input.projectRefs == null
        ? null
        : new Set(
            input.projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)),
          );
    const searchQuery = input.searchQuery.trim().toLocaleLowerCase();
    return input.pendingTasks.filter(
      (pendingTask) =>
        (input.environmentId === null || pendingTask.environmentId === input.environmentId) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(
            scopedProjectKey(pendingTask.environmentId, pendingTask.projectId),
          )) &&
        (searchQuery.length === 0 || pendingTask.title.toLocaleLowerCase().includes(searchQuery)),
    );
  }, [input.projectRefs, input.searchQuery, input.pendingTasks, input.environmentId]);
  const items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: layout.items,
        pendingTasks,
        shelves: layout.shelves,
        ...(input.reviewShelfExpanded === undefined
          ? {}
          : { reviewShelfExpanded: input.reviewShelfExpanded }),
        ...(input.reviewShelfFilter === undefined
          ? {}
          : { reviewShelfFilter: input.reviewShelfFilter }),
        reviewFilterCounts: layout.reviewFilterCounts,
        workingShelfExpanded: input.workingShelfExpanded,
        ...(input.workingShelfSort === undefined
          ? {}
          : { workingShelfSort: input.workingShelfSort }),
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        ...(input.backgroundedShelfExpanded === undefined
          ? {}
          : { backgroundedShelfExpanded: input.backgroundedShelfExpanded }),
        settledShelfExpanded: input.settledShelfExpanded,
        snoozeLabelNow: `${input.now.slice(0, 16)}:00.000Z`,
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        moveAvailability,
        shelfPreferencesLoading: !input.shelfPreferencesLoaded,
        days: layout.days,
        ...(pinSelection === null || searching
          ? {}
          : { pinChips, shownPinClasses: pinSelection.shown }),
        resolve: keepMarked,
      }),
    [
      layout,
      pendingTasks,
      input.reviewShelfExpanded,
      input.reviewShelfFilter,
      input.workingShelfExpanded,
      input.workingShelfSort,
      input.snoozedShelfExpanded,
      input.backgroundedShelfExpanded,
      input.settledShelfExpanded,
      input.now,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      moveAvailability,
      input.shelfPreferencesLoaded,
      pinSelection,
      pinChips,
      searching,
    ],
  );
  const created = {
    active: createdView,
    /** Older threads exist past the loaded range. */
    hasOlder: createdView && completeSince !== null,
    loading: olderSettledShelf.loading,
    failed: olderSettledShelf.failed,
    showOlder: () => {
      if (olderSettledShelf.loading) return;
      olderSettledShelf.retry();
      setCreatedTail({
        scopeKey: createdScopeKey,
        count: layout.listedSettledThreads.length + THREAD_LIST_V2_SETTLED_PAGE_COUNT,
      });
    },
  };
  return { layout, items, contentOnlyThreadKeys, olderSettledShelf, pinChips, created };
}

/** The list's scope per environment: its projects there, or every project. */
function olderSettledScopes(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<OlderSettledScope> {
  const environmentIds =
    input.environmentId === null ? [...input.settlementEnvironmentIds] : [input.environmentId];
  return environmentIds.flatMap((environmentId): ReadonlyArray<OlderSettledScope> => {
    if (input.projectRefs == null) return [{ environmentId, projectIds: null }];
    const projectIds = input.projectRefs.flatMap((ref) =>
      ref.environmentId === environmentId ? [ref.projectId] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}
