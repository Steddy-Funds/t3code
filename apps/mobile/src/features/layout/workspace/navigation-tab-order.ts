import { msg, type Msg } from "gt-react-native";

export const NAVIGATION_TAB_ORDER = ["mail", "threads", "pullRequests", "issues", "usage"] as const;
/** Built, but left out of the tab bar while workflows are a soft launch on web. */
type UnlistedTab = "workflows";
export type NavigationTab = (typeof NAVIGATION_TAB_ORDER)[number] | UnlistedTab;

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export const DEFAULT_HIDDEN_NAVIGATION_TABS = [...SHARED_SLOT_TABS, "usage"] as const;
export const NAVIGATION_TABS_PREFERENCE_VERSION = 3;

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

/**
 * Pull requests and issues share one slot in the tab bar. The open one holds it, or else the one
 * opened last; this returns the other, which the bar leaves out.
 */
export function sharedSlotAbsentee(
  selected: NavigationTab,
  last: unknown,
  hidden: readonly unknown[] = [],
): SharedSlotTab {
  let holder = isSharedSlotTab(selected) ? selected : last === "issues" ? last : "pullRequests";
  if (hidden.includes(holder)) holder = holder === "issues" ? "pullRequests" : "issues";
  return holder === "issues" ? "pullRequests" : "issues";
}

export function effectiveHiddenNavigationTabs(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  last: unknown,
  version?: number,
): readonly NavigationTab[] {
  const hidden = resolveHiddenNavigationTabs(saved, version);
  const absentee = sharedSlotAbsentee(selected, last, hidden);
  return hidden.includes(absentee) ? hidden : [...hidden, absentee];
}

export function navigationCustomizationAvailable(
  registeredSections: number = NAVIGATION_TAB_ORDER.length - 1,
) {
  return registeredSections > 4;
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  mail: msg({ context: "navigation tab, human mailbox" })`Mail`,
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`Pulls`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  workflows: msg({ context: "navigation tab, durable workflow runs" })`Workflows`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
};

function isNavigationTab(value: unknown): value is NavigationTab {
  return NAVIGATION_TAB_ORDER.some((tab) => tab === value);
}

function normalizeHiddenList(hidden?: readonly unknown[]): readonly NavigationTab[] {
  if (hidden === undefined) return DEFAULT_HIDDEN_NAVIGATION_TABS;
  return [...new Set(hidden.filter(isNavigationTab))];
}

/**
 * Complete older preferences without losing their order or retaining removed sections.
 * Saved orders from before Mail existed receive Mail in front; orders that already include Mail
 * keep its saved position.
 */
export function resolveNavigationTabOrder(saved?: readonly unknown[]): readonly NavigationTab[] {
  if (!saved?.length) return NAVIGATION_TAB_ORDER;
  const known = saved.filter(isNavigationTab);
  if (!known.length) return NAVIGATION_TAB_ORDER;
  const leading = known.includes("mail") ? [] : (["mail"] as const);
  return [...new Set([...leading, ...known, ...NAVIGATION_TAB_ORDER])];
}

export function moveNavigationTab(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  position: number,
): readonly NavigationTab[] {
  const order = [...resolveNavigationTabOrder(saved)];
  const from = order.indexOf(tab);
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return order;
}

export function resolveHiddenNavigationTabs(
  saved?: readonly unknown[],
  version?: number,
): readonly NavigationTab[] {
  if (saved === undefined) return [...DEFAULT_HIDDEN_NAVIGATION_TABS];
  const known = [...new Set(saved.filter(isNavigationTab))];
  const savedVersion = version ?? 1;
  const added: NavigationTab[] = [];
  if (savedVersion < 2) added.push(...SHARED_SLOT_TABS);
  if (savedVersion < 3) added.push("usage");
  return added.length > 0 ? [...new Set([...known, ...added])] : known;
}

export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  version?: number,
): readonly NavigationTab[] {
  const hidden = resolveHiddenNavigationTabs(saved, version);
  return hidden.includes(tab) ? hidden.filter((candidate) => candidate !== tab) : [...hidden, tab];
}

export function resetNavigationTabPreferences() {
  return {
    navigationTabOrder: [] as readonly NavigationTab[],
    hiddenNavigationTabs: [...DEFAULT_HIDDEN_NAVIGATION_TABS] as readonly NavigationTab[],
    navigationTabsVersion: NAVIGATION_TABS_PREFERENCE_VERSION,
  };
}

export function enabledNavigationTabs(saved?: readonly unknown[], hidden?: readonly unknown[]) {
  const excluded = normalizeHiddenList(hidden);
  return resolveNavigationTabOrder(saved).filter((tab) => !excluded.includes(tab));
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = 4,
) {
  return enabledNavigationTabs(saved, hidden).slice(0, capacity);
}

export function overflowNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = 4,
) {
  return enabledNavigationTabs(saved, hidden).slice(capacity);
}

/** Sections listed at the top of Settings: overflow tabs plus off-bar shared-slot tabs. */
export function settingsNavigationTabs(
  saved?: readonly unknown[],
  userHidden?: readonly unknown[],
  effectiveHidden?: readonly unknown[],
  capacity = 4,
): readonly NavigationTab[] {
  const order = resolveNavigationTabOrder(saved);
  const overflow = overflowNavigationTabs(order, effectiveHidden, capacity);
  const hidden = normalizeHiddenList(userHidden);
  const visible = visibleNavigationTabs(order, effectiveHidden, capacity);
  const hiddenShared = order.filter(
    (tab) => isSharedSlotTab(tab) && hidden.includes(tab) && !visible.includes(tab),
  );
  return [...new Set([...overflow, ...hiddenShared])];
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  hidden?: readonly unknown[],
  capacity = 4,
): NavigationTab | "settings" {
  return settingsOpen || !visibleNavigationTabs(saved, hidden, capacity).includes(selected)
    ? "settings"
    : selected;
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  selected: NavigationTab,
) {
  if (isSharedSlotTab(selected)) return selected;
  const enabled = enabledNavigationTabs(saved, hidden);
  return enabled.includes(selected) ? selected : enabled[0];
}
