import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  NAVIGATION_TAB_ORDER,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("places Mail left of Threads", () => {
    expect(NAVIGATION_TAB_ORDER.indexOf("mail")).toBe(0);
    expect(NAVIGATION_TAB_ORDER.indexOf("threads")).toBe(1);
  });

  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["mail", "threads", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "mail",
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["mail", "threads", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["mail", "threads", "issues", "usage"]);
  });
});
