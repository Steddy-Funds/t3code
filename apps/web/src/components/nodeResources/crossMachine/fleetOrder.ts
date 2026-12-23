import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { machineIndicator } from "~/state/machineResources";

import { capableMachinesAtom } from "../capableMachines";
import { documentVisibleAtom } from "../documentVisible";
import { crossMachineSnapshotAtom } from "./CrossMachineRow";
import {
  type CrossMachineGroup,
  crossMachineGroup,
  type LinkedMachine,
  loadPerCore,
  orderCrossMachines,
} from "./crossMachineModel";
import {
  linkedMachineFrameAtom,
  linkedMachinesAtom,
  linkedMachineStatus,
  linkedMachineUnreachable,
} from "./linkedMachines";

interface OrderedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly group: CrossMachineGroup;
  readonly unreachable: boolean;
  /** Set for a machine read through another one's link. */
  readonly linked: LinkedMachine | null;
}

const sameOrder = (a: ReadonlyArray<OrderedMachine>, b: ReadonlyArray<OrderedMachine>) =>
  a.length === b.length &&
  a.every(
    (machine, index) =>
      machine.environmentId === b[index]?.environmentId &&
      machine.label === b[index]?.label &&
      machine.group === b[index]?.group &&
      machine.unreachable === b[index]?.unreachable &&
      machine.linked === b[index]?.linked,
  );

/**
 * The table's order, worst first. It reads the same per-machine streams the rows do, so ordering by
 * load opens nothing extra.
 */
export const orderedMachinesAtom = Atom.make((get): ReadonlyArray<OrderedMachine> => {
  const visible = get(documentVisibleAtom);
  const entries = get(capableMachinesAtom).map((identity) => {
    const view = get(machineIndicator.machineIndicatorAtom(identity.environmentId));
    const snapshot = Option.getOrNull(
      AsyncResult.value(get(crossMachineSnapshotAtom(identity.environmentId, view, visible))),
    );
    return {
      item: { ...identity, unreachable: view.unreachable, linked: null },
      group: crossMachineGroup(view),
      load: loadPerCore(snapshot?.totals ?? null),
    };
  });
  const linked = get(linkedMachinesAtom).map((machine) => {
    const result = get(linkedMachineFrameAtom(machine, visible));
    const status = linkedMachineStatus(result);
    const unreachable = linkedMachineUnreachable(result);
    return {
      item: {
        environmentId: machine.environmentId,
        label: machine.label,
        unreachable,
        linked: machine,
      },
      group: crossMachineGroup({
        verdict: status?.verdict ?? "unknown",
        unreachable,
        lastSeen: null,
        reason: status?.reason ?? null,
      }),
      load: loadPerCore(status?.totals ?? null),
    };
  });
  return orderCrossMachines<Omit<OrderedMachine, "group">>([...entries, ...linked]).map(
    (entry) => ({
      ...entry.item,
      group: entry.group,
    }),
  );
}).pipe(Atom.withEquality(sameOrder), Atom.withLabel("web-cross-machine-order"));
