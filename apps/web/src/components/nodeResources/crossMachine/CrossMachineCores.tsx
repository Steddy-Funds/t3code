import type { MessageResolver } from "~/i18n/messages";
import { msg, useMessages } from "gt-react";
import { useAtomSubscribe } from "@effect/atom-react";
import { decodeMachineHistory } from "@t3tools/client-runtime/state/machineHistory";
import type { MachineStatusSnapshot } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import { type ReactNode, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { CellGrid } from "../charts/CellGrid";
import { SeriesRing } from "../charts/SeriesRing";
import {
  CORE_GRID_CELLS,
  coreCellCount,
  groupCoreRow,
  groupCoreSeries,
  resampleSeries,
} from "./crossMachineModel";

export const CORE_HISTORY_MS = 300_000;
const CELL_ASPECT = 0.4;

type SnapshotResult = AsyncResult.AsyncResult<MachineStatusSnapshot, unknown>;

/**
 * A row's 20-cell core grid. The ring outlives the stream, so an unreachable row keeps the line
 * where it was last seen; CellGrid skips drawing while the row is off screen.
 */
export function CrossMachineCores({
  source,
  tickMs,
  placeholder = null,
}: {
  readonly source: Atom.Atom<SnapshotResult>;
  readonly tickMs: number;
  /** Shown until a snapshot carries cores. */
  readonly placeholder?: ReactNode;
}) {
  const m = useMessages();
  const ringRef = useRef<SeriesRing | null>(null);
  // A shared stream repeats its history on every snapshot; seed once per history.
  const seededRef = useRef<MachineStatusSnapshot["history"]>(undefined);
  const [ring, setRing] = useState<SeriesRing | null>(null);
  const capacity = Math.round(CORE_HISTORY_MS / tickMs);

  const receive = useStableCallback((result: SnapshotResult) => {
    if (!AsyncResult.isSuccess(result)) return;
    const snapshot = result.value;
    const perCore = snapshot.sample?.perCore;
    const cells = coreCellCount(snapshot.history?.cores ?? perCore?.length ?? 0);
    if (cells === 0) return;
    let target = ringRef.current;
    if (target === null || target.columns !== cells || target.capacity !== capacity) {
      target = SeriesRing.create({ columns: cells, capacity });
      ringRef.current = target;
      seededRef.current = undefined;
      setRing(target);
    }
    if (snapshot.history && snapshot.history !== seededRef.current) {
      seededRef.current = snapshot.history;
      const history = decodeMachineHistory(snapshot.history, result.timestamp);
      const seeded = resampleSeries(
        groupCoreSeries(history.perCore, cells),
        history.stepMs,
        tickMs,
      );
      target.seed(seeded, tickMs, history.endAtMs);
    }
    if (perCore && perCore.length > 0) {
      target.push(groupCoreRow(perCore, cells), result.timestamp - snapshot.sampleAgeMs);
    }
  });
  useAtomSubscribe(source, receive, { immediate: true });

  if (ring === null) return placeholder;
  return (
    <CellGrid
      ring={ring}
      columns={CORE_GRID_CELLS}
      aspect={CELL_ASPECT}
      label={() => coresLabel(ring, m)}
    />
  );
}

function coresLabel(ring: SeriesRing, m: MessageResolver): string {
  let peak = Number.NaN;
  for (let column = 0; column < ring.columns; column++) {
    const value = ring.latest(column);
    if (!Number.isNaN(value) && !(value <= peak)) peak = value;
  }
  return Number.isNaN(peak)
    ? m(msg("Cores"))
    : m(msg`Cores, busiest ${{ value: Math.round(peak) }}%`);
}
