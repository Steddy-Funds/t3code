import { useAtomSet, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  CLUSTER_POINTS,
  type Cluster,
  type ClusterMachine,
  type ClusterPool,
} from "@t3tools/client-runtime/state/machineCluster";
import { formatGiB, formatPercent } from "@t3tools/client-runtime/state/machineFormat";
import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { Skeleton } from "~/components/ui/skeleton";
import { useStableCallback } from "~/hooks/useStableCallback";

import { SeriesRing } from "../charts/SeriesRing";
import { FleetSection } from "../primitives/FleetSection";
import { Sparkline } from "../primitives/Sparkline";
import { Unmeasured } from "../primitives/Unmeasured";
import { CoreTiles } from "./CoreTiles";
import { fleetClusterAtom } from "./fleetCluster";
import { orderedMachinesAtom } from "./fleetOrder";
import { openFleetSandboxAtom, sandboxFleetAtom } from "./fleetSandboxes";
import { MemoryBlocks } from "./MemoryBlocks";

const usedPercent = ({ used, total }: ClusterPool) => (used / total) * 100;

/** Every core and all memory of the machines that report, with the totals of both beside them. */
export function ClusterTotal() {
  const gt = useGT();
  const { total, machines, nowMs } = useAtomValue(fleetClusterAtom);
  const listed = useAtomValue(orderedMachinesAtom);
  const { sandboxes } = useAtomValue(sandboxFleetAtom);
  const openSandbox = useAtomSet(openFleetSandboxAtom);
  const [ring] = useState(() => SeriesRing.create({ columns: 2, capacity: CLUSTER_POINTS }));
  const draw = useStableCallback(({ total: { history } }: Cluster) =>
    ring.seed([history.cpu, history.memory], history.stepMs, history.endAtMs),
  );
  useAtomSubscribe(fleetClusterAtom, draw, { immediate: true });

  const opens = (id: string) => {
    const machine = listed.find(({ environmentId }) => environmentId === id);
    if (machine !== undefined) return machine.linked === null ? machine.environmentId : null;
    return sandboxes.some(({ source }) => source.id === id) ? () => openSandbox(id) : null;
  };
  const describe = ({ label, cpu, memory, perCore }: ClusterMachine) => {
    const parts = [
      ...(cpu === null
        ? []
        : [
            gt`${{ cores: perCore.length }} cores, ${{ busy: formatPercent(usedPercent(cpu)) }} busy`,
          ]),
      ...(memory === null
        ? []
        : [
            gt`${{ used: formatGiB(memory.used) }} of ${{ total: formatGiB(memory.total) }} GiB used`,
          ]),
    ];
    return `${label}: ${parts.join(", ")}`;
  };

  const { cpu, memory, reporting, missing, pending } = total;
  const all = reporting + missing.unreachable + missing.asleep + missing.unmeasured;
  const { asleep, unreachable } = missing;
  return (
    <FleetSection
      title={gt({ context: "all machines together" })`Cluster`}
      detail={
        pending ? (
          <Skeleton className="h-3 w-24" />
        ) : (
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt`${{ reporting }} of ${{ all }} reporting`}
            {unreachable > 0 ? (
              // The page's header has it as a badge where there is room.
              <span className="md:hidden">{` · ${gt`${{ unreachable }} unreachable`}`}</span>
            ) : null}
            {asleep > 0 ? ` · ${gt({ context: "machines" })`${{ asleep }} asleep`}` : null}
          </span>
        )
      }
      actions={total.sharesHost ? gt`Docker shares host` : undefined}
    >
      <div className="grid gap-y-3 px-3.5 pt-2.5 pb-3 @2xl/fleet:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Pool
          name="CPU"
          pool={cpu}
          pending={pending}
          amount={(used, whole) =>
            gt`${{ used: Number(used.toFixed(1)) }} / ${{ total: whole }} cores`
          }
          ring={ring}
          column={0}
        >
          <CoreTiles machines={machines} nowMs={nowMs} describe={describe} opens={opens} />
        </Pool>
        <div className="min-w-0 border-t pt-3 @2xl/fleet:ms-3.5 @2xl/fleet:border-s @2xl/fleet:border-t-0 @2xl/fleet:ps-3.5 @2xl/fleet:pt-0">
          <Pool
            name={gt`Memory`}
            pool={memory}
            pending={pending}
            amount={(used, whole) => `${formatGiB(used)} / ${formatGiB(whole)} GiB`}
            ring={ring}
            column={1}
          >
            <MemoryBlocks machines={machines} describe={describe} />
          </Pool>
        </div>
      </div>
    </FleetSection>
  );
}

function Pool({
  name,
  pool,
  pending,
  amount,
  ring,
  column,
  children,
}: {
  readonly name: string;
  readonly pool: ClusterPool | null;
  readonly pending: boolean;
  readonly amount: (used: number, total: number) => string;
  readonly ring: SeriesRing;
  readonly column: number;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  if (pending) return <Skeleton className="h-20" />;
  const label = () => {
    const now = ring.latest(column);
    return Number.isNaN(now)
      ? gt`${{ name }}, last 5 minutes, not measured now`
      : gt`${{ name }}, last 5 minutes, now ${{ percent: formatPercent(now) }}`;
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <span className="text-muted-foreground">{name}</span>
        <span className="text-sm font-semibold tabular-nums">
          {pool === null ? <Unmeasured /> : formatPercent(usedPercent(pool))}
        </span>
        {pool === null ? null : (
          <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground tabular-nums">
            <bdi>{amount(pool.used, pool.total)}</bdi>
          </span>
        )}
        <Sparkline
          ring={ring}
          column={column}
          max={100}
          label={label}
          className="ms-auto h-3.5 w-14 shrink-0"
        />
        <span className="shrink-0 text-2xs text-muted-foreground">{gt`5 m`}</span>
      </div>
      {children}
    </div>
  );
}
