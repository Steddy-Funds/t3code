import type { ClusterSource } from "@t3tools/client-runtime/state/machineCluster";
import { Atom } from "effect/reactivity";

import type { FleetRowProps } from "./FleetRow";

export interface FleetSandbox {
  /** What it adds to the cluster's total; its id also keys the row. */
  readonly source: ClusterSource;
  /** Keep the object while nothing in it changed: the row then stays as it is. */
  readonly row: FleetRowProps;
}

/** The table's rows below the machines. Nothing in the app fills it yet, so it is empty. */
export const fleetSandboxesAtom = Atom.make<ReadonlyArray<FleetSandbox>>([]).pipe(
  Atom.withLabel("web-fleet-sandboxes"),
);
