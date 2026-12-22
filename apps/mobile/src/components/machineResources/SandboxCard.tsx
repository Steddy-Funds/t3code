import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxHeld,
  fleetSandboxLabel,
  fleetSandboxUse,
} from "@t3tools/client-runtime/state/compute-fleet";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react-native";

import { useSandboxHostName } from "../../state/compute";
import { useThreadShell } from "../../state/entities";
import { machineIndicator } from "../../state/machineResources";
import { useThreadsBurnRate } from "../../state/tokenBurnRates";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text } from "../ui/AppText";
import { FleetCard } from "./FleetCard";
import { poolText } from "./machineSheetModel";
import {
  capableMachinesAtom,
  machineSampleAtom,
  machineThreadsAtom,
  openFleetSandboxAtom,
} from "./machineSheetState";

/** A moment ahead: its time, and its day where that is not today. */
export const upcomingTime = (atMs: number) => {
  const at = new Date(atMs);
  const today = at.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(undefined, {
    ...(today ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
};

/** The cores and memory of the machine a sandbox shares, where this app reads that machine. */
function useHostTotals(host: EnvironmentId) {
  const { unreachable } = useAtomValue(machineIndicator.machineIndicatorAtom(host));
  const result = useAtomValue(machineSampleAtom(host, unreachable));
  return Option.getOrNull(AsyncResult.value(result))?.totals ?? null;
}

export function SandboxCard({ sandbox }: { readonly sandbox: FleetSandbox }) {
  const { sharesHostId } = sandbox.source;
  const listed = useAtomValue(capableMachinesAtom).some(
    ({ environmentId }) => environmentId === sharesHostId,
  );
  return listed ? <OnListedHost sandbox={sandbox} /> : <Card sandbox={sandbox} totals={null} />;
}

function OnListedHost({ sandbox }: { readonly sandbox: FleetSandbox }) {
  return <Card sandbox={sandbox} totals={useHostTotals(sandbox.target.environmentId)} />;
}

/** `totals`: the host's own, for a sandbox without cores and memory of its own. */
function Card({
  sandbox,
  totals: hostTotals,
}: {
  readonly sandbox: FleetSandbox;
  readonly totals: ReturnType<typeof useHostTotals>;
}) {
  const m = useMessages();
  const open = useAtomSet(openFleetSandboxAtom);
  const { target, source, environmentId, threadIds, state } = sandbox;
  const host = useSandboxHostName(environmentId, target.environmentId);
  const live = state !== "silent" && state !== "ended";
  const totals = live ? (hostTotals ?? source.reading?.totals ?? null) : null;
  const threads = useAtomValue(machineThreadsAtom(environmentId)).filter(
    (thread) => thread.state !== "paused" && threadIds.includes(thread.id),
  ).length;
  const [threadId] = threadIds;
  const thread = useThreadShell(threadId ? { environmentId, threadId } : null);
  const held = fleetSandboxHeld(sandbox, upcomingTime, m);
  const usedBytes = totals && totals.memoryTotalBytes - totals.memoryAvailableBytes;
  return (
    <FleetCard
      icon={
        <SymbolView
          name="cube"
          size={16}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      }
      name={source.label}
      kind={computeProviderName(target.provider, m)}
      state={fleetSandboxLabel(sandbox, host, m)}
      tone={live ? "ok" : "stale"}
      cpu={
        totals === null || totals.cpuUtilization === null
          ? null
          : { percent: totals.cpuUtilization * 100 }
      }
      memory={
        totals === null || usedBytes === null
          ? null
          : {
              percent: (usedBytes / totals.memoryTotalBytes) * 100,
              text: poolText(usedBytes, totals.memoryTotalBytes),
            }
      }
      detail={
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {[fleetSandboxUse(sandbox, m, thread?.title), ...(held === null ? [] : [held])].join(
            " · ",
          )}
        </Text>
      }
      burnRate={useThreadsBurnRate(environmentId, threadIds)}
      threads={threads}
      onPress={() => open(source.id)}
    />
  );
}
