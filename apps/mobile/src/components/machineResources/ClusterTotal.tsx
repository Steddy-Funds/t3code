import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { ClusterMachine, ClusterPool } from "@t3tools/client-runtime/state/machineCluster";
import { formatGiB, formatPercent } from "@t3tools/client-runtime/state/machineFormat";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import Svg from "react-native-svg";

import { AppText as Text } from "../ui/AppText";
import { CoreTiles } from "./CoreTiles";
import { UNMEASURED } from "./FleetCard";
import { MachineCard } from "./MachineCard";
import {
  fleetClusterAtom,
  openFleetSandboxAtom,
  type OrderedMachine,
  orderedMachinesAtom,
  sandboxFleetAtom,
} from "./machineSheetState";
import { MemoryBlocks } from "./MemoryBlocks";
import { ThemedPath } from "./ThemedPath";

const percentOf = ({ used, total }: ClusterPool) => formatPercent((used / total) * 100);

/** Every core and all memory of the machines that report, with the totals of both above them. */
export function ClusterTotal(props: { readonly onSelect: (machine: OrderedMachine) => void }) {
  const gt = useGT();
  const { total, machines, nowMs } = useAtomValue(fleetClusterAtom);
  const listed = useAtomValue(orderedMachinesAtom);
  const { sandboxes } = useAtomValue(sandboxFleetAtom);
  const openSandbox = useAtomSet(openFleetSandboxAtom);
  const [width, setWidth] = useState(0);
  const { cpu, memory, history, reporting, missing, pending } = total;
  const { asleep, unreachable } = missing;
  const all = reporting + unreachable + asleep + missing.unmeasured;

  const opens = (id: string) => {
    const machine = listed.find(({ environmentId }) => environmentId === id);
    if (machine !== undefined) return () => props.onSelect(machine);
    return sandboxes.some(({ source }) => source.id === id) ? () => openSandbox(id) : null;
  };
  const describe = (machine: ClusterMachine) => {
    const parts = [
      ...(machine.cpu === null
        ? []
        : [
            gt`${{ cores: machine.perCore.length }} cores, ${{ busy: percentOf(machine.cpu) }} busy`,
          ]),
      ...(machine.memory === null
        ? []
        : [
            gt`${{ used: formatGiB(machine.memory.used) }} of ${{ total: formatGiB(machine.memory.total) }} GiB used`,
          ]),
    ];
    return `${machine.label}: ${parts.join(", ")}`;
  };
  const drawn = width > 0 && machines.length > 0;
  return (
    <MachineCard className="gap-2.5">
      <View className="flex-row flex-wrap items-baseline gap-x-2">
        <Text className="font-t3-bold text-foreground">
          {gt({ context: "all machines together" })`Cluster`}
        </Text>
        <Text className="min-w-0 flex-1 text-xs tabular-nums text-foreground-muted">
          {pending
            ? gt`No sample yet`
            : [
                gt`${{ reporting }} of ${{ all }} reporting`,
                ...(unreachable > 0 ? [gt`${{ unreachable }} unreachable`] : []),
                ...(asleep > 0 ? [gt({ context: "machines" })`${{ asleep }} asleep`] : []),
              ].join(" · ")}
        </Text>
        {total.sharesHost ? (
          <Text className="text-xs text-foreground-muted">{gt`Docker shares host`}</Text>
        ) : null}
      </View>
      <View className="gap-1.5" onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        <PoolLine
          name="CPU"
          pool={cpu}
          amount={(used, whole) =>
            gt`${{ used: Number(used.toFixed(1)) }} / ${{ total: whole }} cores`
          }
          line={history.cpu}
        />
        {drawn ? (
          <CoreTiles
            machines={machines}
            nowMs={nowMs}
            width={width}
            describe={describe}
            opens={opens}
          />
        ) : null}
      </View>
      <View className="gap-1 border-t border-border pt-2.5">
        <PoolLine
          name={gt`Memory`}
          pool={memory}
          amount={(used, whole) => `${formatGiB(used)} / ${formatGiB(whole)} GiB`}
          line={history.memory}
        />
        {drawn ? <MemoryBlocks machines={machines} width={width} /> : null}
      </View>
    </MachineCard>
  );
}

function PoolLine(props: {
  readonly name: string;
  readonly pool: ClusterPool | null;
  readonly amount: (used: number, total: number) => string;
  readonly line: Float32Array;
}) {
  const gt = useGT();
  const { name, pool } = props;
  const percent = pool === null ? null : percentOf(pool);
  return (
    <View className="flex-row items-center gap-1.5">
      <Text className="text-sm text-foreground-muted">{name}</Text>
      <Text className="font-t3-bold tabular-nums text-foreground">{percent ?? UNMEASURED}</Text>
      <Text className="min-w-0 flex-1 text-xs tabular-nums text-foreground-muted" numberOfLines={1}>
        {pool === null ? null : props.amount(pool.used, pool.total)}
      </Text>
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel={
          percent === null
            ? gt`${{ name }}, last 5 minutes, not measured now`
            : gt`${{ name }}, last 5 minutes, now ${{ percent }}`
        }
        className="flex-row items-center gap-1.5"
      >
        <HistoryLine values={props.line} />
        <Text className="text-2xs text-foreground-muted">{gt`5 m`}</Text>
      </View>
    </View>
  );
}

const LINE_WIDTH = 52;
const LINE_HEIGHT = 14;

/** Percent over time; NaN breaks the line, so nothing measured is not a zero. */
function HistoryLine(props: { readonly values: Float32Array }) {
  const { values } = props;
  const step = LINE_WIDTH / (values.length - 1);
  let line = "";
  let area = "";
  let start: number | null = null;
  for (let index = 0; index <= values.length; index++) {
    const value = index === values.length ? Number.NaN : values[index]!;
    if (Number.isNaN(value)) {
      if (start !== null)
        area += `L${((index - 1) * step).toFixed(1)} ${LINE_HEIGHT}L${(start * step).toFixed(1)} ${LINE_HEIGHT}z`;
      start = null;
      continue;
    }
    const y = 1 + (1 - Math.min(100, value) / 100) * (LINE_HEIGHT - 2);
    const point = `${start === null ? "M" : "L"}${(index * step).toFixed(1)} ${y.toFixed(1)}`;
    if (start === null) start = index;
    line += point;
    area += point;
  }
  return (
    <Svg width={LINE_WIDTH} height={LINE_HEIGHT} viewBox={`0 0 ${LINE_WIDTH} ${LINE_HEIGHT}`}>
      <ThemedPath d={area} colorClassName="accent-primary" fill="currentColor" opacity={0.18} />
      <ThemedPath d={line} colorClassName="accent-primary" stroke="currentColor" fill="none" />
    </Svg>
  );
}
