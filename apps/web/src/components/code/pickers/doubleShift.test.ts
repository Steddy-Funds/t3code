import { DEFAULT_CLIENT_SETTINGS, type SnapShotShortcut } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  createDoubleShiftDetector,
  type DoubleShiftKey,
  isDoubleShiftSearchOn,
} from "./doubleShift";

type Step = readonly [
  type: "down" | "up",
  key: string,
  at: number,
  extra?: Partial<DoubleShiftKey>,
];

function run(steps: ReadonlyArray<Step>): ReadonlyArray<boolean> {
  const detector = createDoubleShiftDetector();
  return steps.map(([type, key, at, extra]) =>
    detector.key({
      type: type === "down" ? "keydown" : "keyup",
      key,
      repeat: false,
      otherModifier: false,
      timeStamp: at,
      ...extra,
    }),
  );
}

const fired = (steps: ReadonlyArray<Step>) => run(steps).includes(true);

describe("double Shift", () => {
  it("fires on the second Shift press within 300 ms of the first", () => {
    expect(
      run([
        ["down", "Shift", 0],
        ["up", "Shift", 60],
        ["down", "Shift", 300],
      ]),
    ).toEqual([false, false, true]);
  });

  it.each<[string, ReadonlyArray<Step>]>([
    [
      "a key between the taps",
      [
        ["down", "Shift", 0],
        ["up", "Shift", 50],
        ["down", "a", 100],
        ["up", "a", 120],
        ["down", "Shift", 150],
      ],
    ],
    [
      "the second press too late",
      [
        ["down", "Shift", 0],
        ["up", "Shift", 50],
        ["down", "Shift", 301],
      ],
    ],
    [
      "Shift held through another key (shift-selection)",
      [
        ["down", "Shift", 0],
        ["down", "ArrowRight", 40],
        ["up", "Shift", 80],
        ["down", "Shift", 120],
      ],
    ],
    [
      "a second press while the first is still held",
      [
        ["down", "Shift", 0],
        ["down", "Shift", 100],
      ],
    ],
    [
      "auto-repeat of a held Shift",
      [
        ["down", "Shift", 0],
        ["up", "Shift", 50],
        ["down", "Shift", 100, { repeat: true }],
      ],
    ],
    [
      "Shift pressed with another modifier",
      [
        ["down", "Shift", 0, { otherModifier: true }],
        ["up", "Shift", 50],
        ["down", "Shift", 100],
      ],
    ],
  ])("does not fire on %s", (_case, steps) => {
    expect(fired(steps)).toBe(false);
  });

  it("does not fire across a reset, as a click between the taps causes", () => {
    const detector = createDoubleShiftDetector();
    const key = (type: "keydown" | "keyup", timeStamp: number) =>
      detector.key({ type, key: "Shift", repeat: false, otherModifier: false, timeStamp });
    key("keydown", 0);
    key("keyup", 50);
    detector.reset();
    expect(key("keydown", 100)).toBe(false);
  });

  it("starts over after firing, so a third tap does not fire again", () => {
    expect(
      run([
        ["down", "Shift", 0],
        ["up", "Shift", 40],
        ["down", "Shift", 80],
        ["up", "Shift", 120],
        ["down", "Shift", 160],
      ]),
    ).toEqual([false, false, true, false, false]);
  });

  it("reserves both Shift keys for fire and forget even with screenshots and global shortcuts off", () => {
    expect(isDoubleShiftSearchOn(DEFAULT_CLIENT_SETTINGS)).toBe(false);
    const local = {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: false,
      fireFromOtherApps: false,
      fireScreenshot: false,
    };
    const searchWith = (snapShotShortcut: SnapShotShortcut) =>
      isDoubleShiftSearchOn({ ...local, snapShotShortcut });
    expect(searchWith({ kind: "both-shift-keys" })).toBe(false);
    expect(searchWith({ kind: "modifier-pair", modifier: "shift" })).toBe(false);
    expect(searchWith({ kind: "modifier-pair", modifier: "meta" })).toBe(true);
  });

  it("restores the user's double Shift preference after a different shortcut is saved", () => {
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotShortcut: {
        ctrlKey: true,
        shiftKey: true,
        key: "2",
        altKey: false,
        metaKey: false,
        modKey: false,
      },
    };
    expect(isDoubleShiftSearchOn(settings)).toBe(true);
    expect(isDoubleShiftSearchOn({ ...settings, doubleShiftSearchEnabled: false })).toBe(false);
  });
});
