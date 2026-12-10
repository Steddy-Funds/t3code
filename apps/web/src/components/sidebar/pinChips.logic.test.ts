import type { PinChip } from "@t3tools/client-runtime/state/pin-chips";
import { DEFAULT_PIN_TAGS, type PinTagSlug } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  dropPinClass,
  filterPinnedRowsByChips,
  foldPinChips,
  narrowPinChipRows,
  PIN_CHIP_FOLD_WIDTH,
  PIN_CHIP_GAP,
  pinChipCountLabel,
  pinChipFilled,
  pinChipWidth,
  pinClassByThreadKey,
  revealPinClass,
  widenPinnedDropOrder,
} from "./pinChips.logic";

function chip(slug: PinTagSlug, members: ReadonlyArray<string> = [], shown = 0): PinChip {
  const definition = DEFAULT_PIN_TAGS.find((candidate) => candidate.slug === slug)!;
  return {
    slug,
    definition,
    members,
    rows: members,
    working: [],
    snoozed: [],
    attention: members,
    shown,
    owed: [],
    entryKeys: members,
  };
}

describe("filterPinnedRowsByChips", () => {
  const classes = pinClassByThreadKey([
    chip("incident", ["i1", "i2"]),
    chip("follow-up", ["f1"]),
    chip("pin", ["p1"]),
  ]);
  const rows = ["i1", "f1", "unechoed", "i2", "p1"];
  const filter = (shown: ReadonlyArray<PinTagSlug>) =>
    filterPinnedRowsByChips(rows, (row) => row, classes, shown);

  it("keeps the shown classes in order, and a row no chip holds yet", () => {
    expect(filter(["incident"])).toEqual(["i1", "unechoed", "i2"]);
    expect(filter(["pin", "follow-up"])).toEqual(["f1", "unechoed", "p1"]);
    expect(filter([])).toEqual(["unechoed"]);
  });

  it("returns the same array when nothing is filtered", () => {
    expect(filter(["incident", "follow-up", "pin"])).toBe(rows);
  });
});

describe("widenPinnedDropOrder", () => {
  it.each([
    {
      name: "a reorder keeps a hidden row behind the row it followed",
      whole: ["i1", "f1", "i2"],
      displayed: ["i2", "i1"],
      moved: "i2",
      expected: ["i2", "i1", "f1"],
    },
    {
      name: "hidden rows behind the moved row stay where they were",
      whole: ["i1", "f1", "i2", "f2"],
      displayed: ["i2", "i1"],
      moved: "i1",
      expected: ["f1", "i2", "f2", "i1"],
    },
    {
      name: "leading hidden rows stay first",
      whole: ["f1", "f2", "i1", "i2"],
      displayed: ["i2", "i1"],
      moved: "i2",
      expected: ["f1", "f2", "i2", "i1"],
    },
    {
      name: "a thread pinned from Active is inserted",
      whole: ["i1", "f1", "i2"],
      displayed: ["i1", "new", "i2"],
      moved: "new",
      expected: ["i1", "f1", "new", "i2"],
    },
  ])("$name", ({ whole, displayed, moved, expected }) => {
    const widened = widenPinnedDropOrder(whole, displayed, moved);
    expect(widened).toEqual(expected);
    // Only the moved row changes place: every other row keeps its relative order.
    expect(widened.filter((key) => key !== moved)).toEqual(whole.filter((key) => key !== moved));
    expect(widened.filter((key) => displayed.includes(key))).toEqual(displayed);
  });

  it("returns the whole order unchanged for a no-op drop", () => {
    const whole = ["i1", "f1", "i2"];
    expect(widenPinnedDropOrder(whole, ["i1", "i2"], "i2")).toBe(whole);
  });
});

describe("dropPinClass", () => {
  const classByKey = new Map<string, PinTagSlug>([
    ["i1", "incident"],
    ["f1", "follow-up"],
  ]);
  it.each([
    ["the only shown chip's class", ["focus"], ["i1", "new"], "focus"],
    ["the row above's class", ["incident", "follow-up"], ["i1", "new", "f1"], "incident"],
    ["the row below's class at the top", ["incident", "follow-up"], ["new", "f1"], "follow-up"],
    ["plain beside a row no chip holds", ["incident", "follow-up"], ["unechoed", "new"], "pin"],
    ["plain with no rows beside it", [], ["new"], "pin"],
  ] as const)("takes %s", (_, shown, droppedOrder, expected) => {
    expect(dropPinClass({ shown, droppedOrder, movedKey: "new", classByKey })).toBe(expected);
  });
});

describe("revealPinClass", () => {
  it("adds the class only when it is hidden", () => {
    expect(revealPinClass(["incident"], "focus")).toEqual(["incident", "focus"]);
    expect(revealPinClass(["incident", "focus"], "focus")).toBeNull();
  });
});

describe("pin chip sizing", () => {
  it.each([
    [-1, null],
    [0, null],
    [1, "1"],
    [99, "99"],
    [100, "99+"],
    [5000, "99+"],
  ] as const)("labels %i as %s", (count, label) => {
    expect(pinChipCountLabel(count)).toBe(label);
  });

  it("fixes the width by the label, wider per digit and capped at 99+", () => {
    expect(pinChipWidth(0)).toBeLessThan(pinChipWidth(1));
    expect(pinChipWidth(1)).toBe(pinChipWidth(9));
    expect(pinChipWidth(9)).toBeLessThan(pinChipWidth(10));
    expect(pinChipWidth(10)).toBe(pinChipWidth(99));
    expect(pinChipWidth(99)).toBeLessThan(pinChipWidth(100));
    expect(pinChipWidth(100)).toBe(pinChipWidth(12_345));
  });

  it("folds from the end so the visible chips plus the fold fit", () => {
    const widths = [30, 30, 60];
    const all = 120 + 2 * PIN_CHIP_GAP;
    const withFold = (count: number) => count * 30 + count * PIN_CHIP_GAP + PIN_CHIP_FOLD_WIDTH;

    expect(foldPinChips(widths, Number.POSITIVE_INFINITY)).toBe(3);
    expect(foldPinChips(widths, all)).toBe(3);
    expect(foldPinChips(widths, all - 1)).toBe(2);
    expect(foldPinChips(widths, withFold(2) - 1)).toBe(1);
    expect(foldPinChips(widths, withFold(1))).toBe(1);
    expect(foldPinChips(widths, withFold(1) - 1)).toBe(0);
    expect(foldPinChips(widths, 0)).toBe(0);
    expect(foldPinChips([], 0)).toBe(0);
  });
});

describe("pinChipFilled", () => {
  it("fills only an attention-count chip with someone waiting", () => {
    expect(pinChipFilled(chip("incident", ["i1"], 1))).toBe(true);
    expect(pinChipFilled(chip("incident", ["i1"], 0))).toBe(false);
    expect(pinChipFilled(chip("focus", ["f1"], 3))).toBe(false);
    expect(pinChipFilled(chip("follow-up", ["u1"], 3))).toBe(false);
  });
});

describe("narrowPinChipRows", () => {
  it("keeps only the rows the sidebar lists, and the same list when nothing is outside", () => {
    const chips = [chip("incident", ["i1", "i2"]), chip("focus", ["f1"])];
    const narrowed = narrowPinChipRows(chips, new Set(["i2", "f1"]));
    expect(narrowed.map((each) => each.rows)).toEqual([["i2"], ["f1"]]);
    expect(narrowed[1]).toBe(chips[1]);
    expect(narrowPinChipRows(chips, new Set(["i1", "i2", "f1"]))).toBe(chips);
  });
});
