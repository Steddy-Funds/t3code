import { DEFAULT_PIN_TAGS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  threadActionRequiresOperate,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";
import { pinAsTag } from "./threadMenuForkEntries";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("shows no priority item or Resume now unless the state asks for them", () => {
    const ids = buildThreadActionMenuItems(baseState).map((item) => item.id);
    expect(ids).not.toContain("priority");
    expect(ids).not.toContain("resume-load-pause");
  });

  it.each([
    ["high", "high", "Priority: High"],
    ["low", "low", "Priority: Low"],
    ["normal", "normal", "Priority: Normal"],
    ["default", "low", "Priority: Low"],
    ["default", "normal", "Priority: Normal"],
  ] as const)(
    "labels priority by the effective value and checks only the choice (%s → %s)",
    (choice, effective, label) => {
      const item = buildThreadActionMenuItems({
        ...baseState,
        priority: { choice, effective, supportsHigh: true },
      }).find((candidate) => candidate.id === "priority");
      expect(item?.label).toBe(label);
      expect(item?.children?.filter((child) => child.checked).map((child) => child.id)).toEqual([
        `priority:${choice}`,
      ]);
    },
  );

  it("keeps only the legacy choices on a server without high priority", () => {
    const priority = buildThreadActionMenuItems({
      ...baseState,
      priority: { choice: "default", effective: "normal", supportsHigh: false },
    }).find((item) => item.id === "priority");
    expect(priority?.children?.map((child) => child.id)).toEqual([
      "priority:low",
      "priority:normal",
      "priority:default",
    ]);
  });

  it("offers Resume now on a load-paused thread", () => {
    const ids = buildThreadActionMenuItems({ ...baseState, loadPaused: true }).map(
      (item) => item.id,
    );
    expect(ids).toContain("resume-load-pause");
  });

  it("disables priority and Resume now without permission", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      loadPaused: true,
      priority: { choice: "default", effective: "low", supportsHigh: true },
    });
    expect(items.find((item) => item.id === "resume-load-pause")?.disabled).toBe(true);
    const priority = items.find((item) => item.id === "priority");
    expect(priority?.disabled).toBe(true);
    expect(priority?.children?.every((child) => child.disabled)).toBe(true);
    for (const id of [
      "priority",
      "priority:low",
      "priority:normal",
      "priority:high",
      "priority:default",
      "resume-load-pause",
    ] as const) {
      expect(threadActionRequiresOperate(id)).toBe(true);
    }
  });

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it.each([
    [false, null, ["pin-as"]],
    [true, "focus", ["pin-as", "unpin"]],
  ] as const)(
    "offers Pin as with the catalog where the node has pin classes (pinned: %s)",
    (isPinned, current, pinIds) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        isPinned,
        pinTags: { options: DEFAULT_PIN_TAGS, current },
      });
      const ids = items.map((item) => item.id);
      expect(ids.filter((id) => id === "pin" || id.startsWith("pin-as") || id === "unpin")).toEqual(
        pinIds,
      );
      const pinAs = items.find((item) => item.id === "pin-as");
      expect(pinAs?.children?.map((child) => child.id)).toEqual(
        DEFAULT_PIN_TAGS.map((tag) => `pin-as:${tag.slug}`),
      );
      expect(pinAs?.children?.filter((child) => child.checked).map((child) => child.id)).toEqual(
        current === null ? [] : [`pin-as:${current}`],
      );

      const locked = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned,
        pinTags: { options: DEFAULT_PIN_TAGS, current },
      }).find((item) => item.id === "pin-as");
      expect(locked?.disabled).toBe(true);
      expect(locked?.children?.every((child) => child.disabled)).toBe(true);
    },
  );

  it.each([false, true])(
    "keeps plain Pin and Unpin without pin classes (pinned: %s)",
    (isPinned) => {
      const ids = buildThreadActionMenuItems({ ...baseState, isPinned }).map((item) => item.id);
      expect(ids).toContain(isPinned ? "unpin" : "pin");
      expect(ids).not.toContain(isPinned ? "pin" : "unpin");
      expect(ids).not.toContain("pin-as");
    },
  );

  it("reads the class a Pin as choice names", () => {
    expect(pinAsTag("pin-as:follow-up")).toBe("follow-up");
    expect(pinAsTag("pin-as")).toBeNull();
    expect(pinAsTag("pin")).toBeNull();
    expect(pinAsTag("unpin")).toBeNull();
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});

it.each([buildThreadActionMenuItems, buildSidebarThreadMenuItems])(
  "says why a sandboxed thread cannot leave with this machine's folder",
  (build) => {
    const items = build({
      ...baseState,
      confirmsDelete: true,
      sandboxed: true,
      canMoveWorkspace: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    const blocked = items
      .flatMap((item) => [item, ...(item.children ?? [])])
      .filter((item) => item.detail === "Not from a sandbox");
    expect(blocked.map((item) => item.id).sort()).toEqual([
      "continue-elsewhere",
      "move-workspace",
      "turn-into-project",
    ]);
    expect(blocked.every((item) => item.disabled)).toBe(true);
  },
);

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it.each([
    [false, null, ["pin-as"]],
    [true, "focus", ["pin-as", "unpin"]],
  ] as const)(
    "changes a pin's class from the row menu where the node has pin classes (pinned: %s)",
    (isPinned, current, pinIds) => {
      const items = buildSidebarThreadMenuItems({
        ...baseState,
        isPinned,
        confirmsDelete: false,
        pinTags: { options: DEFAULT_PIN_TAGS, current },
      });
      const ids = items.map((item) => item.id);
      expect(ids.filter((id) => id === "pin" || id.startsWith("pin-as") || id === "unpin")).toEqual(
        pinIds,
      );
      const pinAs = items.find((item) => item.id === "pin-as");
      expect(pinAs?.children?.map((child) => child.id)).toEqual(
        DEFAULT_PIN_TAGS.map((tag) => `pin-as:${tag.slug}`),
      );
      expect(pinAs?.children?.filter((child) => child.checked).map((child) => child.id)).toEqual(
        current === null ? [] : [`pin-as:${current}`],
      );
    },
  );

  it("keeps Background, Resume now and Priority in the row menu, without icons", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      confirmsDelete: false,
      isBackgrounded: false,
      loadPaused: true,
      priority: { choice: "default", effective: "normal", supportsHigh: true },
    });
    const ids = items.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(["background", "resume-load-pause", "priority"]));
    const priority = items.find((item) => item.id === "priority");
    expect(priority?.icon).toBeUndefined();
    expect(priority?.children?.find((child) => child.checked)?.id).toBe("priority:default");
  });
});
