import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_HIDDEN_NAVIGATION_TABS,
  effectiveHiddenNavigationTabs,
  moveNavigationTab,
  NAVIGATION_TAB_ORDER,
  NAVIGATION_TABS_PREFERENCE_VERSION,
  resetNavigationTabPreferences,
  resolveHiddenNavigationTabs,
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
  settingsNavigationTabs,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("fresh install shows Mail, Threads, Usage in the bar and lists PRs and Issues in Settings", () => {
    expect(NAVIGATION_TAB_ORDER.indexOf("mail")).toBe(0);
    expect(NAVIGATION_TAB_ORDER.indexOf("threads")).toBe(1);

    const userHidden = resolveHiddenNavigationTabs(undefined);
    const hidden = effectiveHiddenNavigationTabs(undefined, "threads", undefined);
    expect(userHidden).toEqual([...DEFAULT_HIDDEN_NAVIGATION_TABS]);
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["mail", "threads", "usage"]);
    expect(visibleNavigationTabs(undefined, hidden, 5)).toEqual(["mail", "threads", "usage"]);
    expect(settingsNavigationTabs(undefined, userHidden, hidden)).toEqual([
      "pullRequests",
      "issues",
    ]);
    expect(settingsNavigationTabs(undefined, userHidden, hidden, 5)).toEqual([
      "pullRequests",
      "issues",
    ]);
    expect(resolveSelectedNavigationTab(undefined, hidden, "threads")).toBe("threads");
    expect(resolveSelectedNavigationTab(undefined, hidden, "pullRequests")).toBe("pullRequests");
    expect(resolveSelectedNavigationTab(undefined, hidden, "issues")).toBe("issues");
  });

  it("places Mail first for an old saved order without Mail and migrates legacy hidden defaults", () => {
    const legacyOrder = ["usage", "threads", "pullRequests", "issues"];
    expect(resolveNavigationTabOrder(legacyOrder)).toEqual([
      "mail",
      "usage",
      "threads",
      "pullRequests",
      "issues",
    ]);

    const legacyEmptyHidden = effectiveHiddenNavigationTabs([], "threads", undefined);
    expect(visibleNavigationTabs(legacyOrder, legacyEmptyHidden)).toEqual([
      "mail",
      "usage",
      "threads",
    ]);

    const legacyUsageHidden = effectiveHiddenNavigationTabs(["usage"], "threads", undefined);
    expect(visibleNavigationTabs(legacyOrder, legacyUsageHidden)).toEqual(["mail", "threads"]);

    const legacyPrHidden = effectiveHiddenNavigationTabs(
      ["pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(legacyOrder, legacyPrHidden)).toEqual([
      "mail",
      "usage",
      "threads",
    ]);
  });

  it("preserves a tab order saved after Mail was introduced", () => {
    const saved = moveNavigationTab(NAVIGATION_TAB_ORDER, "mail", 2);
    expect(resolveNavigationTabOrder(saved)).toEqual([
      "threads",
      "pullRequests",
      "mail",
      "issues",
      "usage",
    ]);
    const hidden = effectiveHiddenNavigationTabs(
      DEFAULT_HIDDEN_NAVIGATION_TABS,
      "threads",
      undefined,
      NAVIGATION_TABS_PREFERENCE_VERSION,
    );
    expect(visibleNavigationTabs(saved, hidden)).toEqual(["threads", "mail", "usage"]);
  });

  it("turns pull requests back on and keeps Issues reachable until also enabled", () => {
    const afterPrOn = toggleNavigationTabVisibility(undefined, "pullRequests");
    expect(afterPrOn).toEqual(["issues"]);

    const hiddenWithPrOn = effectiveHiddenNavigationTabs(
      afterPrOn,
      "threads",
      undefined,
      NAVIGATION_TABS_PREFERENCE_VERSION,
    );
    expect(visibleNavigationTabs(undefined, hiddenWithPrOn)).toEqual([
      "mail",
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(settingsNavigationTabs(undefined, afterPrOn, hiddenWithPrOn)).toEqual(["issues"]);

    const afterBothOn = toggleNavigationTabVisibility(
      afterPrOn,
      "issues",
      NAVIGATION_TABS_PREFERENCE_VERSION,
    );
    expect(afterBothOn).toEqual([]);
    const hiddenWithBothOn = effectiveHiddenNavigationTabs(
      afterBothOn,
      "threads",
      "pullRequests",
      NAVIGATION_TABS_PREFERENCE_VERSION,
    );
    expect(visibleNavigationTabs(undefined, hiddenWithBothOn)).toEqual([
      "mail",
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(settingsNavigationTabs(undefined, afterBothOn, hiddenWithBothOn)).toEqual([]);
  });

  it("resets customized order and visibility back to the new default", () => {
    const reset = resetNavigationTabPreferences();
    const userHidden = resolveHiddenNavigationTabs(
      reset.hiddenNavigationTabs,
      reset.navigationTabsVersion,
    );
    const hidden = effectiveHiddenNavigationTabs(
      reset.hiddenNavigationTabs,
      "threads",
      "pullRequests",
      reset.navigationTabsVersion,
    );
    expect(visibleNavigationTabs(reset.navigationTabOrder, hidden)).toEqual([
      "mail",
      "threads",
      "usage",
    ]);
    expect(settingsNavigationTabs(reset.navigationTabOrder, userHidden, hidden)).toEqual([
      "pullRequests",
      "issues",
    ]);
  });

  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const v = NAVIGATION_TABS_PREFERENCE_VERSION;
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
      v,
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["mail", "threads", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues", v);
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "mail",
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues", v),
      ),
    ).toEqual(["mail", "threads", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues", v)),
    ).toEqual(["mail", "threads", "issues", "usage"]);
  });
});
