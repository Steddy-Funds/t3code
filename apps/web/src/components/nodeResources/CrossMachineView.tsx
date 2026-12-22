import { useGT } from "gt-react";
import { Link } from "@tanstack/react-router";
import { ServerIcon } from "lucide-react";

import { SandboxInventory } from "~/components/compute/SandboxInventory";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";

import { useCapableMachines } from "./capableMachines";
import { ClusterTotal } from "./crossMachine/ClusterTotal";
import { CrossMachineList } from "./crossMachine/CrossMachineList";

/** CPU and memory over all of them, then every machine that reports resources and the sandboxes. */
export function CrossMachineView() {
  const gt = useGT();

  const machines = useCapableMachines();
  if (machines.length === 0) {
    return (
      <div className="flex rounded-xl border bg-card">
        <Empty size="compact">
          <EmptyMedia>
            <ServerIcon className="size-7 text-muted-foreground" aria-hidden />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{gt`No connected machine reports resources yet.`}</EmptyTitle>
            <EmptyDescription>
              {gt`Connect a machine, or update T3 Code on one, to see its CPU, memory and processes here.`}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" render={<Link to="/settings/connections" />}>
              {gt`Connections`}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  }
  return (
    <>
      <ClusterTotal />
      <CrossMachineList />
      <Sandboxes />
    </>
  );
}

/** Each machine with sandboxes on reports its own, so there is a card per machine that has some. */
function Sandboxes() {
  return useCapableMachines().map(({ environmentId }) => (
    <SandboxInventory key={environmentId} environmentId={environmentId} />
  ));
}
