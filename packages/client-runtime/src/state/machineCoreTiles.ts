import { type ClusterMachine, SAMPLE_HOLDS_MS } from "./machineCluster.ts";

/** Room above each group's tiles for the machine's name. */
export const TILE_NAME_HEIGHT = 16;
const GROUP_GAP = 8;
/** A machine of two cores still gets room for the start of its name. */
const MIN_GROUP_WIDTH = 24;

interface TileSize {
  readonly width: number;
  readonly height: number;
  readonly gap: number;
  /** Large enough to draw five minutes; the others show the load now. */
  readonly graph: boolean;
  /** Fewest first; each size stays within the same height. */
  readonly rows: ReadonlyArray<number>;
}

const SMALLEST: TileSize = { width: 7, height: 7, gap: 1, graph: false, rows: [2, 3, 4, 5, 6] };
const SIZES: ReadonlyArray<TileSize> = [
  { width: 34, height: 24, gap: 3, graph: true, rows: [1, 2] },
  { width: 12, height: 12, gap: 2, graph: false, rows: [2, 3, 4] },
  SMALLEST,
];

interface TileGroup {
  readonly x: number;
  /** Top of the tiles; the name is above it. */
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly columns: number;
}

export interface CoreTileLayout {
  readonly size: TileSize;
  readonly height: number;
  readonly groups: ReadonlyArray<TileGroup>;
}

const span = (count: number, tile: number, gap: number) => count * (tile + gap) - gap;

function placeGroups(
  coreCounts: ReadonlyArray<number>,
  size: TileSize,
  rows: number,
  width: number,
): CoreTileLayout & { readonly bands: number } {
  const perRow = Math.max(1, Math.floor((width + size.gap) / (size.width + size.gap)));
  const groups: TileGroup[] = [];
  let x = 0;
  let top = 0;
  let bottom = 0;
  let bands = 1;
  for (const cores of coreCounts) {
    // A machine that measures only its memory keeps an empty place under its name.
    const columns = Math.min(perRow, Math.max(1, Math.ceil(cores / rows)));
    const groupWidth = Math.max(MIN_GROUP_WIDTH, span(columns, size.width, size.gap));
    if (x > 0 && x + groupWidth > width) {
      x = 0;
      top = bottom + size.gap * 2;
      bands += 1;
    }
    const y = top + TILE_NAME_HEIGHT;
    const height = span(Math.max(1, Math.ceil(cores / columns)), size.height, size.gap);
    groups.push({ x, y, width: groupWidth, height, columns });
    x += groupWidth + GROUP_GAP;
    bottom = Math.max(bottom, y + height);
  }
  return { size, height: bottom, groups, bands };
}

/**
 * Places every core of every machine: the largest tiles, in the fewest rows, that put all groups
 * side by side. Where even the smallest don't fit, groups wrap; a core is never left out.
 */
export function layoutCoreTiles(coreCounts: ReadonlyArray<number>, width: number): CoreTileLayout {
  for (const size of SIZES) {
    for (const rows of size.rows) {
      const placed = placeGroups(coreCounts, size, rows, width);
      const tallest = TILE_NAME_HEIGHT + span(rows, size.height, size.gap);
      if (placed.bands === 1 && placed.height <= tallest) return placed;
    }
  }
  return placeGroups(coreCounts, SMALLEST, SMALLEST.rows.at(-1)!, width);
}

interface LoadPaths {
  /** The filled part of each tile. */
  area: string;
  /** The line on top of it. */
  line: string;
}

/** SVG path data for all tiles together, so hundreds of cores are a handful of draws. */
export interface CoreTilePaths {
  readonly outline: string;
  readonly normal: LoadPaths;
  readonly stressed: LoadPaths;
}

const at = (value: number) => Math.round(value * 10) / 10;

export function coreTilePaths(
  { size, groups }: CoreTileLayout,
  machines: ReadonlyArray<ClusterMachine>,
  { nowMs, spanMs }: { readonly nowMs: number; readonly spanMs: number },
): CoreTilePaths {
  let outline = "";
  const normal: LoadPaths = { area: "", line: "" };
  const stressed: LoadPaths = { area: "", line: "" };
  // Inside the outline, which is one pixel wide.
  const width = size.width - 2;
  const height = size.height - 2;
  for (const [index, machine] of machines.entries()) {
    const group = groups[index];
    if (group === undefined) continue;
    const paths = machine.stressed ? stressed : normal;
    for (const [core, percent] of machine.perCore.entries()) {
      const left = group.x + (core % group.columns) * (size.width + size.gap);
      const top = group.y + Math.floor(core / group.columns) * (size.height + size.gap);
      outline += `M${left + 0.5} ${top + 0.5}h${size.width - 1}v${size.height - 1}h${1 - size.width}z`;
      const bottom = top + 1 + height;
      const yOf = (load: number) =>
        at(bottom - 0.5 - (Math.min(100, Math.max(0, load)) / 100) * (height - 1));
      if (!size.graph) {
        const y = yOf(percent);
        paths.line += `M${left + 1} ${y}h${width}`;
        paths.area += `M${left + 1} ${y}h${width}V${bottom}h${-width}z`;
        continue;
      }
      let start: number | null = null;
      let last = 0;
      let lastMs = 0;
      const close = () => {
        if (start !== null) paths.area += `L${last} ${bottom}L${start} ${bottom}z`;
        start = null;
      };
      for (const sample of machine.samples) {
        const load = sample.perCore[core] ?? Number.NaN;
        const age = nowMs - sample.atMs;
        if (Number.isNaN(load) || age > spanMs) {
          close();
          continue;
        }
        if (sample.atMs - lastMs > SAMPLE_HOLDS_MS) close();
        lastMs = sample.atMs;
        last = at(left + 1 + (1 - Math.max(0, age) / spanMs) * width);
        const point = `${start === null ? "M" : "L"}${last} ${yOf(load)}`;
        start ??= last;
        paths.line += point;
        paths.area += point;
      }
      close();
    }
  }
  return { outline, normal, stressed };
}
