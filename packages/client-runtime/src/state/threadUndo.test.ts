import { describe, expect, it } from "vite-plus/test";

import { planThreadUndo } from "./threadUndo.ts";

const pinned = (tags: ReadonlyArray<string>) => ({
  pinnedAt: "2026-06-20T00:00:00.000Z",
  pinOrderKey: "K",
  activeOrderKey: null,
  unsettledAt: null,
  snoozedUntil: null,
  source: { tags },
});

describe("planThreadUndo", () => {
  it("restores an unpinned thread's class and place", () => {
    expect(planThreadUndo("unpin", pinned(["pin:incident"]))).toEqual([
      { action: "pin", orderKey: "K", pinTags: ["incident"] },
    ]);
  });

  it("restores a settled pinned thread's class and place", () => {
    expect(planThreadUndo("settle", pinned(["orchestrator", "pin:incident"]))).toEqual([
      { action: "unsettle", restoreUnsettledAt: null },
      { action: "pin", orderKey: "K", pinTags: ["incident"] },
    ]);
  });

  it("restores a plain pin as one with no class", () => {
    expect(planThreadUndo("unpin", pinned(["orchestrator"]))).toEqual([
      { action: "pin", orderKey: "K", pinTags: [] },
    ]);
  });

  it("leaves the class out when the thread is unknown", () => {
    expect(planThreadUndo("unpin", null)).toEqual([{ action: "pin" }]);
  });
});
