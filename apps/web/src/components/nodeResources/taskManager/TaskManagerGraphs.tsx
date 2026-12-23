import { useGT } from "gt-react";
import {
  formatGiB,
  formatPercent,
  formatPerCore,
  gpuRowValues,
  memoryUsedBytes,
  memoryUsedPercent,
} from "@t3tools/client-runtime/state/machineFormat";
import type {
  EnvironmentId,
  MachineStatusSnapshot,
  MachineThresholds,
  MachineVerdictRule,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import { cn } from "~/lib/utils";

import { TimeSeriesCanvas } from "../charts/TimeSeriesCanvas";
import { vramTotal } from "../crossMachine/crossMachineModel";
import type { ProcessesResult } from "../ownership/ownerPalette";
import { MachineSection } from "../primitives/MachineSection";
import { GPU_COLUMN, gpuReadings, MEMORY_COLUMN, type MachineSeries } from "./machineSeries";
import { type SnapshotResult, SnapshotText, useSnapshotValue } from "./snapshotValue";
import { CoreCells, MemoryPool, VramPool } from "./TaskManagerGrids";

const CHART = "h-20";
const LOAD_CHART = "h-8";
// The canvases read --primary from their own computed style.
const TRIPPED_COLOR = "[--primary:var(--machine-stress)]";
const percentLabel = (name: string, value: number) =>
  Number.isNaN(value) ? name : `${name} ${formatPercent(value)}`;

const hasSwap = (snapshot: MachineStatusSnapshot | null) =>
  (snapshot?.totals?.swapTotalBytes ?? 0) > 0;
const usesPressure = (snapshot: MachineStatusSnapshot | null) =>
  snapshot?.totals?.memoryPressure != null;
const hasVram = (snapshot: MachineStatusSnapshot | null) =>
  vramTotal(snapshot?.sample?.gpus) !== null;

const cpuDetail = (snapshot: MachineStatusSnapshot | null) => {
  const totals = snapshot?.totals;
  return [
    totals?.cpuUtilization == null ? null : formatPercent(totals.cpuUtilization * 100),
    totals?.load ? `${formatPerCore(totals.load.one, totals.cpuCount)}/core` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
};
const memoryDetail = (snapshot: MachineStatusSnapshot | null) => {
  const totals = snapshot?.totals;
  if (!totals) return "";
  const used = `${formatGiB(memoryUsedBytes(totals))} / ${formatGiB(totals.memoryTotalBytes)} GiB`;
  const swap = totals.swapTotalBytes > 0 ? ` · swap ${formatGiB(totals.swapUsedBytes)} GiB` : "";
  // macOS counts cache as used, so a percent would read as nearly full there.
  const percent =
    swap === "" && totals.memoryPressure === null
      ? ` · ${formatPercent(memoryUsedPercent(totals))}`
      : "";
  return `${used}${swap}${percent}`;
};
const gpuDetail = (snapshot: MachineStatusSnapshot | null) => {
  const gpus = snapshot?.sample?.gpus;
  const { util } = gpuReadings(gpus);
  const vram = vramTotal(gpus);
  return [
    Number.isNaN(util) ? null : formatPercent(util),
    vram ? `VRAM ${formatGiB(vram.usedBytes)} / ${formatGiB(vram.totalBytes)} GiB` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
};
const gpuCount = (snapshot: MachineStatusSnapshot | null) => snapshot?.sample?.gpus?.length ?? 0;
/** One line per device, tab-separated, so the list renders only when a printed value changes. */
const gpuLines = (snapshot: MachineStatusSnapshot | null) =>
  (snapshot?.sample?.gpus ?? [])
    .map((gpu) => {
      const values = gpuRowValues(gpu);
      return [gpu.id, gpu.name, values.note ?? "", values.vram ?? "", values.util ?? ""].join("\t");
    })
    .join("\n");

/**
 * CPU with load and its cores, memory with swap dashed and its owners, and GPUs with VRAM dashed
 * (only with a GPU). The canvases draw from the rings and the numbers are leaves on the stream, so
 * a tick renders neither.
 */
export function TaskManagerGraphs({
  environmentId,
  series,
  source,
  processes,
  hasGpu,
  rule,
  thresholds,
  windows,
  stale,
}: {
  readonly environmentId: EnvironmentId;
  readonly series: MachineSeries;
  readonly source: Atom.Atom<SnapshotResult>;
  readonly processes: Atom.Atom<ProcessesResult>;
  readonly hasGpu: boolean;
  /** The rule that tripped the verdict; its graph is tinted. */
  readonly rule: MachineVerdictRule | null;
  readonly thresholds: MachineThresholds | undefined;
  /** The CPU rule judges Windows only, which has no load average. */
  readonly windows: boolean;
  /** Dims the graphs of a machine that can't be reached; they keep what was last drawn. */
  readonly stale: boolean;
}) {
  const gt = useGT();

  const swap = useSnapshotValue(source, hasSwap);
  const pressure = useSnapshotValue(source, usesPressure);
  const memoryTripped = rule === "memory" || rule === "memoryPressure";
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-3 @md/task-manager:grid-cols-2",
        hasGpu && "@5xl/task-manager:grid-cols-3",
        stale && "opacity-50",
      )}
    >
      <MachineSection
        title={windows ? "CPU" : gt`CPU & load`}
        tripped={rule === "cpu" || rule === "load"}
        detail={<SnapshotText source={source} select={cpuDetail} />}
        detailAtEnd
      >
        <TimeSeriesCanvas
          ring={series.cpu}
          lines={[{ column: 0 }]}
          max={100}
          tripped={rule === "cpu"}
          {...(windows && thresholds ? { threshold: thresholds.windowsCpuPercent } : {})}
          label={() => percentLabel("CPU", series.cpu.latest())}
          className={cn(CHART, rule === "cpu" && TRIPPED_COLOR)}
        />
        {windows ? null : (
          <TimeSeriesCanvas
            ring={series.load}
            lines={[{ column: 0 }]}
            tripped={rule === "load"}
            // The auto scale sits far below a 12.5 limit on a healthy machine; draw it once it's near.
            {...(rule === "load" && thresholds ? { threshold: thresholds.loadPerCore } : {})}
            label={() => {
              const load = series.load.latest();
              return Number.isNaN(load)
                ? gt`Load per core`
                : gt`Load per core ${{ value: load.toFixed(1) }}`;
            }}
            className={cn(LOAD_CHART, rule === "load" && TRIPPED_COLOR)}
          />
        )}
        <div className={cn((rule === "cpu" || rule === "load") && TRIPPED_COLOR)}>
          <CoreCells series={series} />
        </div>
      </MachineSection>
      <MachineSection
        title={gt`Memory`}
        tripped={memoryTripped}
        detail={<SnapshotText source={source} select={memoryDetail} />}
        detailAtEnd
      >
        <TimeSeriesCanvas
          ring={series.memory}
          lines={[
            { column: MEMORY_COLUMN.used },
            ...(swap ? [{ column: MEMORY_COLUMN.swap, dashed: true }] : []),
          ]}
          max={100}
          tripped={memoryTripped}
          // macOS counts cache as used, so the pressure level replaces the RAM limit there.
          {...(!pressure && thresholds ? { threshold: thresholds.memoryUsedPercent } : {})}
          label={() => percentLabel("Memory", series.memory.latest(MEMORY_COLUMN.used))}
          className={cn(CHART, memoryTripped && TRIPPED_COLOR)}
        />
        <MemoryPool environmentId={environmentId} series={series} processes={processes} />
      </MachineSection>
      {hasGpu ? (
        <GpuGraph series={series} source={source} rule={rule} thresholds={thresholds} />
      ) : null}
    </div>
  );
}

function GpuGraph({
  series,
  source,
  rule,
  thresholds,
}: {
  readonly series: MachineSeries;
  readonly source: Atom.Atom<SnapshotResult>;
  readonly rule: MachineVerdictRule | null;
  readonly thresholds: MachineThresholds | undefined;
}) {
  const gt = useGT();
  const vram = useSnapshotValue(source, hasVram);
  const several = useSnapshotValue(source, gpuCount) > 1;
  const tripped = rule === "gpuUtil" || rule === "gpuVram";
  return (
    <MachineSection
      title={several ? gt`GPUs` : "GPU"}
      tripped={tripped}
      detail={<SnapshotText source={source} select={gpuDetail} />}
      detailAtEnd
      className="@md/task-manager:col-span-2 @5xl/task-manager:col-span-1"
    >
      <TimeSeriesCanvas
        ring={series.gpu}
        lines={[{ column: GPU_COLUMN.util }, { column: GPU_COLUMN.vram, dashed: true }]}
        max={100}
        tripped={tripped}
        {...(thresholds ? { threshold: thresholds.gpuUtilPercent } : {})}
        label={() => percentLabel("GPU", series.gpu.latest(GPU_COLUMN.util))}
        className={cn(CHART, tripped && TRIPPED_COLOR)}
      />
      {vram ? (
        <div className={cn(rule === "gpuVram" && TRIPPED_COLOR)}>
          <VramPool series={series} />
        </div>
      ) : null}
      <GpuDevices source={source} />
    </MachineSection>
  );
}

/** Which device is busy: the graph draws only the busiest one. */
function GpuDevices({ source }: { readonly source: Atom.Atom<SnapshotResult> }) {
  const lines = useSnapshotValue(source, gpuLines);
  if (lines === "") return null;
  const devices = lines.split("\n");
  return (
    <ul className="flex min-w-0 flex-col gap-1 text-xs tabular-nums">
      {devices.map((line) => {
        const [id, name, note, vram, util] = line.split("\t");
        // A lone device's numbers are the card's own detail.
        const values = devices.length === 1 ? [note] : [note, vram, util];
        return (
          <li key={id} className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate">{name}</span>
            {values.map((value, index) =>
              value ? (
                <span
                  // oxlint-disable-next-line react/no-array-index-key -- the place is the value's meaning
                  key={index}
                  className="shrink-0 text-muted-foreground"
                >
                  {value}
                </span>
              ) : null,
            )}
          </li>
        );
      })}
    </ul>
  );
}
