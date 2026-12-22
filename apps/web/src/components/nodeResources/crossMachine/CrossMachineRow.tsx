import { useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  formatPercent,
  type MachineIndicatorView,
  machineVerdictText,
  topProcessesByName,
} from "@t3tools/client-runtime/state/machineFormat";
import type { MachineProcessTable } from "@t3tools/client-runtime/state/machineProcessFrames";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  MachineBucketId,
  type MachineStatusSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useEnvironmentMachines } from "~/state/environments";
import { machineIndicator, machineResources } from "~/state/machineResources";
import { useEnvironmentScope } from "~/state/session";
import { useEnvironmentBurnRate } from "~/state/tokenBurnRates";

import { BurnRateValue } from "../../sidebar/SidebarBurnRate";
import { documentVisibleAtom } from "../documentVisible";
import { ownerNamesAtom } from "../ownership/ownerNames";
import { ownerBucketId, ownerThreadId } from "../ownership/processOwners";
import { OwnerChip } from "../primitives/OwnerChip";
import { ownerLabel } from "../primitives/OwnerLabel";
import { runningThreadCountAtom } from "../runningThreads";
import { CORE_HISTORY_MS } from "./CrossMachineCores";
import { loadPerCore, machineReadings, topOwnerShare } from "./crossMachineModel";
import { FleetRow } from "./FleetRow";
import { FLEET_TICK_MS } from "./fleetTick";

type SnapshotResult = AsyncResult.AsyncResult<MachineStatusSnapshot, unknown>;
type ProcessesResult = AsyncResult.AsyncResult<MachineProcessTable, unknown>;

const NO_SNAPSHOT: Atom.Atom<SnapshotResult> = Atom.make(AsyncResult.initial());
const NO_PROCESSES: Atom.Atom<ProcessesResult> = Atom.make(AsyncResult.initial());
const TOP_PROCESSES = 3;
// Owner sums are over the busiest rows only (shown as "≥"); ten keeps the stream small.
const TOP_OWNER_ROWS = 10;

/** What the "Top consumer" column sums by; owner modes fall back to processes on older servers. */
export type TopConsumerBy = "thread" | "bucket" | "process";

/** Shared by the row and the view's ordering, so both read one stream per machine. */
export function crossMachineSnapshotAtom(
  environmentId: EnvironmentId,
  view: Pick<MachineIndicatorView, "unreachable">,
  visible: boolean,
): Atom.Atom<SnapshotResult> {
  // An unreachable machine is never subscribed, as the indicator never opens a dead link.
  return view.unreachable || !visible
    ? NO_SNAPSHOT
    : machineResources.machine(environmentId, {
        intervalMs: FLEET_TICK_MS,
        historyMs: CORE_HISTORY_MS,
      });
}

/** One machine: verdict, the core grid, memory and VRAM pools, top consumer, burn and agents. */
export function CrossMachineRow({
  environmentId,
  label,
  topBy,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly topBy: TopConsumerBy;
}) {
  const view = useAtomValue(machineIndicator.machineIndicatorAtom(environmentId));
  const kind = useEnvironmentMachines().get(environmentId) ?? "server";
  const visible = useAtomValue(documentVisibleAtom);
  const source = crossMachineSnapshotAtom(environmentId, view, visible);
  const result = useAtomValue(source);
  const snapshot = Option.getOrNull(AsyncResult.value(result));
  const loading = !view.unreachable && visible && AsyncResult.isInitial(result);
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const processes = useAtomValue(
    canReadDiagnostics && !view.unreachable && visible
      ? machineResources.machineProcesses(environmentId, {
          intervalMs: FLEET_TICK_MS,
          top: topBy === "process" ? TOP_PROCESSES : TOP_OWNER_ROWS,
        })
      : NO_PROCESSES,
  );
  const threads = useAtomValue(runningThreadCountAtom(environmentId));
  return (
    <FleetRow
      {...machineReadings(view, snapshot)}
      icon={
        <EnvironmentMachineIcon
          kind={kind}
          environmentId={environmentId}
          className="size-4 shrink-0"
        />
      }
      name={label}
      state={<VerdictCell view={view} totals={snapshot?.totals ?? null} />}
      loading={loading}
      cores={{ source, tickMs: FLEET_TICK_MS }}
      consumer={
        view.unreachable ? null : (
          <TopConsumerCell
            environmentId={environmentId}
            processes={processes}
            canRead={canReadDiagnostics}
            topBy={topBy}
          />
        )
      }
      burn={
        view.unreachable ? null : (
          <>
            <MachineBurnRate environmentId={environmentId} />
            {threads}
          </>
        )
      }
      opens={environmentId}
    />
  );
}

function MachineBurnRate({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const tokensPerMinute = useEnvironmentBurnRate(environmentId);
  return tokensPerMinute > 0 ? <BurnRateValue tokensPerMinute={tokensPerMinute} /> : null;
}

export function VerdictCell({
  view,
  totals,
}: {
  readonly view: MachineIndicatorView;
  readonly totals: MachineStatusSnapshot["totals"];
}) {
  const gt = useGT();
  const text = machineVerdictText(view, useMessages());
  if (text !== null) {
    const stressed = !view.unreachable && view.verdict === "stressed";
    return <span className={cn("line-clamp-2", stressed && "text-error-foreground")}>{text}</span>;
  }
  // Ok: the number the order is by, and nothing else.
  const load = loadPerCore(totals);
  if (load === null) return null;
  return (
    <span className="truncate text-muted-foreground tabular-nums">
      {gt`load ${{ load: load.toFixed(1) }}/core`}
    </span>
  );
}

function TopConsumerCell({
  environmentId,
  processes,
  canRead,
  topBy,
}: {
  readonly environmentId: EnvironmentId;
  readonly processes: ProcessesResult;
  readonly canRead: boolean;
  readonly topBy: TopConsumerBy;
}) {
  const gt = useGT();
  const m = useMessages();

  const names = useAtomValue(ownerNamesAtom(environmentId));
  if (!canRead)
    return <span className="truncate text-muted-foreground">{gt`No diagnostics access`}</span>;
  const table = Option.getOrNull(AsyncResult.value(processes));
  if (table === null) {
    return AsyncResult.isFailure(processes) ? (
      <span className="truncate text-muted-foreground">{gt`Process list unavailable`}</span>
    ) : null;
  }
  // The T3 subtree always holds the server itself, so an empty table means no monitor.
  if (table.rows.length === 0) {
    return <span className="truncate text-muted-foreground">{gt`Needs the resource monitor`}</span>;
  }
  if (topBy !== "process") {
    const share = topOwnerShare(table.rows, (row) =>
      topBy === "thread" ? ownerThreadId(row.owner) : ownerBucketId(row.owner),
    );
    if (share !== null) {
      const owner =
        topBy === "thread"
          ? ({ type: "thread", threadId: ThreadId.make(share.key) } as const)
          : ({ type: "bucket", bucketId: MachineBucketId.make(share.key) } as const);
      return (
        <span className="flex min-w-0 items-baseline gap-1.5">
          <OwnerChip label={ownerLabel(owner, names, m)} />
          <Tooltip>
            <TooltipTrigger render={<span className="shrink-0 font-mono text-2xs tabular-nums" />}>
              <bdi dir="ltr">{share.text}</bdi>
            </TooltipTrigger>
            <TooltipPopup side="top">
              {gt`At least this much, from the ${{ count: TOP_OWNER_ROWS }} busiest processes`}
            </TooltipPopup>
          </Tooltip>
        </span>
      );
    }
  }
  const top = topProcessesByName(table.rows, "cpu", 1)[0];
  if (top === undefined) return null;
  const name = top.count > 1 ? `${top.name} ×${top.count}` : top.name;
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className="min-w-0 truncate">{name}</span>
      <span className="shrink-0 font-mono text-2xs tabular-nums">{formatPercent(top.value)}</span>
    </span>
  );
}
