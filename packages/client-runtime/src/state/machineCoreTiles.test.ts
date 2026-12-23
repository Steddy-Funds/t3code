import { describe, expect, it } from "vite-plus/test";

import { coreTilePaths, layoutCoreTiles } from "./machineCoreTiles.ts";

const sizeOf = (cores: ReadonlyArray<number>, width: number) => {
  const { size, groups } = layoutCoreTiles(cores, width);
  return [size.width, Math.max(...cores.map((n, i) => Math.ceil(n / groups[i]!.columns)))];
};

describe("layoutCoreTiles", () => {
  it("takes the largest tiles that put every machine side by side", () => {
    // The approved drawings: one host, the desktop card, a 520 px panel, a phone.
    expect(sizeOf([16], 293)).toEqual([34, 2]);
    const fleet = [16, 32, 24, 16, 32, 32, 16, 4, 2];
    expect(sizeOf(fleet, 700)).toEqual([12, 4]);
    expect(sizeOf(fleet, 474)).toEqual([7, 4]);
    expect(sizeOf([16, 24, 4], 376)).toEqual([12, 2]);
  });

  it.each([
    [[96, 96, 96, 96, 64, 64, 32, 32, 16, 16, 16, 16], 300],
    [[256], 120],
    [[1, 2], 20],
    // One machine measures only its memory.
    [[16, 0], 700],
  ])("wraps instead of leaving a core out: %j in %i px", (cores, width) => {
    const { size, groups, height } = layoutCoreTiles(cores, width);
    for (const [index, group] of groups.entries()) {
      const rows = (group.height + size.gap) / (size.height + size.gap);
      expect(group.columns * rows).toBeGreaterThanOrEqual(cores[index]!);
      expect(group.x === 0 || group.x + group.width <= width).toBe(true);
      expect(group.y + group.height).toBeLessThanOrEqual(height);
    }
  });

  it("breaks a core's graph where nothing was measured", () => {
    const machine = {
      id: "a",
      label: "a",
      stressed: false,
      cpu: null,
      memory: null,
      perCore: [50],
      samples: [0, 5, 10, 190, 195].map((second) => ({
        atMs: second * 1000,
        untilMs: (second + 20) * 1000,
        perCore: [50],
      })),
    };
    const paths = coreTilePaths(layoutCoreTiles([1], 300), [machine], {
      nowMs: 195_000,
      spanMs: 300_000,
    });
    expect(paths.normal.line.match(/M/g)).toHaveLength(2);
  });
});
