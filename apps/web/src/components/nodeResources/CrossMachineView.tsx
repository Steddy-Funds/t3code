import { useGT } from "gt-react";
import { Link } from "@tanstack/react-router";

import { SandboxInventory } from "~/components/compute/SandboxInventory";
import { Button } from "~/components/ui/button";

import { useCapableMachines } from "./capableMachines";
import { WorkerPower } from "./WorkerPower";
import { CrossMachineList } from "./crossMachine/CrossMachineList";
import { MachineSectionMessage } from "./primitives/MachineSection";

/** Every machine that reports resources, one row each; a row opens that machine's task manager. */
export function CrossMachineView() {
  const gt = useGT();

  const machines = useCapableMachines();
  if (machines.length === 0) {
    return (
      <MachineSectionMessage
        action={
          <Button variant="outline" size="sm" render={<Link to="/settings/connections" />}>
            {gt`Connections`}
          </Button>
        }
      >
        {gt`No connected machine reports resources yet.`}
      </MachineSectionMessage>
    );
  }
  return (
    <>
      {machines.map(({ environmentId }) => (
        <WorkerPower key={environmentId} environmentId={environmentId} />
      ))}
      <CrossMachineList />
      {machines.map(({ environmentId }) => (
        <SandboxInventory key={environmentId} environmentId={environmentId} />
      ))}
    </>
  );
}
