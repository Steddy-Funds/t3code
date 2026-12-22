import { useGT, useMessages } from "gt-react";
import { formatPercent } from "@t3tools/client-runtime/state/machineFormat";
import { useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";

import { useStableCallback } from "~/hooks/useStableCallback";

import { CellGrid } from "../charts/CellGrid";
import type { CellPool } from "../charts/CellPool";
import { ownerNamesAtom } from "../ownership/ownerNames";
import { ownerPaletteAtom, type ProcessesResult } from "../ownership/ownerPalette";
import { OTHER_OWNER_COLOR, topMemoryOwners } from "../ownership/processOwners";
import { OwnerChip } from "../primitives/OwnerChip";
import { ownerLabel } from "../primitives/OwnerLabel";
import { type MachineSeries, setMemoryOwners } from "./machineSeries";

const CORES_PER_ROW = 32;
const CORE_HEIGHT = 18;
const POOL_PER_ROW = 64;
const POOL_HEIGHT = 9;

function poolLabel(name: string, pool: CellPool): string {
  const used = pool.segments.reduce((sum, segment) => sum + segment.cells, 0);
  return pool.total > 0 ? `${name} ${formatPercent((used / pool.total) * 100)} used` : name;
}

/** One sparkline cell per core. */
export function CoreCells({ series }: { readonly series: MachineSeries }) {
  return (
    <CellGrid
      ring={series.cores}
      columns={CORES_PER_ROW}
      cellHeight={CORE_HEIGHT}
      max={100}
      label={() => `${series.cores.columns} cores`}
    />
  );
}

/** Used memory in cells, coloured by its top owners, with their names under it. */
export function MemoryPool({
  environmentId,
  series,
  processes,
}: {
  readonly environmentId: EnvironmentId;
  readonly series: MachineSeries;
  readonly processes: Atom.Atom<ProcessesResult>;
}) {
  // Frames recolour the pool straight from the stream, so a frame redraws the canvas without a render.
  const receiveProcesses = useStableCallback((result: ProcessesResult) => {
    const rows = AsyncResult.isSuccess(result) ? result.value.rows : null;
    setMemoryOwners(series, rows === null ? null : topMemoryOwners(rows));
  });
  useAtomSubscribe(processes, receiveProcesses, { immediate: true });
  return (
    <>
      <CellGrid
        pool={series.memoryPool}
        columns={POOL_PER_ROW}
        cellHeight={POOL_HEIGHT}
        label={() => poolLabel("Memory", series.memoryPool)}
      />
      <MemoryOwnerLegend environmentId={environmentId} processes={processes} />
    </>
  );
}

export function VramPool({ series }: { readonly series: MachineSeries }) {
  return (
    <CellGrid
      pool={series.vramPool}
      columns={POOL_PER_ROW}
      cellHeight={POOL_HEIGHT}
      label={() => poolLabel("VRAM", series.vramPool)}
    />
  );
}

/** The pool's owner colours; renders only when the top owners or their names change. */
function MemoryOwnerLegend({
  environmentId,
  processes,
}: {
  readonly environmentId: EnvironmentId;
  readonly processes: Atom.Atom<ProcessesResult>;
}) {
  const gt = useGT();
  const m = useMessages();
  const palette = useAtomValue(ownerPaletteAtom(processes));
  const names = useAtomValue(ownerNamesAtom(environmentId));
  if (palette.entries.length === 0) return null;
  return (
    <ul aria-label={gt`Memory by owner`} className="flex min-w-0 flex-wrap gap-1">
      {palette.entries.map((entry) => (
        <li key={entry.key} className="min-w-0">
          <OwnerChip label={ownerLabel(entry.owner, names, m)} color={`var(${entry.color})`} />
        </li>
      ))}
      <li>
        <OwnerChip label={{ kind: "other", text: "other" }} color={`var(${OTHER_OWNER_COLOR})`} />
      </li>
    </ul>
  );
}
