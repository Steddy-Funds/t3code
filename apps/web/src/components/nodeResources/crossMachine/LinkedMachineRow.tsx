import { useAtomValue } from "@effect/atom-react";
import {
  formatGiB,
  type MachineIndicatorView,
  memoryUsedBytes,
  memoryUsedPercent,
} from "@t3tools/client-runtime/state/machineFormat";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import { documentVisibleAtom } from "../documentVisible";
import { CrossMachineCores } from "./CrossMachineCores";
import { CROSS_MACHINE_GRID, Empty, PoolCell, VerdictCell, VramCell } from "./CrossMachineRow";
import type { LinkedMachine } from "./crossMachineModel";
import {
  linkedMachineFrameAtom,
  linkedMachineStatus,
  linkedSnapshotAtom,
  linkedTickMs,
} from "./linkedMachines";

/**
 * A machine read through another one's link: its verdict, cores, memory and VRAM. Its processes,
 * threads and task manager stay on that machine, so the row opens nothing.
 */
export function LinkedMachineRow({
  machine,
  tickMs,
}: {
  readonly machine: LinkedMachine;
  readonly tickMs: number;
}) {
  const gt = useGT();
  const visible = useAtomValue(documentVisibleAtom);
  const source = linkedMachineFrameAtom(machine, tickMs, visible);
  const result = useAtomValue(source);
  const frame = Option.getOrNull(AsyncResult.value(result));
  const status = linkedMachineStatus(result);
  const problem = AsyncResult.isFailure(result)
    ? linkedFailureMessage(result.cause, gt("This machine can no longer be read."))
    : frame?.type === "unavailable"
      ? frame.message
      : null;
  const view: MachineIndicatorView = {
    verdict: status?.verdict ?? "unknown",
    unreachable: problem !== null,
    lastSeen: null,
    reason: status?.reason ?? null,
  };
  const totals = problem === null ? (status?.totals ?? null) : null;
  const rule = problem === null ? (view.reason?.rule ?? null) : null;
  const stressed = problem === null && view.verdict === "stressed";
  const stale = problem !== null || view.verdict === "unknown";
  const snapshot = Option.getOrNull(AsyncResult.value(useAtomValue(linkedSnapshotAtom(source))));
  return (
    <li
      data-stressed={stressed || undefined}
      className={cn(
        CROSS_MACHINE_GRID,
        "px-3 py-1.5 text-xs data-stressed:bg-linear-to-r data-stressed:from-(--machine-stress)/10 data-stressed:to-transparent data-stressed:to-60%",
        stale && "text-muted-foreground",
      )}
    >
      <EnvironmentMachineIcon kind="server" className="size-4 shrink-0" />
      <span className="truncate font-medium">{machine.label}</span>
      {problem === null ? (
        <VerdictCell view={view} totals={totals} />
      ) : (
        <Tooltip>
          <TooltipTrigger render={<span className="truncate" />}>
            <T>Unreachable</T>
          </TooltipTrigger>
          <TooltipPopup side="top">{problem}</TooltipPopup>
        </Tooltip>
      )}
      <div className={cn(stale && "opacity-50")}>
        <CrossMachineCores source={linkedSnapshotAtom(source)} tickMs={linkedTickMs(tickMs)} />
      </div>
      {totals ? (
        <PoolCell
          percent={memoryUsedPercent(totals)}
          tripped={rule === "memory" || rule === "memoryPressure"}
          text={`${formatGiB(memoryUsedBytes(totals))}/${formatGiB(totals.memoryTotalBytes)} G`}
        />
      ) : (
        <Empty />
      )}
      <VramCell snapshot={problem === null ? snapshot : null} tripped={rule === "gpuVram"} />
      <Tooltip>
        <TooltipTrigger render={<span className="truncate text-muted-foreground" />}>
          <T>
            via <Var>{machine.viaLabel}</Var>
          </T>
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>
            Read through <Var>{machine.viaLabel}</Var>'s link. Its processes and threads stay on{" "}
            <Var>{machine.label}</Var>.
          </T>
        </TooltipPopup>
      </Tooltip>
      <Empty />
    </li>
  );
}

/** The server's own words when it gave any: its errors stay English. */
function linkedFailureMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}
