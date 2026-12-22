import { createSandboxFleetAtom } from "@t3tools/client-runtime/state/compute-fleet";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { allSandboxesAtom } from "~/state/compute";
import { machineIndicator } from "~/state/machineResources";

import { capableMachinesAtom } from "../capableMachines";
import { documentVisibleAtom } from "../documentVisible";

/** The table's rows below the machines. */
export const sandboxFleetAtom = createSandboxFleetAtom({
  serversAtom: capableMachinesAtom,
  unreachable: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(machineIndicator.machineIndicatorAtom(environmentId)).unreachable),
  ),
  sandboxes: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(documentVisibleAtom) ? get(allSandboxesAtom(environmentId)) : AsyncResult.initial(),
    ),
  ),
});

/** The sandbox whose dialog is open, by its row's id. */
export const openFleetSandboxAtom = Atom.make<string | null>(null).pipe(
  Atom.withLabel("web-open-fleet-sandbox"),
);
