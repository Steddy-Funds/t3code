import { describe, expect, it } from "vite-plus/test";

import { pinUndoInput, pinUndoRevealedClass, planThreadUndo } from "./threadUndo.ts";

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

describe("pinUndoInput", () => {
  const step = { action: "pin" as const, orderKey: "K", pinTags: ["focus"] };

  it("restores the class on a thread that is still unpinned", () => {
    expect(pinUndoInput(step, { pinnedAt: null })).toEqual({ orderKey: "K", pinTags: ["focus"] });
  });

  it("leaves a class another device set meanwhile", () => {
    expect(pinUndoInput(step, { pinnedAt: "2026-06-20T01:00:00.000Z" })).toEqual({
      orderKey: "K",
    });
  });
});

describe("pinUndoRevealedClass", () => {
  it("names the class an unpinned thread returns to, plain when it had none", () => {
    expect(pinUndoRevealedClass({ action: "pin", pinTags: ["focus"] }, { pinnedAt: null })).toBe(
      "focus",
    );
    expect(pinUndoRevealedClass({ action: "pin", pinTags: [] }, { pinnedAt: null })).toBe("pin");
    expect(pinUndoRevealedClass({ action: "pin" }, null)).toBe("pin");
  });

  it("reveals nothing for a thread pinned again meanwhile", () => {
    const step = { action: "pin" as const, pinTags: ["focus"] };
    expect(pinUndoRevealedClass(step, { pinnedAt: "2026-06-20T01:00:00.000Z" })).toBeNull();
  });
});
