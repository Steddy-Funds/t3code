import { useAtomValue } from "@effect/atom-react";
import {
  formatAge,
  formatMachineReason,
  type MachineIndicatorView,
  memoryUsedBytes,
  memoryUsedPercent,
} from "@t3tools/client-runtime/state/machineFormat";
import type { MachineProcessTable } from "@t3tools/client-runtime/state/machineProcessFrames";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { useQuietThreadShellSelector } from "../../state/entities";
import { machineIndicator } from "../../state/machineResources";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentBurnRate } from "../../state/tokenBurnRates";
import { EnvironmentMachineSymbol } from "../EnvironmentMachineSymbol";
import { AppText as Text } from "../ui/AppText";
import { ClusterTotal } from "./ClusterTotal";
import { FleetCard, UNMEASURED } from "./FleetCard";
import {
  loadPerCore,
  MACHINE_GROUPS,
  type MachineGroup,
  topConsumer,
  vramTotal,
} from "./machineSheetModel";
import {
  fleetSandboxesAtom,
  machineSampleAtom,
  machineThreadsAtom,
  machineTopProcessesAtom,
  orderedMachinesAtom,
  type OrderedMachine,
} from "./machineSheetState";
import { WorkersButton } from "./WorkersButton";

const NO_PROCESSES: Atom.Atom<AsyncResult.AsyncResult<MachineProcessTable, unknown>> = Atom.make(
  AsyncResult.initial(),
);

/** The cluster's total, every machine that reports resources, worst first, then the sandboxes. */
export function AllMachines(props: { readonly onSelect: (machine: OrderedMachine) => void }) {
  const gt = useGT();
  const machines = useAtomValue(orderedMachinesAtom);
  const sandboxes = useAtomValue(fleetSandboxesAtom);
  const groupLabels: Record<MachineGroup, (count: number) => string> = {
    stressed: (count) => gt`Stressed · ${{ count }}`,
    lastSeenStressed: (count) => gt`Unreachable · last seen stressed · ${{ count }}`,
    byLoad: (count) => gt`By load · ${{ count }}`,
    unknown: (count) => gt({ context: "machines without a reading" })`Unknown · ${{ count }}`,
  };
  const count = sandboxes.length;
  return (
    <>
      <WorkersButton />
      <ClusterTotal onSelect={props.onSelect} />
      {MACHINE_GROUPS.map((group) => {
        const members = machines.filter((machine) => machine.group === group);
        if (members.length === 0) return null;
        return (
          <View key={group} className="gap-2">
            <Text
              className={cn(
                "px-1 text-xs font-t3-bold",
                group === "stressed" ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {groupLabels[group](members.length)}
            </Text>
            {members.map((machine) => (
              <MachineSummary
                key={machine.environmentId}
                machine={machine}
                onPress={() => props.onSelect(machine)}
              />
            ))}
          </View>
        );
      })}
      {count === 0 ? null : (
        <View className="gap-2 border-t border-border pt-3">
          <Text className="px-1 text-xs font-t3-bold text-foreground-muted">
            {gt`Sandboxes · ${{ count }}`}
          </Text>
          {sandboxes.map(({ source, card }) => (
            <FleetCard key={source.id} {...card} />
          ))}
        </View>
      )}
    </>
  );
}

const GIB = 1024 ** 3;
const poolText = (usedBytes: number, totalBytes: number) =>
  `${Math.round(usedBytes / GIB)}/${Math.round(totalBytes / GIB)} G`;

function MachineSummary(props: { readonly machine: OrderedMachine; readonly onPress: () => void }) {
  const { environmentId, label } = props.machine;
  const view = useAtomValue(machineIndicator.machineIndicatorAtom(environmentId));
  const kind = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    resolveEnvironmentMachineKind,
  );
  const threads = useAtomValue(machineThreadsAtom(environmentId)).filter(
    (thread) => thread.state !== "paused",
  ).length;
  const sample = Option.getOrNull(
    AsyncResult.value(useAtomValue(machineSampleAtom(environmentId, view.unreachable))),
  );
  const totals = sample?.totals ?? null;
  const stressed = !view.unreachable && view.verdict === "stressed";
  return (
    <FleetCard
      icon={
        <EnvironmentMachineSymbol
          environmentId={environmentId}
          kind={kind}
          size={16}
          tintColorClassName="accent-foreground-muted"
        />
      }
      name={label}
      state={useMachineState(view, loadPerCore(totals))}
      tone={stressed ? "stressed" : view.unreachable || view.verdict === "unknown" ? "stale" : "ok"}
      cpu={
        totals === null || totals.cpuUtilization === null
          ? null
          : { percent: totals.cpuUtilization * 100 }
      }
      memory={
        totals === null
          ? null
          : {
              percent: memoryUsedPercent(totals),
              text: poolText(memoryUsedBytes(totals), totals.memoryTotalBytes),
            }
      }
      detail={
        <TopConsumerLine
          environmentId={environmentId}
          unreachable={view.unreachable}
          vram={vramTotal(sample?.sample?.gpus)}
        />
      }
      burnRate={useEnvironmentBurnRate(environmentId)}
      threads={threads}
      onPress={props.onPress}
    />
  );
}

/** What put the machine in its group: its stress reason, when it was seen, or its load. */
function useMachineState(view: MachineIndicatorView, load: number | null): string | null {
  const gt = useGT();
  if (view.unreachable)
    return view.lastSeen
      ? gt`Seen ${{ age: formatAge(view.lastSeen.ageMs) }} ago`
      : gt`Unreachable`;
  if (view.verdict === "stressed") return view.reason && formatMachineReason(view.reason);
  if (view.verdict !== "ok") return gt`No sample yet`;
  return load === null ? null : gt`load ${{ load: load.toFixed(1) }}/core`;
}

function TopConsumerLine(props: {
  readonly environmentId: EnvironmentId;
  readonly unreachable: boolean;
  readonly vram: ReturnType<typeof vramTotal>;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthDiagnosticsReadScope);
  const table = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        canRead && !props.unreachable ? machineTopProcessesAtom(props.environmentId) : NO_PROCESSES,
      ),
    ),
  );
  const top = table === null ? null : topConsumer(table.rows);
  const threadId = top?.type === "thread" ? top.threadId : null;
  const title = useQuietThreadShellSelector(
    threadId === null ? null : { environmentId: props.environmentId, threadId },
    selectTitle,
  );
  const name = top?.type === "process" ? top.name : (title ?? threadId);
  const vram = props.vram && poolText(props.vram.usedBytes, props.vram.totalBytes);
  return (
    <View className="flex-row">
      <Text
        accessibilityLabel={`${gt`Top consumer:`} ${top === null ? UNMEASURED : `${name} ${top.percent}`}`}
        className="min-w-0 shrink text-xs text-foreground-muted"
        numberOfLines={1}
      >
        {top === null ? UNMEASURED : name}
      </Text>
      {top === null ? null : (
        <Text accessible={false} className="text-xs text-foreground-muted">
          {` · ${top.percent}`}
        </Text>
      )}
      {vram ? (
        <Text className="text-xs text-foreground-muted">{` · ${gt`VRAM ${{ vram }}`}`}</Text>
      ) : null}
    </View>
  );
}

const selectTitle = (shell: { readonly title: string } | null) => shell?.title ?? null;
