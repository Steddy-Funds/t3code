import type { WorkerHub } from "@t3tools/client-runtime/state/machineResources";
import type { EnvironmentId, NodePowerStatus } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { machineIndicator, machineResources } from "~/state/machineResources";

import { capableMachinesAtom } from "./capableMachines";

/**
 * The workers a machine's hub can wake and sleep, for a user who may. Null otherwise. It rides on
 * the status stream the machine's indicator already holds open.
 */
export const workerStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): NodePowerStatus | null => {
    if (get(machineIndicator.machineIndicatorAtom(environmentId)).unreachable) return null;
    if (!get(machineResources.nodePower.permissionAtom(environmentId))) return null;
    const result = get(machineResources.machine(environmentId));
    return AsyncResult.isSuccess(result) ? (result.value.nodePower ?? null) : null;
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`web-worker-status:${environmentId}`)),
);

/** Every hub with workers or an error to show, in catalog order. */
export const workerHubsAtom = Atom.make((get): ReadonlyArray<WorkerHub> =>
  get(capableMachinesAtom).flatMap(({ environmentId }) => {
    const status = get(workerStatusAtom(environmentId));
    return status !== null && ("nodes" in status || "error" in status)
      ? [{ environmentId, status }]
      : [];
  }),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-worker-hubs"));
