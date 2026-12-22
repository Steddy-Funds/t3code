import { createSandboxFleetAtom } from "@t3tools/client-runtime/state/compute-fleet";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { computeAdminAtom, computeEnvironment } from "~/state/compute";
import { machineIndicator } from "~/state/machineResources";

import { capableMachinesAtom } from "../capableMachines";
import { documentVisibleAtom } from "../documentVisible";

/** The table's rows below the machines, with what they may cost. */
export const sandboxFleetAtom = createSandboxFleetAtom({
  serversAtom: capableMachinesAtom,
  asks: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(documentVisibleAtom) && get(computeAdminAtom(environmentId))),
  ),
  unreachable: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(machineIndicator.machineIndicatorAtom(environmentId)).unreachable),
  ),
  inventory: computeEnvironment.inventory,
});

/** The sandbox whose dialog is open, by its row's id. */
export const openFleetSandboxAtom = Atom.make<string | null>(null).pipe(
  Atom.withLabel("web-open-fleet-sandbox"),
);
