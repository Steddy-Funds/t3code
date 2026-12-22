import {
  formatPercent,
  type MachineIndicatorView,
  memoryUsedBytes,
} from "@t3tools/client-runtime/state/machineFormat";
import type { MachineProcessRow } from "@t3tools/client-runtime/state/machineProcessFrames";
import type {
  EnvironmentId,
  GpuDeviceSample,
  MachineStatusSnapshot,
  MachineTotalsSummary,
  PeerLinkName,
} from "@t3tools/contracts";

import { totalsBy } from "../ownership/processOwners";
import type { BytePool, FleetRowProps } from "./FleetRow";

/** Every row's core grid has this many cells, so the columns line up across machines. */
export const CORE_GRID_CELLS = 20;

export type CrossMachineGroup = "stressed" | "lastSeenStressed" | "byLoad" | "unknown";

export const CROSS_MACHINE_GROUPS: ReadonlyArray<CrossMachineGroup> = [
  "stressed",
  "lastSeenStressed",
  "byLoad",
  "unknown",
];

export function crossMachineGroup(view: MachineIndicatorView): CrossMachineGroup {
  if (view.unreachable)
    return view.lastSeen?.verdict === "stressed" ? "lastSeenStressed" : "unknown";
  if (view.verdict === "stressed") return "stressed";
  return view.verdict === "ok" ? "byLoad" : "unknown";
}

/** The five-minute load per core the verdict judges; null where the OS has no load average. */
export function loadPerCore(totals: MachineTotalsSummary | null): number | null {
  if (totals?.load == null) return null;
  return totals.load.five / Math.max(1, totals.cpuCount);
}

export interface CrossMachineEntry<T> {
  readonly item: T;
  readonly group: CrossMachineGroup;
  readonly load: number | null;
}

/**
 * Stressed, then unreachable machines last seen stressed, then ok by load (highest first, so the
 * machine nearest to stress sits under the stressed ones), then unknown or connecting. Stable.
 */
export function orderCrossMachines<T>(
  entries: ReadonlyArray<CrossMachineEntry<T>>,
): Array<CrossMachineEntry<T>> {
  const rank = (group: CrossMachineGroup) => CROSS_MACHINE_GROUPS.indexOf(group);
  return [...entries].sort((a, b) => {
    const byGroup = rank(a.group) - rank(b.group);
    if (byGroup !== 0 || a.group !== "byLoad") return byGroup;
    // Tenths, so a row doesn't swap places with its neighbour on every tick's noise.
    return Math.round((b.load ?? -1) * 10) - Math.round((a.load ?? -1) * 10);
  });
}

/** Up to 20 cores get a cell each; past that, each of the 20 cells averages a run of cores. */
export function coreCellCount(cores: number): number {
  return Math.min(Math.max(0, cores), CORE_GRID_CELLS);
}

function cellRange(cell: number, cells: number, cores: number): readonly [number, number] {
  return [Math.floor((cell * cores) / cells), Math.floor(((cell + 1) * cores) / cells)];
}

function average(read: (core: number) => number, start: number, end: number): number {
  let sum = 0;
  let count = 0;
  for (let core = start; core < end; core++) {
    const value = read(core);
    if (Number.isNaN(value)) continue;
    sum += value;
    count += 1;
  }
  return count === 0 ? Number.NaN : sum / count;
}

/** One live per-core row folded into `cells` values. */
export function groupCoreRow(perCore: ReadonlyArray<number>, cells: number): Float32Array {
  const row = new Float32Array(cells);
  for (let cell = 0; cell < cells; cell++) {
    const [start, end] = cellRange(cell, cells, perCore.length);
    row[cell] = average((core) => perCore[core] ?? Number.NaN, start, end);
  }
  return row;
}

/** Decoded per-core history folded into `cells` series, each as long as the input series. */
export function groupCoreSeries(
  perCore: ReadonlyArray<Float32Array>,
  cells: number,
): Array<Float32Array> {
  const length = perCore[0]?.length ?? 0;
  return Array.from({ length: cells }, (_, cell) => {
    const [start, end] = cellRange(cell, cells, perCore.length);
    const series = new Float32Array(length);
    for (let index = 0; index < length; index++) {
      series[index] = average((core) => perCore[core]?.[index] ?? Number.NaN, start, end);
    }
    return series;
  });
}

/**
 * Puts series sampled every `fromStepMs` onto a `toStepMs` grid ending at the same newest sample,
 * so a seeded ring stays time-true at the live tick. Each output point holds the newest input
 * sample at or before its time: a finer step repeats values, a coarser one skips them.
 */
export function resampleSeries(
  series: ReadonlyArray<Float32Array>,
  fromStepMs: number,
  toStepMs: number,
): Array<Float32Array> {
  if (fromStepMs === toStepMs) return [...series];
  const length = series[0]?.length ?? 0;
  const points = length === 0 ? 0 : Math.floor(((length - 1) * fromStepMs) / toStepMs) + 1;
  return series.map((input) => {
    const output = new Float32Array(points);
    for (let point = 0; point < points; point++) {
      const ageMs = (points - 1 - point) * toStepMs;
      output[point] = input[length - 1 - Math.ceil(ageMs / fromStepMs)] ?? Number.NaN;
    }
    return output;
  });
}

/** Dedicated VRAM summed over active devices; null when no device reports it. */
export function vramTotal(
  gpus: ReadonlyArray<GpuDeviceSample> | undefined,
): Omit<BytePool, "tripped"> | null {
  let usedBytes = 0;
  let totalBytes = 0;
  for (const gpu of gpus ?? []) {
    if (gpu.status !== "active" || gpu.sharedMemory) continue;
    if (gpu.vramUsedBytes === null || gpu.vramTotalBytes === null) continue;
    usedBytes += gpu.vramUsedBytes;
    totalBytes += gpu.vramTotalBytes;
  }
  return totalBytes === 0 ? null : { usedBytes, totalBytes };
}

/**
 * The busiest owner over the rows the row stream carries. The stream sends only each machine's
 * busiest processes, so the sum is a floor and reads "≥", never as the owner's total.
 */
export function topOwnerShare(
  rows: ReadonlyArray<MachineProcessRow>,
  keyOf: (row: MachineProcessRow) => string | null,
): { readonly key: string; readonly text: string } | null {
  let top: { key: string; cpu: number } | null = null;
  for (const [key, totals] of totalsBy(rows, keyOf)) {
    if (top === null || totals.cpu > top.cpu) top = { key, cpu: totals.cpu };
  }
  return top === null ? null : { key: top.key, text: `≥${formatPercent(top.cpu)}` };
}

/** What a row draws of a machine's verdict and newest snapshot, whichever stream they came from. */
export function machineReadings(
  view: MachineIndicatorView,
  snapshot: MachineStatusSnapshot | null,
): Pick<FleetRowProps, "tone" | "memory" | "vram"> {
  if (view.unreachable) return { tone: "stale", memory: null, vram: null };
  const rule = view.reason?.rule;
  const totals = snapshot?.totals ?? null;
  const vram = vramTotal(snapshot?.sample?.gpus);
  return {
    tone: view.verdict === "ok" ? "ok" : view.verdict === "stressed" ? "stressed" : "stale",
    memory: totals && {
      usedBytes: memoryUsedBytes(totals),
      totalBytes: totals.memoryTotalBytes,
      tripped: rule === "memory" || rule === "memoryPressure",
    },
    vram: vram && { ...vram, tripped: rule === "gpuVram" },
  };
}

export interface LinkedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The connected environment whose link reads it. */
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
}

/**
 * The machines the relays link to that this client does not reach itself, each read through the
 * first connected relay that links to it. A machine the client is connected to is never read
 * through a link: its own row says more. One hop only: a relay's links, never theirs. A relay this
 * client lost reads nothing, so its machines move to another relay or leave until it is back.
 */
export function linkedMachinesThrough(input: {
  readonly relays: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly connected: boolean;
    readonly links: ReadonlyArray<PeerLinkName>;
  }>;
  readonly direct: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<LinkedMachine> {
  const seen = new Set(input.direct);
  const machines: LinkedMachine[] = [];
  for (const relay of input.relays) {
    if (!relay.connected) continue;
    for (const link of relay.links) {
      if (seen.has(link.environmentId)) continue;
      seen.add(link.environmentId);
      machines.push({
        environmentId: link.environmentId,
        label: link.label,
        viaEnvironmentId: relay.environmentId,
        viaLabel: relay.label,
      });
    }
  }
  return machines;
}
