import { fleetSandboxSources } from "@t3tools/client-runtime/state/compute-fleet";
import {
  type Cluster,
  foldCluster,
  machineSource,
  sleepingWorkers,
} from "@t3tools/client-runtime/state/machineCluster";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { machineIndicator } from "~/state/machineResources";

import { documentVisibleAtom } from "../documentVisible";
import { workerHubsAtom } from "../workerHubs";
import { crossMachineSnapshotAtom } from "./CrossMachineRow";
import { orderedMachinesAtom } from "./fleetOrder";
import { sandboxFleetAtom } from "./fleetSandboxes";
import { linkedMachineFrameAtom, linkedSnapshotAtom } from "./linkedMachines";

/** CPU and memory over the whole page, in the table's order, from the streams its rows hold open. */
export const fleetClusterAtom = Atom.make((get): Cluster => {
  const visible = get(documentVisibleAtom);
  const listed = get(orderedMachinesAtom).map((machine) => ({
    ...machine,
    id: machine.environmentId,
  }));
  return foldCluster(Option.getOrNull(get.self<Cluster>()), [
    ...listed.map((machine) =>
      machineSource(
        machine,
        machine.unreachable,
        machine.linked === null
          ? get(
              crossMachineSnapshotAtom(
                machine.environmentId,
                get(machineIndicator.machineIndicatorAtom(machine.environmentId)),
                visible,
              ),
            )
          : get(linkedSnapshotAtom(linkedMachineFrameAtom(machine.linked, visible))),
      ),
    ),
    ...fleetSandboxSources(get(sandboxFleetAtom)),
    ...sleepingWorkers(
      get(workerHubsAtom).map((hub) => hub.status),
      listed,
    ),
  ]);
}).pipe(Atom.withLabel("web-fleet-cluster"));
