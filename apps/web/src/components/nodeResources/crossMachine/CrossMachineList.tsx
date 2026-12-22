import { type Msg, msg, part, plural, useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { fleetBudgetLabel, fleetErrorLabel } from "@t3tools/client-runtime/state/compute-fleet";
import { Fragment, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";

import { FleetSection } from "../primitives/FleetSection";
import { CrossMachineRow, type TopConsumerBy } from "./CrossMachineRow";
import { LinkedMachineRow } from "./LinkedMachineRow";
import { CROSS_MACHINE_GROUPS, type CrossMachineGroup } from "./crossMachineModel";
import { FLEET_ROW_GRID } from "./FleetRow";
import { orderedMachinesAtom } from "./fleetOrder";
import { sandboxFleetAtom } from "./fleetSandboxes";
import { SandboxRow } from "./SandboxRow";

const TOP_BY = [
  { value: "thread", label: msg("Thread") },
  { value: "bucket", label: msg("Bucket") },
  { value: "process", label: msg("Process") },
] as const satisfies ReadonlyArray<{ value: TopConsumerBy; label: string | Msg }>;

const GROUP_LABELS: Record<CrossMachineGroup, string | Msg> = {
  stressed: msg("Needs attention"),
  lastSeenStressed: msg("Unreachable · last seen stressed"),
  byLoad: msg("Active by load"),
  unknown: msg({ context: "machines whose state is not known" })`Unknown`,
};

/**
 * How many machines need a look, for the page header. A zero shows nothing. A narrow header keeps
 * its room for the buttons: the table's groups and the cluster's line carry the same counts.
 */
export function CrossMachineCounts() {
  const gt = useGT();
  const machines = useAtomValue(orderedMachinesAtom);
  const stressed = machines.filter((machine) => machine.group === "stressed").length;
  const unreachable = machines.filter((machine) => machine.unreachable).length;
  const unknown = machines.filter(
    (machine) => machine.group === "unknown" && !machine.unreachable,
  ).length;
  return (
    <>
      {stressed > 0 ? (
        <Badge variant="error" className="max-[30rem]:hidden">{gt`${{ stressed }} stressed`}</Badge>
      ) : null}
      {unreachable > 0 ? (
        <Badge
          variant="outline"
          className="max-md:hidden"
        >{gt`${{ unreachable }} unreachable`}</Badge>
      ) : null}
      {unknown > 0 ? (
        <Badge variant="outline" className="max-md:hidden">{gt`${{ unknown }} unknown`}</Badge>
      ) : null}
    </>
  );
}

/** Every machine that reports resources, one row each, worst first, then the sandboxes. */
export function CrossMachineList() {
  const gt = useGT();
  const m = useMessages();

  const [topBy, setTopBy] = useState<TopConsumerBy>("thread");
  const machines = useAtomValue(orderedMachinesAtom);
  const { sandboxes, budgets, errors } = useAtomValue(sandboxFleetAtom);
  const count = machines.length;
  const boxes = sandboxes.length;
  return (
    <FleetSection
      title={boxes === 0 ? gt`Machines` : gt`Machines & sandboxes`}
      detail={
        <span className="text-xs text-muted-foreground tabular-nums">
          {gt`${plural({ count }, { one: part`${{ count }} host`, other: part`${{ count }} hosts` })}`}
          {boxes === 0
            ? null
            : ` · ${gt`${plural({ boxes }, { one: part`${{ boxes }} sandbox`, other: part`${{ boxes }} sandboxes` })}`}`}
        </span>
      }
      actions={
        <span className="flex items-center gap-2">
          {gt`Top by`}
          <ToggleGroup
            aria-label={gt`Top consumer by`}
            variant="segmented"
            value={[topBy]}
            onValueChange={(next) => {
              const option = TOP_BY.find((value) => value.value === next[0]);
              if (option !== undefined) setTopBy(option.value);
            }}
          >
            {TOP_BY.map((option) => (
              <ToggleGroupItem key={option.value} value={option.value}>
                {m(option.label)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </span>
      }
    >
      <ul className="flex flex-col pb-1">
        <li
          aria-hidden
          className={cn(
            FLEET_ROW_GRID,
            "hidden border-b px-3.5 py-1.5 text-2xs font-medium text-muted-foreground @4xl/fleet:grid",
          )}
        >
          <span />
          <span>{gt`Machine`}</span>
          <span>{gt`Status · Load`}</span>
          <span>{gt`Cores · 5 m`}</span>
          <span>{gt`Memory`}</span>
          <span>{gt`Top consumer`}</span>
          <span className="text-end">{gt`Burn · Agents`}</span>
        </li>
        {CROSS_MACHINE_GROUPS.map((group) => {
          const members = machines.filter((machine) => machine.group === group);
          if (members.length === 0) return null;
          return (
            <Fragment key={group}>
              <li className="px-3.5 pt-3 pb-1 text-2xs font-semibold text-muted-foreground">
                {m(GROUP_LABELS[group])} · {members.length}
              </li>
              {members.map((machine) =>
                machine.linked === null ? (
                  <CrossMachineRow
                    key={machine.environmentId}
                    environmentId={machine.environmentId}
                    label={machine.label}
                    topBy={topBy}
                  />
                ) : (
                  <LinkedMachineRow key={machine.environmentId} machine={machine.linked} />
                ),
              )}
            </Fragment>
          );
        })}
        {boxes === 0 ? null : (
          <li className="mt-1 flex flex-wrap items-baseline justify-between gap-x-3 border-t px-3.5 pt-3 pb-1 text-2xs font-semibold text-muted-foreground">
            <span>
              {gt`Sandboxes`} · {boxes}
            </span>
            {budgets.map(({ label, budget }) => (
              <span key={label} className="font-normal tabular-nums">
                {budgets.length > 1 ? `${label}: ` : null}
                {fleetBudgetLabel(budget, m)}
              </span>
            ))}
          </li>
        )}
        {sandboxes.map((sandbox) => (
          <SandboxRow key={sandbox.source.id} sandbox={sandbox} />
        ))}
        {errors.map(({ label, error }) => (
          <li key={label} role="alert" className="px-3.5 py-2 text-xs text-destructive">
            {label} · {fleetErrorLabel(error, m)}
          </li>
        ))}
      </ul>
    </FleetSection>
  );
}
