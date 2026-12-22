import {
  createSandboxFleetAtom,
  fleetSandboxSources,
} from "@t3tools/client-runtime/state/compute-fleet";
import {
  type Cluster,
  CLUSTER_HISTORY_MS,
  foldCluster,
  machineSource,
  sleepingWorkers,
} from "@t3tools/client-runtime/state/machineCluster";
import type { WorkerHub } from "@t3tools/client-runtime/state/machineResources";
import type {
  EnvironmentId,
  MachineStatusSnapshot,
  NodePowerStatus,
  ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { computeAdminAtom, computeEnvironment } from "../../state/compute";
import { machineIndicator, machineResources } from "../../state/machineResources";
import { environmentIdentitiesAtom } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import {
  loadPerCore,
  type MachineGroup,
  type MachineThread,
  machineGroup,
  machineThreads,
  orderMachines,
} from "./machineSheetModel";

const ALL_MACHINES_SAMPLE_MS = 5000;
// Enough rows to name the busiest thread while keeping the stream small.
const TOP_CONSUMER_ROWS = 10;

export const machineThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<MachineThread> =>
    machineThreads(get(environmentThreadShells.environmentThreadsAtom(environmentId))),
  ).pipe(
    Atom.withEquality(Equal.equals),
    Atom.withLabel(`mobile-machine-threads:${environmentId}`),
  ),
);

export const machineThreadTitlesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ReadonlyMap<ThreadId, string> =>
      new Map(
        get(environmentThreadShells.environmentThreadsAtom(environmentId)).map((thread) => [
          thread.id,
          thread.title,
        ]),
      ),
  ).pipe(
    Atom.withEquality(Equal.equals),
    Atom.withLabel(`mobile-machine-thread-titles:${environmentId}`),
  ),
);

/** Machines that report resources, in catalog order. */
export const capableMachinesAtom = Atom.make((get) =>
  get(environmentIdentitiesAtom).filter((identity) =>
    get(machineIndicator.machineCapableAtom(identity.environmentId)),
  ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-capable-machines"));

export interface MachineCounts {
  readonly stressed: number;
  readonly unreachable: number;
}

export const machineCountsAtom = Atom.make((get): MachineCounts => {
  const views = get(capableMachinesAtom).map((machine) =>
    get(machineIndicator.machineIndicatorAtom(machine.environmentId)),
  );
  return {
    stressed: views.filter((view) => !view.unreachable && view.verdict === "stressed").length,
    unreachable: views.filter((view) => view.unreachable).length,
  };
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-machine-counts"));

const NO_SAMPLE: Atom.Atom<AsyncResult.AsyncResult<MachineStatusSnapshot, unknown>> = Atom.make(
  AsyncResult.initial(),
);

/**
 * One stream per machine, shared by its card, the list's order and the cluster's total. A dead link
 * gets none. The history comes once, with the first snapshot.
 */
export const machineSampleAtom = (environmentId: EnvironmentId, unreachable: boolean) =>
  unreachable
    ? NO_SAMPLE
    : machineResources.machine(environmentId, {
        intervalMs: ALL_MACHINES_SAMPLE_MS,
        historyMs: CLUSTER_HISTORY_MS,
      });

export const machineTopProcessesAtom = (environmentId: EnvironmentId) =>
  machineResources.machineProcesses(environmentId, {
    intervalMs: ALL_MACHINES_SAMPLE_MS,
    top: TOP_CONSUMER_ROWS,
  });

export interface OrderedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly group: MachineGroup;
}

export const orderedMachinesAtom = Atom.make((get): ReadonlyArray<OrderedMachine> =>
  orderMachines(
    get(capableMachinesAtom).map(({ environmentId, label }) => {
      const view = get(machineIndicator.machineIndicatorAtom(environmentId));
      const sample = Option.getOrNull(
        AsyncResult.value(get(machineSampleAtom(environmentId, view.unreachable))),
      );
      return {
        machine: { environmentId, label, group: machineGroup(view) },
        load: loadPerCore(sample?.totals ?? null),
      };
    }),
  ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-ordered-machines"));

/** The cards below the machines, with what they may cost. */
export const sandboxFleetAtom = createSandboxFleetAtom({
  serversAtom: capableMachinesAtom,
  asks: computeAdminAtom,
  unreachable: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(machineIndicator.machineIndicatorAtom(environmentId)).unreachable),
  ),
  inventory: computeEnvironment.inventory,
});

/** The sandbox whose sheet is open, by its card's id. */
export const openFleetSandboxAtom = Atom.make<string | null>(null).pipe(
  Atom.withLabel("mobile-open-fleet-sandbox"),
);

/**
 * The workers a machine's hub can wake and sleep, for a user who may. Null otherwise. It rides on
 * the status stream the machine's indicator already holds open.
 */
const workerStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): NodePowerStatus | null => {
    if (get(machineIndicator.machineIndicatorAtom(environmentId)).unreachable) return null;
    if (!get(machineResources.nodePower.permissionAtom(environmentId))) return null;
    const result = get(machineResources.machine(environmentId));
    return AsyncResult.isSuccess(result) ? (result.value.nodePower ?? null) : null;
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`mobile-worker-status:${environmentId}`)),
);

/** Every hub with workers or an error to show, in catalog order. */
export const workerHubsAtom = Atom.make((get): ReadonlyArray<WorkerHub> =>
  get(capableMachinesAtom).flatMap(({ environmentId }) => {
    const status = get(workerStatusAtom(environmentId));
    return status !== null && ("nodes" in status || "error" in status)
      ? [{ environmentId, status }]
      : [];
  }),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-worker-hubs"));

/** CPU and memory over the whole list, in its order, from the streams its cards hold open. */
export const fleetClusterAtom = Atom.make((get): Cluster => {
  const listed = get(orderedMachinesAtom).map(({ environmentId, label }) => ({
    id: environmentId,
    label,
  }));
  return foldCluster(Option.getOrNull(get.self<Cluster>()), [
    ...listed.map((machine) => {
      const { unreachable } = get(machineIndicator.machineIndicatorAtom(machine.id));
      return machineSource(machine, unreachable, get(machineSampleAtom(machine.id, unreachable)));
    }),
    ...fleetSandboxSources(get(sandboxFleetAtom)),
    ...sleepingWorkers(
      get(workerHubsAtom).map((hub) => hub.status),
      listed,
    ),
  ]);
}).pipe(Atom.withLabel("mobile-fleet-cluster"));
