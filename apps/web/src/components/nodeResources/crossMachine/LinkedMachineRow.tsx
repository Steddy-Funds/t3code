import { useAtomValue } from "@effect/atom-react";
import type { MachineIndicatorView } from "@t3tools/client-runtime/state/machineFormat";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { documentVisibleAtom } from "../documentVisible";
import { VerdictCell } from "./CrossMachineRow";
import { type LinkedMachine, machineReadings } from "./crossMachineModel";
import { FleetRow } from "./FleetRow";
import { FLEET_TICK_MS } from "./fleetTick";
import { linkedMachineFrameAtom, linkedMachineStatus, linkedSnapshotAtom } from "./linkedMachines";

/**
 * A machine read through another one's link: its verdict, cores, memory and VRAM. Its processes,
 * threads and task manager stay on that machine, so the row opens nothing.
 */
export function LinkedMachineRow({ machine }: { readonly machine: LinkedMachine }) {
  const gt = useGT();
  const visible = useAtomValue(documentVisibleAtom);
  const source = linkedMachineFrameAtom(machine, visible);
  const result = useAtomValue(source);
  const frame = Option.getOrNull(AsyncResult.value(result));
  const status = linkedMachineStatus(result);
  const loading = visible && AsyncResult.isInitial(result);
  const problem = AsyncResult.isFailure(result)
    ? linkedFailureMessage(result.cause, gt`This machine can no longer be read.`)
    : frame?.type === "unavailable"
      ? frame.message
      : null;
  const view: MachineIndicatorView = {
    verdict: status?.verdict ?? "unknown",
    unreachable: problem !== null,
    lastSeen: null,
    reason: status?.reason ?? null,
  };
  const snapshotSource = linkedSnapshotAtom(source);
  const snapshot = Option.getOrNull(AsyncResult.value(useAtomValue(snapshotSource)));
  return (
    <FleetRow
      {...machineReadings(view, snapshot)}
      icon={<EnvironmentMachineIcon kind="server" className="size-4 shrink-0" />}
      name={machine.label}
      state={
        problem === null ? (
          <VerdictCell view={view} totals={status?.totals ?? null} />
        ) : (
          <Tooltip>
            <TooltipTrigger render={<span className="truncate" />}>
              <T>Unreachable</T>
            </TooltipTrigger>
            <TooltipPopup side="top">{problem}</TooltipPopup>
          </Tooltip>
        )
      }
      loading={loading}
      cores={{ source: snapshotSource, tickMs: FLEET_TICK_MS }}
      consumer={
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
      }
      burn={null}
      opens={null}
    />
  );
}

/** The server's own words when it gave any: its errors stay English. */
function linkedFailureMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}
