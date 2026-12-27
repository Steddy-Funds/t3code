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

import type {
  PullRequestShelfFilter,
  WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import { isListedAppThread, type EnvironmentId, type PinTagSlug } from "@t3tools/contracts";
import {
  buildBoringProjectFolderScopes,
  resolveProjectFolderNewThreadProject,
  toProjectFolderGroups,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  resolveOlderSettledScopes,
  type ThreadListProjectFolders,
} from "@t3tools/client-runtime/state/thread-list";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { useLocale, useMessages } from "gt-react-native";
import { useMemo, useState, useSyncExternalStore } from "react";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListItems,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  selfOpenedPinClasses,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  resolveThreadListSnoozePresetsByEnvironment,
  threadListInboxReturns,
  threadListLayoutTime,
  type ThreadListItem,
} from "./threadList";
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

export function useThreadListSnoozePresets(
  settings: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
) {
  const resolve = useMessages();
  const locale = useLocale();
  const minute = threadListMinute(now);
  const presetsByEnvironment = useMemo(
    () => resolveThreadListSnoozePresetsByEnvironment(settings, minute, resolve, locale),
    [settings, minute, resolve, locale],
  );
  return { locale, presetsByEnvironment };
}

function threadListMinute(now: string) {
  return `${now.slice(0, 16)}:00.000Z`;
}

type LayoutInput = Parameters<typeof buildThreadListItems>[0];

const NO_HIDDEN_THREAD_KEYS: ReadonlySet<string> = new Set();
const NO_PIN_CHIPS: ReadonlyArray<PinChip> = [];
const NO_PIN_TAG_CATALOGS: PinTagCatalogs = new Map();
let lastPinChips: ReadonlyArray<PinChip> = NO_PIN_CHIPS;

/** Chips rebuild with every thread change; an unchanged list keeps its identity, so its row stays. */
function stablePinChips(next: ReadonlyArray<PinChip>): ReadonlyArray<PinChip> {
  if (!samePinChips(lastPinChips, next)) lastPinChips = next.length === 0 ? NO_PIN_CHIPS : next;
  return lastPinChips;
}
const EMPTY_ENVIRONMENT_IDS: ReadonlySet<EnvironmentId> = new Set();

function reorderableSectionMask(
  ordered: ReadonlyArray<LayoutInput["threads"][number]>,
  reorderableEnvironmentIds: ReadonlySet<EnvironmentId>,
): string {
  if (ordered.length < 2) return "";
  let mask = "";
  let hasReorderable = false;
  for (const thread of ordered) {
    if (reorderableEnvironmentIds.has(thread.environmentId)) {
      mask += "1";
      hasReorderable = true;
    } else {
      mask += "0";
    }
  }
  return hasReorderable ? mask : "";
}

function reorderableEnvironmentIdsForMask(
  ordered: ReadonlyArray<LayoutInput["threads"][number]>,
  mask: string,
): ReadonlySet<EnvironmentId> {
  if (mask.length === 0) return EMPTY_ENVIRONMENT_IDS;
  const ids = new Set<EnvironmentId>();
  for (let index = 0; index < ordered.length; index += 1) {
    const thread = ordered[index];
    if (thread !== undefined && mask[index] === "1") {
      ids.add(thread.environmentId);
    }
  }
  return ids;
}

function visibleReorderSupportMask(
  items: ReadonlyArray<ThreadListItem>,
  pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>,
  activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>,
  workingShelfEnabled: boolean,
): string {
  let mask = "";
  let hasReorderable = false;
  for (const item of items) {
    const supported =
      !item.snoozed &&
      (item.pinned
        ? pinReorderEnvironmentIds.has(item.thread.environmentId)
        : !workingShelfEnabled && activeReorderEnvironmentIds.has(item.thread.environmentId));
    if (supported) {
      mask += "1";
      hasReorderable = true;
    } else {
      mask += "0";
    }
  }
  return hasReorderable ? mask : "";
}

function visibleReorderEnvironmentIdsForMask(
  items: ReadonlyArray<ThreadListItem>,
  mask: string,
): {
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
} {
  if (mask.length === 0) {
    return {
      pinReorderEnvironmentIds: EMPTY_ENVIRONMENT_IDS,
      activeReorderEnvironmentIds: EMPTY_ENVIRONMENT_IDS,
    };
  }
  const pinReorderEnvironmentIds = new Set<EnvironmentId>();
  const activeReorderEnvironmentIds = new Set<EnvironmentId>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined || mask[index] !== "1") continue;
    if (item.pinned) {
      pinReorderEnvironmentIds.add(item.thread.environmentId);
    } else {
      activeReorderEnvironmentIds.add(item.thread.environmentId);
    }
  }
  return { pinReorderEnvironmentIds, activeReorderEnvironmentIds };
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
export function useThreadList(input: {
  readonly threads: LayoutInput["threads"];
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly searchQuery: string;
  /** Threads that match the search by content, keyed like `threadSearchMatchKey`. */
  readonly searchMatches: ReadonlyMap<string, unknown>;
  readonly projectTitleByKey?: LayoutInput["projectTitleByKey"];
  readonly environmentLabelById?: LayoutInput["environmentLabelById"];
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
  readonly toggledGroupKeys?: ReadonlySet<string>;
  readonly workingShelfEnabled: boolean;
  readonly workingShelfExpanded: boolean;
  readonly workingShelfSort?: WorkingShelfSort;
  readonly burnRates?: ReadonlyMap<string, number>;
  readonly backgroundedShelfEnabled?: boolean;
  readonly backgroundedShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListProjectFolders | null;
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
  // Rows hold resolved text, so two builds of an unchanged row compare equal; a language switch rebuilds them.
  const messages = useMessages();
  const { projectFolders = null } = input;
  const activeReorderDisabled = workingShelfEnabled || projectFolders !== null;
  const layoutTime = useMemo(
    () => threadListLayoutTime({ threads, now: input.now, searchQuery: input.searchQuery }),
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
  // Section order does not depend on reorder permissions, so host readiness updates skip re-sorting.
  const orderedReorderSections = useMemo(
    () => ({
      pinned: getThreadListOrderedSection({
        threads,
        section: "pinned",
        pendingOrder: input.pendingOrder,
        now: layoutTime,
        queuedThreadKeys: input.queuedThreadKeys,
        backgroundedShelfEnabled,
        reviewShelfEnabled,
        isWorking: inbox.isWorking,
      }),
      active: activeReorderDisabled
        ? []
        : getThreadListOrderedSection({
            threads,
            section: "active",
            pendingOrder: input.pendingOrder,
            now: layoutTime,
            queuedThreadKeys: input.queuedThreadKeys,
            backgroundedShelfEnabled,
            reviewShelfEnabled,
            isWorking: inbox.isWorking,
          }),
    }),
    [
      threads,
      input.pendingOrder,
      layoutTime,
      input.queuedThreadKeys,
      activeReorderDisabled,
      backgroundedShelfEnabled,
      reviewShelfEnabled,
      inbox.isWorking,
    ],
  );
  const pinnedReorderMask =
    input.pendingOrder != null
      ? ""
      : reorderableSectionMask(orderedReorderSections.pinned, input.pinReorderEnvironmentIds);
  const activeReorderMask =
    input.pendingOrder != null || activeReorderDisabled
      ? ""
      : reorderableSectionMask(orderedReorderSections.active, input.activeReorderEnvironmentIds);
  // Compute move availability per section; per-row planning is quadratic.
  const moveAvailability = useMemo(() => {
    const sectionAvailability = (
      section: "pinned" | "active",
      ordered: ReadonlyArray<LayoutInput["threads"][number]>,
      reorderMask: string,
    ) =>
      ordered.length === 0
        ? []
        : computeThreadMoveAvailability({
            allThreads: threads,
            section,
            pendingOrder: input.pendingOrder,
            reorderableEnvironmentIds: reorderableEnvironmentIdsForMask(ordered, reorderMask),
            ordered,
          });
    return new Map([
      ...sectionAvailability("pinned", orderedReorderSections.pinned, pinnedReorderMask),
      ...(activeReorderDisabled
        ? []
        : sectionAvailability("active", orderedReorderSections.active, activeReorderMask)),
    ]);
  }, [
    threads,
    input.pendingOrder,
    orderedReorderSections,
    pinnedReorderMask,
    activeReorderMask,
    activeReorderDisabled,
  ]);
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const scopes = useMemo(
    () =>
      resolveOlderSettledScopes({
        environmentIds:
          input.environmentId === null
            ? [...input.settlementEnvironmentIds]
            : [input.environmentId],
        projectRefs: input.projectRefs,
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
        isListedAppThread(thread, false) &&
        (input.environmentId === null || thread.environmentId === input.environmentId) &&
        (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`))
          ? [`${thread.environmentId}:${thread.id}`]
          : [],
      ),
    );
    const narrowed = narrowPinChipRows(pinChips, listedPinnedKeys);
    if (!narrowed.some((chip) => chip.rows.length > 0)) return null;
    const seen = pinChipSeen ?? {};
    return {
      classByKey: pinClassByThreadKey(pinChips),
      shown: resolvePinSelection(narrowed, pinChipPicked, seen),
      added: selfOpenedPinClasses(narrowed, pinChipPicked, seen),
    };
  }, [pinChips, threads, input.environmentId, input.projectRefs, pinChipPicked, pinChipSeen]);
  const layout = useMemo(
    () =>
      buildThreadListItems({
        pendingOrder: input.pendingOrder,
        threads: threads.filter((thread) => thread.archivedAt === null),
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        searchQuery: input.searchQuery,
        matchedThreadKeys: new Set(input.searchMatches.keys()),
        ...(input.projectTitleByKey === undefined
          ? {}
          : { projectTitleByKey: input.projectTitleByKey }),
        ...(input.environmentLabelById === undefined
          ? {}
          : { environmentLabelById: input.environmentLabelById }),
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
        projectFolders,
        inboxReturnAt: inbox.returnedAt,
        isWorking: inbox.isWorking,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        settledShelfExpanded: input.settledShelfExpanded,
        selectedThreadKey: input.selectedThreadKey,
        toggledGroupKeys: input.toggledGroupKeys,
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
      input.projectTitleByKey,
      input.environmentLabelById,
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
      input.toggledGroupKeys,
      isListed,
      unloadedCount,
      scopes,
      pinSelection,
      createdView,
      completeSince,
      projectFolders,
    ],
  );
  const olderSettledFailed = useOlderSettledShelfGrowth(
    olderSettledShelf,
    layout.listedSettledThreads,
  );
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
  const visibleReorderMask = visibleReorderSupportMask(
    layout.items,
    input.pinReorderEnvironmentIds,
    input.activeReorderEnvironmentIds,
    activeReorderDisabled,
  );
  // A search lists matches from every class, so it draws no chips.
  const listedPins = pinSelection === null || searching ? null : pinSelection;
  const items = useMemo(() => {
    const visibleReorderEnvironmentIds = visibleReorderEnvironmentIdsForMask(
      layout.items,
      visibleReorderMask,
    );
    return buildThreadListRowItems({
      items: layout.items,
      pendingTasks,
      projectFolders: layout.projectFolders,
      days: layout.days,
      hiddenPinnedCount: layout.hiddenPinnedCount,
      pinnedEndIndex: layout.pinnedEndIndex,
      ...(listedPins === null
        ? {}
        : {
            pinChips,
            shownPinClasses: listedPins.shown,
            addedPinClasses: listedPins.added,
          }),
      reviewCounts: layout.reviewCounts,
      reviewShelfExpanded: input.reviewShelfExpanded,
      reviewShelfFilter: input.reviewShelfFilter,
      reviewShelfHeaderIndex: layout.reviewShelfHeaderIndex,
      backgroundedCount: layout.backgroundedCount,
      backgroundedShelfExpanded: input.backgroundedShelfExpanded,
      backgroundedShelfHeaderIndex: layout.backgroundedShelfHeaderIndex,
      workingCount: layout.workingCount,
      workingShelfExpanded: input.workingShelfExpanded,
      workingShelfSort: input.workingShelfSort,
      workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
      snoozedCount: layout.snoozedCount,
      snoozedShelfExpanded: input.snoozedShelfExpanded,
      snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
      settledCount: layout.settledCount,
      settledShelfExpanded: input.settledShelfExpanded,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
      snoozeLabelNow: threadListMinute(input.now),
      snoozeEnvironmentIds: input.snoozeEnvironmentIds,
      pinReorderEnvironmentIds: visibleReorderEnvironmentIds.pinReorderEnvironmentIds,
      activeReorderEnvironmentIds: visibleReorderEnvironmentIds.activeReorderEnvironmentIds,
      workingShelfEnabled: activeReorderDisabled,
      queuedThreadKeys: input.queuedThreadKeys,
      moveAvailability,
      shelfPreferencesLoading: !input.shelfPreferencesLoaded,
      groupHeadings: layout.groupHeadings,
      resolve: messages,
    });
  }, [
    layout,
    pendingTasks,
    pinChips,
    listedPins,
    input.reviewShelfExpanded,
    input.reviewShelfFilter,
    input.backgroundedShelfExpanded,
    input.workingShelfExpanded,
    input.workingShelfSort,
    input.snoozedShelfExpanded,
    input.settledShelfExpanded,
    input.now,
    input.snoozeEnvironmentIds,
    visibleReorderMask,
    activeReorderDisabled,
    input.queuedThreadKeys,
    moveAvailability,
    input.shelfPreferencesLoaded,
    messages,
  ]);
  const created = {
    active: createdView,
    /** Older threads exist past the loaded range. */
    hasOlder: createdView && completeSince !== null,
    loading: olderSettledShelf.loading,
    failed: olderSettledFailed,
    showOlder: () => {
      if (olderSettledShelf.loading) return;
      olderSettledShelf.retry();
      setCreatedTail({
        scopeKey: createdScopeKey,
        count: layout.listedSettledThreads.length + THREAD_LIST_SETTLED_PAGE_COUNT,
      });
    },
  };
  const showMore = created.active
    ? created.hasOlder
    : input.settledShelfExpanded && layout.hiddenSettledCount > 0;
  const moreItem: ThreadListMoreItem | null = showMore
    ? {
        type: "list-show-more",
        key: created.active ? "list-show-older" : "list-show-more",
        hiddenCount: created.active ? 0 : layout.hiddenSettledCount,
        older: created.active,
        state: olderSettledShelf.loading ? "loading" : olderSettledFailed ? "failed" : undefined,
      }
    : null;
  const fireScopes = searching || created.active ? [] : scopes;
  return {
    layout,
    items,
    contentOnlyThreadKeys,
    olderSettledShelf,
    olderSettledFailed,
    created,
    moreItem,
    fireScopes,
  };
}

export interface ThreadListMoreItem {
  readonly type: "list-show-more";
  readonly key: string;
  readonly hiddenCount: number;
  readonly state: "loading" | "failed" | undefined;
  readonly older: boolean;
}

const EMPTY_PROJECT_SCOPES: ReadonlyMap<string, HomeProjectScope> = new Map();

export function useThreadListProjectFolders(input: {
  readonly enabled: boolean;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly filterScope: HomeProjectScope | null;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly selectedThreadKey: string | null;
}) {
  const { enabled, projectScopes, threads, filterScope, collapsedKeys, selectedThreadKey } = input;
  const [showAllKeys, setShowAllKeys] = useState<ReadonlySet<string>>(() => new Set());
  const scopeByKey = useMemo(() => {
    if (!enabled) return EMPTY_PROJECT_SCOPES;
    const scopes = filterScope !== null ? [filterScope] : projectScopes;
    return new Map(scopes.map((scope) => [scope.key, scope] as const));
  }, [enabled, projectScopes, filterScope]);
  const projectFolders = useMemo((): ThreadListProjectFolders | null => {
    if (!enabled) return null;
    const scopes = buildBoringProjectFolderScopes({ projectScopes, threads, filterScope });
    return {
      groups: toProjectFolderGroups(scopes, filterScope !== null),
      collapsedKeys,
      showAllKeys,
    };
  }, [enabled, projectScopes, threads, filterScope, collapsedKeys, showAllKeys]);
  const selectedThread =
    selectedThreadKey === null
      ? undefined
      : threads.find((t) => scopedThreadKey(t.environmentId, t.id) === selectedThreadKey);
  const preferredProjectRef = selectedThread
    ? { environmentId: selectedThread.environmentId, projectId: selectedThread.projectId }
    : null;
  const toggleShowAll = (folderKey: string) =>
    setShowAllKeys((current) => {
      const next = new Set(current);
      if (!next.delete(folderKey)) next.add(folderKey);
      return next;
    });
  return {
    projectFolders,
    scopeByKey,
    preferredProjectKey: preferredProjectRef
      ? scopedProjectKey(preferredProjectRef.environmentId, preferredProjectRef.projectId)
      : null,
    toggleShowAll,
    resolveNewThreadProject: (
      scope: HomeProjectScope,
      canOperate: (environmentId: EnvironmentId) => boolean,
    ): EnvironmentProject | undefined =>
      resolveProjectFolderNewThreadProject({ scope, preferredProjectRef, canOperate }),
  };
}
