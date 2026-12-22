import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxHeld,
  fleetSandboxLabel,
  fleetSandboxUse,
} from "@t3tools/client-runtime/state/compute-fleet";
import type { MachineTotalsSummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { BoxIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useSandboxHostName } from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useThreadsBurnRate } from "~/state/tokenBurnRates";
import { formatUpcomingTimestamp } from "~/timestampFormat";

import { BurnRateValue } from "../../sidebar/SidebarBurnRate";
import { documentVisibleAtom } from "../documentVisible";
import { runningThreadsAtom } from "../runningThreads";
import { crossMachineSnapshotAtom } from "./CrossMachineRow";
import { type BytePool, FleetRow } from "./FleetRow";
import { openFleetSandboxAtom } from "./fleetSandboxes";
import { orderedMachinesAtom } from "./fleetOrder";
import { FLEET_TICK_MS } from "./fleetTick";
import { linkedMachineFrameAtom, linkedSnapshotAtom } from "./linkedMachines";

const NO_HOST = Atom.make(AsyncResult.initial<never, never>());

const memoryPool = (
  totals: Pick<MachineTotalsSummary, "memoryTotalBytes" | "memoryAvailableBytes"> | null,
): BytePool | null =>
  totals && {
    usedBytes: totals.memoryTotalBytes - totals.memoryAvailableBytes,
    totalBytes: totals.memoryTotalBytes,
    tripped: false,
  };

/** Writes a moment ahead the way this client's settings do. */
export function useUpcomingTime() {
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  return (atMs: number) =>
    formatUpcomingTimestamp(new Date(atMs).toISOString(), format, undefined, undefined, m);
}

/** One on a listed machine's own hardware draws that machine's cores and memory, live. */
export function SandboxRow({ sandbox }: { readonly sandbox: FleetSandbox }) {
  const m = useMessages();
  const time = useUpcomingTime();
  const open = useAtomSet(openFleetSandboxAtom);
  const { target, source, environmentId, threadIds, state } = sandbox;
  const hostName = useSandboxHostName(environmentId)(target.environmentId);
  const visible = useAtomValue(documentVisibleAtom);
  const host = useAtomValue(orderedMachinesAtom).find(
    (machine) => machine.environmentId === source.sharesHostId,
  );
  const hostSource =
    host === undefined
      ? NO_HOST
      : host.linked === null
        ? crossMachineSnapshotAtom(host.environmentId, host, visible)
        : linkedSnapshotAtom(linkedMachineFrameAtom(host.linked, visible));
  const hostTotals = Option.getOrNull(AsyncResult.value(useAtomValue(hostSource)))?.totals ?? null;
  const live = state !== "silent" && state !== "ended";
  const totals = live ? (host === undefined ? (source.reading?.totals ?? null) : hostTotals) : null;
  const running = useAtomValue(runningThreadsAtom(environmentId)).filter(
    ({ id, loadPaused }) => !loadPaused && threadIds.includes(id),
  ).length;
  const burn = useThreadsBurnRate(environmentId, threadIds);
  const [threadId] = threadIds;
  const thread = useThreadShell(threadId ? { environmentId, threadId } : null);
  const held = fleetSandboxHeld(sandbox, time, m);
  return (
    <FleetRow
      icon={<BoxIcon aria-hidden className="size-4 shrink-0" />}
      name={source.label}
      kind={computeProviderName(target.provider, m)}
      state={
        <span className="flex min-w-0 flex-col">
          <span
            className={cn(
              "line-clamp-2",
              !live && target.status !== "stopping" && "text-warning-foreground",
            )}
          >
            {fleetSandboxLabel(sandbox, hostName, m)}
          </span>
          {held === null ? null : (
            <span className="truncate text-2xs text-muted-foreground tabular-nums">{held}</span>
          )}
        </span>
      }
      tone={live ? "ok" : "stale"}
      loading={false}
      cores={
        !live
          ? null
          : host !== undefined
            ? { source: hostSource, tickMs: FLEET_TICK_MS }
            : totals && {
                used: (totals.cpuUtilization ?? 0) * totals.cpuCount,
                total: totals.cpuCount,
              }
      }
      memory={memoryPool(totals)}
      vram={null}
      consumer={
        <span dir="auto" className="line-clamp-2 text-muted-foreground tabular-nums">
          {fleetSandboxUse(sandbox, m, thread?.title)}
        </span>
      }
      burn={
        live ? (
          <>
            {burn > 0 ? <BurnRateValue tokensPerMinute={burn} /> : null}
            {running}
          </>
        ) : null
      }
      opens={() => open(source.id)}
    />
  );
}
